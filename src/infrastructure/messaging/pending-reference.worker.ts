import { Injectable, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { MikroORM } from "@mikro-orm/postgresql";
import { PinoLogger, InjectPinoLogger } from "nestjs-pino";
import { Counter } from "prom-client";
import { InjectMetric } from "@willsoto/nestjs-prometheus";

import { WagerTransaction } from "../../domain/wager-transaction/wager-transaction.entity";
import { WagerTransactionStatus } from "../../domain/wager-transaction/enums";
import { ProcessWagerTransactionUseCase } from "../../application/use-cases/process-wager-transaction.use-case";

const SHUTDOWN_TIMEOUT_MS = 10_000;

@Injectable()
export class PendingReferenceWorker implements OnModuleInit, OnModuleDestroy {
  private running = true;
  private loopPromise?: Promise<void>;

  constructor(
    private readonly orm: MikroORM,
    private readonly useCase: ProcessWagerTransactionUseCase,
    @InjectPinoLogger(PendingReferenceWorker.name)
    private readonly log: PinoLogger,
    @InjectMetric("wager_pending_reference_swept_total")
    private readonly sweptCounter: Counter<string>,
  ) {}

  onModuleInit(): void {
    this.log.info({ event: "pending_ref.worker.started" });
    this.loopPromise = this.poll();
  }

  async onModuleDestroy(): Promise<void> {
    this.log.info({ event: "pending_ref.worker.stopping" });
    this.running = false;
    if (this.loopPromise) {
      await Promise.race([
        this.loopPromise,
        new Promise<void>((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS)),
      ]);
    }
    this.log.info({ event: "pending_ref.worker.stopped" });
  }

  private async poll(): Promise<void> {
    const interval = Number(process.env.PENDING_REFERENCE_POLL_MS ?? 5000);
    const batch = Number(process.env.PENDING_REFERENCE_BATCH_SIZE ?? 50);

    while (this.running) {
      const em = this.orm.em.fork();
      try {
        const now = new Date();
        const due = await em.find(
          WagerTransaction,
          {
            status: WagerTransactionStatus.PENDING_REFERENCE,
            $or: [
              { nextReferenceAttemptAt: null },
              { nextReferenceAttemptAt: { $lte: now } },
            ],
          },
          {
            orderBy: { nextReferenceAttemptAt: "asc" },
            limit: batch,
          },
        );

        for (const candidate of due) {
          if (!this.running) break;
          const correlationId = crypto.randomUUID();
          try {
            const outcome = await this.useCase.resolvePending(
              candidate.id,
              correlationId,
            );
            if (outcome) {
              this.sweptCounter.inc({ result: outcome });
              if (outcome === "resolved") {
                this.log.info({
                  event: "pending_ref.resolved",
                  transactionId: candidate.id,
                  correlationId,
                });
              } else if (outcome === "expired") {
                this.log.warn({
                  event: "pending_ref.expired",
                  transactionId: candidate.id,
                  correlationId,
                });
              } else if (outcome === "rejected") {
                this.log.warn({
                  event: "pending_ref.rejected",
                  transactionId: candidate.id,
                  correlationId,
                });
              } else {
                this.log.debug({
                  event: "pending_ref.still_waiting",
                  transactionId: candidate.id,
                  correlationId,
                });
              }
            }
          } catch (err: any) {
            this.log.error({
              event: "pending_ref.row_error",
              transactionId: candidate.id,
              error: String(err?.message ?? err),
            });
          }
        }
      } catch (err: any) {
        this.log.error({
          event: "pending_ref.poll_error",
          error: String(err?.message ?? err),
        });
      } finally {
        em.clear();
      }

      await new Promise((r) => setTimeout(r, interval));
    }
  }
}
