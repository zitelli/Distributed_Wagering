import { Injectable, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { MikroORM } from "@mikro-orm/postgresql";
import { PinoLogger, InjectPinoLogger } from "nestjs-pino";
import { Counter, Gauge } from "prom-client";
import { InjectMetric } from "@willsoto/nestjs-prometheus";

import {
  OutboxMessage,
  OutboxStatus,
} from "../../domain/outbox/outbox-message.entity";
import { SqsPublisher } from "./sqs.publisher";

const MAX_ATTEMPTS = 10;
const SHUTDOWN_TIMEOUT_MS = 10_000;

@Injectable()
export class OutboxWorker implements OnModuleInit, OnModuleDestroy {
  private running = true;
  private loopPromise?: Promise<void>;

  constructor(
    private readonly orm: MikroORM,
    private readonly publisher: SqsPublisher,
    @InjectPinoLogger(OutboxWorker.name)
    private readonly log: PinoLogger,
    @InjectMetric("wager_outbox_published_total")
    private readonly publishedCounter: Counter<string>,
    @InjectMetric("wager_outbox_pending_rows")
    private readonly pendingGauge: Gauge<string>,
  ) {}

  onModuleInit(): void {
    this.log.info({ event: "outbox.worker.started" });
    this.loopPromise = this.poll();
  }

  async onModuleDestroy(): Promise<void> {
    this.log.info({ event: "outbox.worker.stopping" });
    this.running = false;
    if (this.loopPromise) {
      await Promise.race([
        this.loopPromise,
        new Promise<void>((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS)),
      ]);
    }
    this.log.info({ event: "outbox.worker.stopped" });
  }

  private async poll(): Promise<void> {
    const interval = Number(process.env.OUTBOX_POLL_MS ?? 500);
    const batch = Number(process.env.OUTBOX_BATCH_SIZE ?? 50);

    while (this.running) {
      const em = this.orm.em.fork();
      try {
        const messages = await em.find(
          OutboxMessage,
          { status: OutboxStatus.PENDING },
          { orderBy: { createdAt: "asc" }, limit: batch },
        );

        if (messages.length > 0) {
          this.log.info({ event: "outbox.picked", count: messages.length });
        }

        for (const m of messages) {
          if (!this.running) break;
          try {
            await this.publisher.publish({
              body: { eventType: m.eventType, payload: m.payload },
              groupId: m.aggregateId,
              deduplicationId: m.id,
            });
            m.status = OutboxStatus.SENT;
            m.publishedAt = new Date();
            this.publishedCounter.inc({ event_type: m.eventType });

            this.log.info({
              event: "outbox.published",
              outboxId: m.id,
              eventType: m.eventType,
              aggregateId: m.aggregateId,
            });
          } catch (err: any) {
            m.attempts++;
            if (m.attempts >= MAX_ATTEMPTS) {
              m.status = OutboxStatus.FAILED;
            }
            this.log.error({
              event: "outbox.publish_failed",
              outboxId: m.id,
              eventType: m.eventType,
              aggregateId: m.aggregateId,
              attempts: m.attempts,
              error: err?.message ?? String(err),
            });
          }
          await em.flush();
        }

        // Update the lag gauge after the batch has been processed
        const pending = await em.count(OutboxMessage, {
          status: OutboxStatus.PENDING,
        });
        this.pendingGauge.set(pending);
      } catch (err: any) {
        this.log.error({
          event: "outbox.poll_error",
          error: err?.message ?? String(err),
        });
      } finally {
        em.clear(); // synchronous — no `await`
      }

      await new Promise((r) => setTimeout(r, interval));
    }
  }
}
