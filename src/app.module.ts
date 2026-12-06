import { Module } from "@nestjs/common";
import { MikroOrmModule } from "@mikro-orm/nestjs";
import { LoggerModule } from "nestjs-pino";
import {
  PrometheusModule,
  makeCounterProvider,
  makeGaugeProvider,
} from "@willsoto/nestjs-prometheus";
import { randomUUID } from "crypto";

import mikroOrmConfig from "./mikro-orm.config";

// ── Controllers ────────────────────────────────────────────────
import { WalletsController } from "./infrastructure/http/controllers/wallets.controller";
import { WageringController } from "./infrastructure/http/controllers/wagering.controller";
import { ProvidersController } from "./infrastructure/http/controllers/providers.controller";
import { HealthController } from "./infrastructure/http/controllers/health.controller";

// ── Use cases ──────────────────────────────────────────────────
import { CreateWalletUseCase } from "./application/use-cases/create-wallet.use-case";
import { ProcessWagerTransactionUseCase } from "./application/use-cases/process-wager-transaction.use-case";
import { GetWalletUseCase } from "./application/use-cases/get-wallet.use-case";
import { GetWalletLedgerUseCase } from "./application/use-cases/get-wallet-ledger.use-case";
import { GetTransactionUseCase } from "./application/use-cases/get-transaction.use-case";
import { GetTransactionByExternalIdUseCase } from "./application/use-cases/get-transaction-by-external-id.use-case";
import { ReconcileWalletUseCase } from "./application/use-cases/reconcile-wallet.use-case";

// ── Messaging ──────────────────────────────────────────────────
import { SqsPublisher } from "./infrastructure/messaging/sqs.publisher";
import { OutboxWorker } from "./infrastructure/messaging/outbox.worker";
import { SqsConsumer } from "./infrastructure/messaging/sqs.consumer";
import { PendingReferenceWorker } from "./infrastructure/messaging/pending-reference.worker";

@Module({
  imports: [
    // ═══════════════════════════════════════════════════════════
    // Structured logging (nestjs-pino)
    // ═══════════════════════════════════════════════════════════
    LoggerModule.forRoot({
      pinoHttp: {
        // Pretty in dev, raw JSON in production
        transport:
          process.env.NODE_ENV !== "production"
            ? {
                target: "pino-pretty",
                options: {
                  colorize: true,
                  singleLine: true,
                  translateTime: "SYS:HH:MM:ss.l",
                },
              }
            : undefined,

        // Correlation ID: reuse X-Request-Id or generate one
        genReqId: (req) =>
          (req.headers["x-request-id"] as string | undefined) ?? randomUUID(),

        // Never log financial payloads or PII
        redact: {
          paths: [
            "req.headers.authorization",
            "req.headers.cookie",
            "*.amount",
            "*.playerId",
            "*.balanceBefore",
            "*.balanceAfter",
          ],
          censor: "[REDACTED]",
        },

        // Health probes and metric scrapes would flood the log otherwise
        autoLogging: {
          ignore: (req) =>
            req.url === "/health/live" ||
            req.url === "/health/ready" ||
            req.url === "/metrics",
        },
      },
    }),

    // ═══════════════════════════════════════════════════════════
    // Database
    // ═══════════════════════════════════════════════════════════
    MikroOrmModule.forRoot(mikroOrmConfig),

    // ═══════════════════════════════════════════════════════════
    // Metrics (Prometheus). Exposes GET /metrics.
    // defaultMetrics gives you process_*, nodejs_*, gc_* for free.
    // ═══════════════════════════════════════════════════════════
    PrometheusModule.register({
      defaultMetrics: { enabled: true },
      path: "/metrics",
    }),
  ],

  controllers: [
    WalletsController,
    WageringController,
    ProvidersController,
    HealthController,
  ],

  providers: [
    // ── Use cases ──────────────────────────────────────────────
    CreateWalletUseCase,
    ProcessWagerTransactionUseCase,
    GetWalletUseCase,
    GetWalletLedgerUseCase,
    GetTransactionUseCase,
    GetTransactionByExternalIdUseCase,
    ReconcileWalletUseCase,
    PendingReferenceWorker,

    // ── Messaging ──────────────────────────────────────────────
    SqsPublisher,
    OutboxWorker,
    SqsConsumer,

    // ── Custom metrics ─────────────────────────────────────────
    makeCounterProvider({
      name: "wager_transactions_processed_total",
      help: "Wager transactions with status PROCESSED",
      labelNames: ["type"] as const,
    }),
    makeCounterProvider({
      name: "wager_transactions_rejected_total",
      help: "Wager transactions with status REJECTED",
      labelNames: ["failure_code"] as const,
    }),
    makeCounterProvider({
      name: "wager_inbox_duplicates_total",
      help: "SQS deliveries deduplicated by the inbox",
    }),
    makeCounterProvider({
      name: "wager_outbox_published_total",
      help: "Outbox events successfully published to SQS",
      labelNames: ["event_type"] as const,
    }),
    makeGaugeProvider({
      name: "wager_outbox_pending_rows",
      help: "Outbox rows currently in PENDING status",
    }),
    makeCounterProvider({
      name: "wager_pending_reference_swept_total",
      help: "PENDING_REFERENCE rows swept, by outcome",
      labelNames: ["result"] as const,
    }),
  ],
})
export class AppModule {}
