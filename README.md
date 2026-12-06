# Distributed Wagering Processor

A production-shaped implementation of the backend-challenge specification.
The system processes wagering transactions (`BET`, `WIN`, `LOSS`, `REFUND`,
`ROLLBACK`) received over HTTP or SQS, enforces financial correctness under
concurrency and redelivery, and exposes an audit-grade double-entry ledger.

The design decisions, data model, and every correctness guarantee are
documented in [`ARCHITECTURE.md`](./ARCHITECTURE.md). This README covers
**setup**, **running**, and **verification**.

---

## Requirements

| Tool                             | Version   | Purpose                               |
| :------------------------------- | :-------- | :------------------------------------ |
| [Bun](https://bun.sh)            | 1.4.x     | Runtime, package manager, test runner |
| [Docker](https://www.docker.com) | 24+       | Runs PostgreSQL and LocalStack        |
| Docker Compose                   | v2 plugin | Orchestrates the two containers       |

A free [LocalStack](https://app.localstack.cloud) account is required for an
auth token (`LOCALSTACK_AUTH_TOKEN`) — LocalStack's March 2026 licensing
change requires it, even for the free Hobby tier. No AWS account is needed.

---

## Setup

```bash
# 1. Clone and install
git clone <this-repo>
cd backend-challenge
bun install

# 2. Configure environment
cp .env.example .env
# Edit .env and set LOCALSTACK_AUTH_TOKEN to your token.

# 3. Start infrastructure
docker compose up -d
# This creates: postgres:15 and localstack/localstack with SQS.
# The localstack-init container runs once and creates the three queues.

# 4. Wait for healthy status
docker compose ps
# Both postgres and localstack must show "Up (healthy)".

# 5. Apply migrations
bun run migration:up

# 6. Start the application
bun run start:dev
# The app listens on http://localhost:3000 by default.
# Health: curl http://localhost:3000/health/ready
```

If `docker compose up` fails with `LOCALSTACK_AUTH_TOKEN missing`, confirm
`.env` contains your token and re-run `docker compose up -d localstack`.

---

## Running the application

```bash
bun run start:dev          # watch mode, port 3000
```

The application starts six components:

| Component                | Responsibility                                       |
| :----------------------- | :--------------------------------------------------- |
| HTTP API (`:3000`)       | All wagering, wallet, and reconciliation endpoints   |
| `OutboxWorker`           | Publishes `outbox_messages` → `wager-events.fifo`    |
| `SqsConsumer`            | Consumes `wager-transactions.fifo`, dedups via inbox |
| `PendingReferenceWorker` | Sweeps `PENDING_REFERENCE` rows, resolves or expires |
| `nestjs-pino`            | Structured JSON logs with correlation IDs            |
| `PrometheusModule`       | Exposes `GET /metrics`                               |

All workers and the HTTP server share one process. `SIGTERM` triggers a
graceful shutdown with bounded waits (10–15 s) so in-flight messages finish
before the process exits.

---

## HTTP API

| Method | Path                                                  | Purpose                                           |
| :----- | :---------------------------------------------------- | :------------------------------------------------ |
| `POST` | `/wallets`                                            | Create wallet (initial balance ≥ 0)               |
| `GET`  | `/wallets/:walletId`                                  | Read wallet balance + version                     |
| `GET`  | `/wallets/:walletId/ledger?cursor=&limit=`            | Cursor-paginated ledger                           |
| `POST` | `/wallets/:walletId/reconciliation`                   | Compare stored vs. ledger-derived balance         |
| `POST` | `/wagering/transactions`                              | Submit a transaction (requires `Idempotency-Key`) |
| `GET`  | `/wagering/transactions/:id`                          | Look up a transaction by its internal id          |
| `GET`  | `/providers/:providerId/wagering/transactions/:extId` | Look up by external id                            |
| `GET`  | `/health/live`                                        | Liveness — process alive                          |
| `GET`  | `/health/ready`                                       | Readiness — PostgreSQL and SQS reachable          |
| `GET`  | `/metrics`                                            | Prometheus exposition                             |

Example — create a wallet with 100.00 BRL:

```bash
curl -X POST http://localhost:3000/wallets \
  -H 'content-type: application/json' \
  -d '{"playerId":"player-1","initialBalance":{"amount":"100.00","currency":"BRL"}}'
```

Example — submit a 30.00 BRL BET:

```bash
curl -X POST http://localhost:3000/wagering/transactions \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:txn-123' \
  -d '{
    "providerId":"provider-a",
    "externalTransactionId":"txn-123",
    "playerId":"player-1",
    "walletId":"<uuid>",
    "roundId":"round-1",
    "gameId":"fortune-chimp",
    "kind":"BET",
    "money":{"amount":"30.00","currency":"BRL"}
  }'
```

---

## Verification

All verification artifacts run against a live application with the full
stack up. They use timestamped IDs so each run is idempotent — no database
cleanup is needed between runs.

```bash
# Terminal 1 — the application must be running
bun run start:dev

# Terminal 2 — run each artifact
bun run test:unit          # Unit tests (Money, Wallet, idempotency)
bun run test:integration   # Integration tests (real PostgreSQL + LocalStack)
bun run test:concurrency   # Concurrency tests (real parallel HTTP load)
bun run smoke              # 13-step HTTP + ledger + outbox + reconciliation
bun run op-types           # All 5 operation kinds + 3 failure codes
bun run sqs-consumer       # SQS consumer + inbox dedup + redelivery
bun run test:load          # Load test (throughput, p50/p95/p99, invariants)
bun run sweeper:stress     # PENDING_REFERENCE sweeper (5 stress scenarios)
```

| Command            | What it verifies                                                                                               | Spec section    |
| :----------------- | :------------------------------------------------------------------------------------------------------------- | :-------------- |
| `test:unit`        | `Money` arithmetic, `Wallet` invariants, idempotent fast-path, payload-hash conflict                           | §7, §9          |
| `test:integration` | Atomic ledger + wallet writes, rejection path, inbox dedup, `PENDING_REFERENCE` lifecycle                      | §7, §7.1, §10   |
| `test:concurrency` | Two-bet race, 50-parallel identical bets, fan-out, cross-wallet parallelism                                    | §8              |
| `smoke`            | 13 steps: health, OPENING ledger, BET, balance, replay, rejection, lookups, outbox, invariants, reconciliation | §6, §7, §9, §11 |
| `op-types`         | BET/WIN/LOSS/REFUND/ROLLBACK signs, `ALREADY_REVERSED`, `REFERENCE_NOT_FOUND`, rollback inversion              | §7              |
| `sqs-consumer`     | Envelope parsing, inbox dedup, transaction-layer idempotency under redelivery                                  | §10             |
| `test:load`        | Scenarios A/B/C (contention, throughput, idempotency storm), latency percentiles, outbox lag, DB invariants    | §8, §14         |
| `sweeper:stress`   | Batch resolution, steady state, cascading dependencies, race resolution, TTL expiry at scale                   | §7.1            |

For the integration tests, one isolated database must exist:

```bash
docker exec -it distributed_wagering-postgres-1 \
  psql -U wager -d postgres -c 'CREATE DATABASE wager_test;' 2>/dev/null || true
```

The integration tests drop and recreate `wager_test`'s schema in `beforeAll`,
so they cannot contaminate your development database.

### Expected outcome

All eight commands exit with code `0`. Sample output of `bun run test:load`:

```
═══ Verdict ═══
✅ LOAD TEST PASSED  (throughput ~145 ops/s, p99 ~483ms)
```

Sample output of `bun run sweeper:stress`:

```
═══ Verdict ═══
✅ SWEEPER STRESS PASSED — 5/5 scenarios green
```

---

## Architecture at a glance

```
HTTP ──► WageringController ──► ProcessWagerTransactionUseCase ──► wallets
                                                                 ledger_entries
                                                                 outbox_messages
                                                                     │
                                                                     ▼
                                                              OutboxWorker ──► SQS (events)
                                                                                   │
SQS (transactions) ──► SqsConsumer ──► (same use case) ◄───────────────────────────┘
                            │
                            ▼
                     inbox_messages  (dedup by SQS MessageId)

       PendingReferenceWorker ──► sweeps PENDING_REFERENCE rows
                                  resolves on reference arrival
                                  expires past TTL
```

Full flow diagram, concurrency strategy, and idempotency layers:
see [`ARCHITECTURE.md`](./ARCHITECTURE.md).

---

## Project layout

```
src/
├── domain/                  # Pure entities, value objects, enums
│   ├── money/               # Money value object over decimal.js
│   ├── wallet/              # Wallet aggregate root
│   ├── wager-transaction/   # Transaction state machine
│   ├── ledger/              # Append-only ledger entries
│   ├── inbox/               # SQS dedup table
│   └── outbox/              # Transactional outbox
├── application/             # Use cases, DTOs, views
│   ├── dto/                 # class-validator request shapes
│   ├── use-cases/           # Orchestration + business rules
│   └── views/               # Response serializers
├── infrastructure/          # Adapters to the outside world
│   ├── http/                # Controllers, filters, interceptors
│   ├── messaging/           # SQS consumer, outbox worker, sweeper, publisher
│   └── persistence/         # Migrations
└── shared/                  # Logger, correlation context, metrics

scripts/                     # E2E verification (bash + TypeScript)
├── smoke.sh                 # 13-step HTTP verification
├── op-types.sh              # All 5 operation kinds
├── sqs-consumer.sh          # SQS round-trip
├── init-queues.sh           # Creates the three SQS queues
├── load-test.ts             # High-concurrency load test
└── sweeper-stress.ts        # PENDING_REFERENCE stress test

test/
├── unit/                    # Fast, no DB
├── integration/             # Real PostgreSQL, isolated wager_test DB
└── concurrency/             # Real parallel load against the running app
```

---

## Key design decisions (summary)

| Decision              | Choice                                           | Rationale                                        |
| :-------------------- | :----------------------------------------------- | :----------------------------------------------- |
| ORM                   | MikroORM v7                                      | Unit of Work, native pessimistic locking         |
| Money                 | `decimal.js` + `NUMERIC(20,2)`                   | Never a float; no `number` for money             |
| Concurrency           | Pessimistic row lock on `wallets`                | Correctness over throughput on hot wallets       |
| Idempotency (HTTP)    | `UNIQUE (idempotency_key)`                       | Header is the source of truth                    |
| Idempotency (payload) | `payload_hash` comparison                        | Same key + different body = conflict, not replay |
| Idempotency (SQS)     | `UNIQUE (consumer_name, message_id)`             | Dedup by SQS MessageId, not business ID          |
| Outbox                | Same SQL transaction as wallet + ledger          | At-least-once delivery, safe for consumers       |
| Outbox publisher      | `em.fork()` per cycle                            | Request-scoped EM is not available in background |
| Sweeper               | Bounded retry + TTL, `PESSIMISTIC_WRITE` per row | Deferred resolution with no double-apply         |
| Logs                  | `nestjs-pino` with redaction                     | Structured JSON, no PII                          |
| Metrics               | Prometheus at `/metrics`                         | Counters by status, inbox dups, outbox lag       |

Full discussion of each decision, including the trade-offs and known
limitations: [`ARCHITECTURE.md`](./ARCHITECTURE.md).

---

## What is deliberately not implemented

- **Authentication** — spec §2 accepts this omission provided it is documented.
  Extension point: `src/infrastructure/http/guards/` + an `AUTH_ENABLED` flag.
  Full design in [`ARCHITECTURE.md`](./ARCHITECTURE.md) §2.
- **Outbox DLQ handler** — `FAILED` outbox rows are inspected manually.
- **Distributed lock** — PostgreSQL row lock is sufficient at this scale.

All three are documented trade-offs, not unfinished work.

---

## License

This is a technical challenge submission. No license is implied.
