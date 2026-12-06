import { Injectable, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { MikroORM } from "@mikro-orm/postgresql";
import { PinoLogger, InjectPinoLogger } from "nestjs-pino";
import { Counter } from "prom-client";
import { InjectMetric } from "@willsoto/nestjs-prometheus";
import {
  SQSClient,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  Message,
} from "@aws-sdk/client-sqs";

import { InboxMessage } from "../../domain/inbox/inbox-message.entity";
import { ProcessWagerTransactionUseCase } from "../../application/use-cases/process-wager-transaction.use-case";
import { WagerTransactionDto } from "../../application/dto/wager-transaction.dto";

const CONSUMER_NAME = "wager-sqs";
const VISIBILITY_TIMEOUT_S = 30;
const POLL_WAIT_S = 5;
const BATCH_SIZE = 10;
const SHUTDOWN_TIMEOUT_MS = 15_000;

/**
 * The only message type this consumer processes.
 * Any other value on the input queue is acked and skipped:
 *   - WagerTransactionProcessed / WagerTransactionRejected / WalletBalanceChanged
 *     are outbox events produced by OutboxWorker. They belong on the
 *     outbound `wager-events.fifo` queue, consumed by downstream systems.
 *     If a misconfiguration places them on the input queue, this consumer
 *     must skip them — not crash on envelope.data being undefined.
 *   - Unknown types from external senders are also skipped.
 */
const EXPECTED_MESSAGE_TYPE = "WagerTransactionRequested";

/**
 * Error codes that indicate a permanent condition for the current message:
 * retrying the same message with the same payload will produce the same error.
 * These are acked, not retried.
 */
const TERMINAL_ERROR_CODES = [
  "WALLET_NOT_FOUND",
  "CURRENCY_MISMATCH",
  "IDEMPOTENCY_KEY_REUSED",
  "REFERENCE_NOT_FOUND",
  "ALREADY_REVERSED",
  "INVALID_STATE",
  "REVERSAL_WOULD_BE_NEGATIVE",
];

/**
 * Patterns that indicate the message body itself is invalid — parse failures,
 * accessing properties of undefined, etc. Also terminal: the same bytes will
 * never produce a different result.
 */
const PARSE_ERROR_PATTERN =
  /unexpected token|is not valid json|json parse|is not an object|is not a function|undefined is not/i;

interface EnvelopeData extends WagerTransactionDto {
  idempotencyKey?: string;
}

@Injectable()
export class SqsConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly sqs: SQSClient;
  private readonly queueUrl: string;

  private running = true;
  private inFlight = 0;
  private consecutiveErrors = 0;
  private loopPromise?: Promise<void>;

  constructor(
    private readonly orm: MikroORM,
    private readonly useCase: ProcessWagerTransactionUseCase,
    @InjectPinoLogger(SqsConsumer.name)
    private readonly log: PinoLogger,
    @InjectMetric("wager_inbox_duplicates_total")
    private readonly inboxDuplicatesCounter: Counter<string>,
  ) {
    this.sqs = new SQSClient({
      region: process.env.AWS_REGION,
      endpoint: process.env.SQS_ENDPOINT,
    });
    // Input queue — where external providers (or smoke/load scripts) send
    // WagerTransactionRequested envelopes. Falls back to SQS_QUEUE_URL for
    // backward compatibility with an unsplit setup.
    this.queueUrl =
      process.env.SQS_INPUT_QUEUE_URL ?? process.env.SQS_QUEUE_URL!;
  }

  onModuleInit(): void {
    this.log.info({
      event: "sqs.consumer.started",
      queueUrl: this.queueUrl,
      expectedType: EXPECTED_MESSAGE_TYPE,
    });
    this.loopPromise = this.loop();
  }

  async onModuleDestroy(): Promise<void> {
    this.log.info({
      event: "sqs.consumer.stopping",
      inFlight: this.inFlight,
    });
    this.running = false;

    if (this.loopPromise) {
      await Promise.race([
        this.loopPromise,
        new Promise<void>((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS)),
      ]);
    }

    const start = Date.now();
    while (this.inFlight > 0 && Date.now() - start < SHUTDOWN_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 200));
    }

    if (this.inFlight > 0) {
      this.log.warn({
        event: "sqs.consumer.shutdown_timeout",
        remainingInFlight: this.inFlight,
      });
    } else {
      this.log.info({ event: "sqs.consumer.stopped" });
    }
  }

  // ════════════════════════════════════════════════════════════
  // Poll loop with exponential backoff
  // ════════════════════════════════════════════════════════════
  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const { Messages } = await this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: this.queueUrl,
            MaxNumberOfMessages: BATCH_SIZE,
            WaitTimeSeconds: POLL_WAIT_S,
            VisibilityTimeout: VISIBILITY_TIMEOUT_S,
            MessageAttributeNames: ["All"],
          }),
        );

        this.consecutiveErrors = 0;

        if (Messages && Messages.length > 0) {
          for (const msg of Messages) {
            if (!this.running) break;
            this.inFlight++;
            try {
              await this.handle(msg);
            } finally {
              this.inFlight--;
            }
          }
        }
      } catch (err: any) {
        this.consecutiveErrors++;
        const backoff = Math.min(
          1000 * 2 ** Math.min(this.consecutiveErrors, 5),
          30_000,
        );
        this.log.error({
          event: "sqs.poll_error",
          attempt: this.consecutiveErrors,
          backoffMs: backoff,
          error: err?.message ?? String(err),
        });
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }

  // ════════════════════════════════════════════════════════════
  // Per-message handler
  // ════════════════════════════════════════════════════════════
  private async handle(message: Message): Promise<void> {
    const messageId = message.MessageId!;
    const receiptHandle = message.ReceiptHandle!;
    const correlationId = crypto.randomUUID();
    const em = this.orm.em.fork();

    try {
      // ── Step 1: envelope gate (skip foreign / malformed) ─────
      const parsed = this.parseEnvelope(message, messageId, correlationId);
      if (!parsed) {
        await this.ack(receiptHandle);
        return;
      }

      // ── Step 2: inbox check (dedup on SQS MessageId) ─────────
      const seen = await em.findOne(InboxMessage, {
        consumerName: CONSUMER_NAME,
        messageId,
      });
      if (seen) {
        this.log.debug({ event: "sqs.duplicate", messageId, correlationId });
        this.inboxDuplicatesCounter.inc();
        await this.ack(receiptHandle);
        return;
      }

      // ── Step 3: execute the use case ─────────────────────────
      const idempotencyKey =
        parsed.idempotencyKey ??
        `${parsed.providerId}:${parsed.externalTransactionId}`;

      const result = await this.useCase.execute(
        parsed as WagerTransactionDto,
        correlationId,
        idempotencyKey,
      );

      // ── Step 4: record inbox row ─────────────────────────────
      try {
        const inbox = new InboxMessage();
        inbox.consumerName = CONSUMER_NAME;
        inbox.messageId = messageId;
        em.persist(inbox);
        await em.flush();
      } catch (err: any) {
        const isUniqueViolation = /duplicate key|unique constraint/i.test(
          String(err?.message ?? ""),
        );
        if (!isUniqueViolation) throw err;
        this.log.debug({
          event: "sqs.inbox_race",
          messageId,
          correlationId,
        });
        this.inboxDuplicatesCounter.inc();
      }

      // ── Step 5: ack after both commits ───────────────────────
      await this.ack(receiptHandle);

      this.log.info({
        event: "sqs.consumed",
        messageId,
        transactionId: result.txn.id,
        status: result.txn.status,
        correlationId,
      });
    } catch (err: any) {
      await this.handleError(message, err, correlationId);
    } finally {
      em.clear();
    }
  }

  // ════════════════════════════════════════════════════════════
  // Envelope parsing and validation
  // ════════════════════════════════════════════════════════════
  /**
   * Returns the parsed business payload, or `null` if the message is not a
   * valid WagerTransactionRequested envelope. A `null` return is a terminal
   * outcome — the caller acks the message and moves on.
   */
  private parseEnvelope(
    message: Message,
    messageId: string,
    correlationId: string,
  ): EnvelopeData | null {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(message.Body ?? "{}") as Record<string, unknown>;
    } catch (err: any) {
      this.log.warn({
        event: "sqs.malformed_body",
        messageId,
        correlationId,
        error: String(err?.message ?? err),
      });
      return null;
    }

    // Reject anything that is not a WagerTransactionRequested envelope.
    // This is where outbox events (WagerTransactionProcessed, etc.) are
    // caught if they ever reach the input queue.
    if (parsed.type !== EXPECTED_MESSAGE_TYPE) {
      const hint =
        typeof parsed.eventType === "string"
          ? `event:${parsed.eventType}`
          : typeof parsed.type === "string"
            ? `type:${parsed.type}`
            : "unknown";
      this.log.debug({
        event: "sqs.skipped_foreign_message",
        messageId,
        correlationId,
        hint,
      });
      return null;
    }

    // Validate the `data` payload shape before trusting it.
    const data = parsed.data as Record<string, unknown> | undefined;
    if (
      !data ||
      typeof data.providerId !== "string" ||
      typeof data.externalTransactionId !== "string" ||
      typeof data.playerId !== "string" ||
      typeof data.walletId !== "string"
    ) {
      this.log.warn({
        event: "sqs.invalid_request_envelope",
        messageId,
        correlationId,
        hasData: Boolean(data),
      });
      return null;
    }

    return data as unknown as EnvelopeData;
  }

  // ════════════════════════════════════════════════════════════
  // Error classification
  // ════════════════════════════════════════════════════════════
  private async handleError(
    message: Message,
    err: any,
    correlationId: string,
  ): Promise<void> {
    const messageId = message.MessageId!;
    const receiptHandle = message.ReceiptHandle!;
    const msg = String(err?.message ?? "");

    const isTerminal =
      err?.name === "SyntaxError" ||
      PARSE_ERROR_PATTERN.test(msg) ||
      TERMINAL_ERROR_CODES.some((code) => msg.includes(code));

    if (isTerminal) {
      // Terminal — ack and do not retry. Retrying the same bytes will
      // reproduce the same error.
      this.log.warn({
        event: "sqs.terminal_error",
        messageId,
        correlationId,
        error: msg,
      });
      await this.ack(receiptHandle);
    } else {
      // Transient — return the message to the queue for retry.
      // After the queue's maxReceiveCount is exceeded, SQS moves it to
      // the dead-letter queue via the redrive policy.
      this.log.error({
        event: "sqs.transient_error",
        messageId,
        correlationId,
        error: msg,
      });
      await this.changeVisibility(receiptHandle, VISIBILITY_TIMEOUT_S);
    }
  }

  // ════════════════════════════════════════════════════════════
  // SQS actions
  // ════════════════════════════════════════════════════════════
  private async ack(receiptHandle: string): Promise<void> {
    await this.sqs.send(
      new DeleteMessageCommand({
        QueueUrl: this.queueUrl,
        ReceiptHandle: receiptHandle,
      }),
    );
  }

  private async changeVisibility(
    receiptHandle: string,
    seconds: number,
  ): Promise<void> {
    await this.sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: seconds,
      }),
    );
  }
}
