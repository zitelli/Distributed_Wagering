# Architecture

A distributed wagering processor implementing the backend-challenge specification.
This document describes the design decisions, the data model, the correctness
guarantees, the observability layer, and the trade-offs.

The system is intentionally small: one NestJS process, one PostgreSQL database,
two SQS FIFO queues (one per direction), one dead-letter queue, and one
LocalStack container. The complexity is not in the code volume — it is in the
correctness properties the system must hold under concurrency, retries,
redelivery, and out-of-order arrival.

---

## 1. Stack

| Layer     | Choice                                            | Version                             | Reason                                                                                                                                |
| :-------- | :------------------------------------------------ | :---------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime   | **Bun**                                           | 1.4.x                               | Mandated by the challenge. Fast startup, native TypeScript, integrated test runner.                                                   |
| Framework | **NestJS**                                        | 12                                  | Structured dependency injection, first-class MikroORM integration.                                                                    |
| ORM       | **MikroORM**                                      | 7.2.x                               | Unit of Work, native pessimistic locking, migration tooling, strict decimal column mapping.                                           |
| Database  | **PostgreSQL**                                    | 15                                  | `NUMERIC(precision, scale)`, `FOR UPDATE` row locks, partial and composite indexes, check constraints.                                |
| Messaging | **AWS SQS (FIFO)** via **LocalStack**             | LocalStack `2026.11.1` (Hobby tier) | The challenge requires a real queue with `MessageGroupId` ordering, visibility timeouts, and a DLQ. LocalStack provides this offline. |
| Money     | **`decimal.js`**                                  | 10.x                                | Arbitrary-precision decimal arithmetic. JavaScript `number` is never used for money.                                                  |
| Logging   | **`nestjs-pino` + `pino`**                        | latest                              | JSON structured logs with per-request correlation and redaction of financial fields.                                                  |
| Metrics   | **`@willsoto/nestjs-prometheus` + `prom-client`** | latest                              | Prometheus exposition at `GET /metrics`.                                                                                              |

**No** Prisma, **no** TypeORM, **no** floating point, **no** direct AWS access.

The `tsconfig.json` declares `"types": ["bun", "node"]` and
`"include": ["src", "test", "scripts"]` so that Bun-only scripts get the same
type surface as application code. `@types/bun` and `@types/node` are dev
dependencies.

---

## 2. Authentication

**Decision: authentication is deliberately omitted.** The spec (§2) accepts
this provided the decision is documented and the extension point is explicit.

**Rationale.** Authentication does not earn points in the evaluation table
(§14), and the timebox is better spent on correctness. The spec also states
the challenge is not about hand-rolled authentication — writing a user table
with password hashes is explicitly discouraged.

**Design if authentication were added.** External identity provider (Keycloak
or Zitadel) issuing OIDC tokens. A `ProviderIdentityGuard` would:

1. Read the `Authorization: Bearer <jwt>` header.
2. Verify the JWT signature against the IdP's JWKS endpoint.
3. Extract the `providerId` claim.
4. Compare it against the `providerId` field of the request body — the same
   cross-check `validateReference()` already performs for `REFUND`/`ROLLBACK`.
   A token issued for `provider-a` cannot submit a transaction claiming
   `providerId: "provider-b"`.

**Extension point in code.** `src/infrastructure/http/guards/` exists but is
empty. An `AUTH_ENABLED` environment variable would gate a future `AuthGuard`:

- `AUTH_ENABLED=false` (default): guard runs as a no-op.
- `AUTH_ENABLED=true`: guard performs the OIDC verification above.

Health endpoints remain public in either mode, as the spec requires.

**SQS channel.** Messages from the queue are treated as a trusted internal
channel — no authentication is applied. The provider identity inside the
message body remains subject to all the domain-level validation described in
§10.

---

## 3. High-Level Flow

```
             ┌───────────────────────────────────────────┐
             │              HTTP clients                 │
             └──────────────────┬────────────────────────┘
                                │  POST /wagering/transactions
                                ▼
                ┌────────────────────────────────┐
                │   WageringController           │
                └───────────────┬────────────────┘
                                ▼
                ┌────────────────────────────────┐
                │  ProcessWagerTransaction       │
                │           UseCase              │
                └──┬──────────────────┬──────────┘
                   │                  │
                   ▼                  ▼
        ┌───────────────────┐   ┌─────────────────┐
        │  wallets          │   │  outbox_messages│
        │  wager_txns       │   │  (same SQL tx)  │
        │  ledger_entries   │   └────────┬────────┘
        └───────────────────┘            │
                   ▲                     ▼
                   │           ┌────────────────────┐
                   │           │  OutboxWorker      │
                   │           │  (forks EM/cycle)  │
                   │           └────────┬───────────┘
                   │                    │  SqsPublisher
                   │                    ▼
                   │           ┌────────────────────┐
                   │           │  SQS wager-events  │  ← outbound
                   │           │  (consumed by      │
                   │           │   downstream)      │
                   │           └────────────────────┘
                   │
                   │           ┌────────────────────┐
                   │           │  SQS wager-        │
                   │           │  transactions      │  ← inbound
                   │           └────────┬───────────┘
                   │                    │
                   │                    ▼
                   │           ┌────────────────────┐
                   │           │  SqsConsumer       │
                   │           │  (inbox dedup)     │
                   │           └────────┬───────────┘
                   │                    │
                   └────────────────────┘
                        (same use case)

       ┌────────────────────────────┐
       │  PendingReferenceWorker    │   sweeps PENDING_REFERENCE
       │  (resolves or expires)     │   every 5 s
       └────────────┬───────────────┘
                    │
                    ▼
            (same use case)
```

The **same use case** is invoked from the HTTP controller, the SQS consumer,
and the PENDING_REFERENCE sweeper. Any business rule enforced on one path is
automatically enforced on the others; any future rule change lands in one
place.

Read-side endpoints (`GET /wallets/:walletId`, `GET /wallets/:walletId/ledger`,
`GET /wagering/transactions/:transactionId`,
`GET /providers/:providerId/wagering/transactions/:externalTransactionId`,
`POST /wallets/:walletId/reconciliation`) are pure projections of the
write-side state. They do not mutate anything and do not take the wallet lock.

---

## 4. Domain Model

| Entity                  | Table                   | Purpose                                                                                                                                                                |
| :---------------------- | :---------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`Money`**             | _(value object)_        | Immutable amount + ISO-4217 currency. Enforces 2-decimal precision and currency agreement.                                                                             |
| **`Wallet`**            | `wallets`               | Balance, version (manual increment), unique `(player_id, currency)`, `CHECK (balance >= 0)`, `CHECK (version >= 1)`.                                                   |
| **`WagerTransaction`**  | `wager_transactions`    | State machine (`PENDING` → `PROCESSED` / `REJECTED` / `PENDING_REFERENCE` / `FAILED`). Unique `(provider_id, external_transaction_id)` and unique `(idempotency_key)`. |
| **`WalletLedgerEntry`** | `wallet_ledger_entries` | Append-only double-entry ledger. `CHECK` arithmetic invariant. Index `(wallet_id, created_at)`.                                                                        |
| **`InboxMessage`**      | `inbox_messages`        | Persistent SQS dedup. Unique `(consumer_name, message_id)`.                                                                                                            |
| **`OutboxMessage`**     | `outbox_messages`       | Transactional outbox. Status `PENDING` / `SENT` / `FAILED`, index `(status, created_at)`.                                                                              |

### 4.1 Encapsulation model (§6.0 of the spec)

Every entity follows the same pattern:

- **`private constructor`** — the only way to construct is through a factory.
- **`static create(props)`** — for new entities arriving from the outside
  (API, SQS). Validates business rules and generates identifiers.
- **`static rehydrate(state)`** — for reconstructing an already-persisted
  entity. Does **not** re-validate state transitions or business rules; the
  state is trusted because it was written by a prior `create`/factory path.
- **Explicit transition methods** — `markProcessed`, `reject`,
  `markPendingReference`, `scheduleReferenceRetry`, `fail`, `debit`,
  `credit`, `revert`, `open`, `openForWallet`. A terminal state (`PROCESSED`,
  `REJECTED`, `FAILED`) throws `INVALID_STATE` if a transition is attempted
  from it.

`Wallet` opens via `Wallet.open({ playerId, initialBalance })`.
`WagerTransaction` creates via `WagerTransaction.create({...})` for external
kinds, or `WagerTransaction.openForWallet({...})` for the internal `OPENING`
credit.

### 4.2 `OPENING` is a real transaction

The initial balance is not a special string on a ledger row — it produces a
`WagerTransaction` row with `kind = 'OPENING'` and a corresponding `CREDIT`
ledger entry, both written in the same SQL transaction as the wallet creation.
The ledger entry's `transaction_id` is a real UUID that joins to
`wager_transactions.id`, so a query that reconstructs history has no orphan
rows. This satisfies §6.3 of the spec.

### 4.3 `version` semantics

The `wallets.version` column starts at **1** and increments **only when the
balance changes**. It is incremented manually inside `Wallet.debit()`,
`Wallet.credit()`, and `Wallet.revert()` — not via MikroORM's
`{ version: true }` auto-increment, because that would advance on every flush,
including a `LOSS` transaction that moves no money. This matches the spec's
requirement literally: "`version` inicia em `1` após a criação e
**incrementa somente quando o saldo muda**".

The version column is not used for optimistic locking (see §13.3). It is
present for auditability and for the reconciliation endpoint to detect
concurrent modification if such a mode is ever added.

---

## 5. Money Representation

`Money` is a value object wrapping `decimal.js`, constructed only through a
factory:

```typescript
Money.from({ amount: "25.00", currency: "BRL" });
```

- Storage: `NUMERIC(20,2)` for the amount plus `VARCHAR(3)` for the currency.
  **Never** `float`, `double`, or JavaScript `number`.
- Serialization: `toJSON()` returns `{ amount, currency }` (the spec's
  contract format); `toStorageString()` returns the bare decimal string for
  the database; `toString()` is for human-readable logging only.
- Arithmetic refuses to mix currencies — `Money.add` throws on mismatch.
- The `Decimal` internal type never leaks outside the class.
- Input validation rejects: non-string `amount`, more than 2 decimal places,
  empty string, scientific notation, invalid currency code.

The DTO layer accepts the amount as a **decimal string** (`"30.00"`, not
`30`). `class-validator`'s `@Matches(/^\d+(\.\d{1,2})?$/)` rejects anything
else at the HTTP boundary before the domain factory is invoked.

---

## 6. Concurrency Control

**Unit of concurrency: the wallet row.**

Every operation that moves money takes a **pessimistic write lock** on the
wallet row inside the SQL transaction:

```typescript
const wallet = await tx.findOne(
  Wallet,
  { id: dto.walletId },
  { lockMode: LockMode.PESSIMISTIC_WRITE }, // → SELECT ... FOR UPDATE
);
```

This serializes competing operations on the same wallet. The second
transaction blocks until the first commits or rolls back, then re-reads the
updated balance. On a 100.00 BRL wallet, two simultaneous 80.00 BRL bets
produce exactly one `PROCESSED` and one `REJECTED: BALANCE_INSUFFICIENT`.

**Why pessimistic and not optimistic?**

- Optimistic locking requires the application to retry on conflict. For a
  financial operation, a retry is a second side-effect attempt that must be
  idempotency-checked at the application layer; pessimistic locking avoids
  that entirely.
- The pessimistic lock is bounded by one row, and Postgres handles lock
  queuing efficiently. Contention on one wallet is naturally serialized.

**Verification:** `test/concurrency/two-simultaneous-bets.spec.ts`. Asserts
exactly one `PROCESSED`, one `REJECTED: BALANCE_INSUFFICIENT`, final balance
`20.00`, exactly one `DEBIT` ledger row, and `wallets.version == 2`
(1 after create + 1 after the BET).

---

## 7. Idempotency — Three Layers

The system has three independent sources of duplicate work, each with a
persistent guard. All three are enforced in the schema, not in memory.

### 7.1 HTTP replays — `idempotency_key` unique

```sql
UNIQUE (idempotency_key)
```

The `Idempotency-Key` header is the source of truth. If absent, the use case
falls back to `"{providerId}:{externalTransactionId}"` — the spec's
recommended default. The `wager_transactions` row records the key it was
written with, so a replay with the same header can find it with a single
indexed lookup.

### 7.2 Payload conflict — `payload_hash` comparison

```sql
payload_hash varchar(64) NOT NULL   -- SHA-256 of canonical JSON
```

Each `WagerTransaction` carries a hash of the **business payload** (not the
header, not transport metadata). When a replay arrives with the same
`idempotency_key` but a different payload hash, the use case throws
`IDEMPOTENCY_KEY_REUSED` — **not** a replay. This matches §9 of the spec:
_"mesma key com payload diferente → conflito, e **não** replay."_

The canonicalization is a **sorted-key JSON serialization** of the fields
that define the transaction: `providerId`, `externalTransactionId`,
`playerId`, `walletId`, `roundId`, `gameId`, `kind`,
`money: { amount, currency }`, and `referenceExternalTransactionId`. Field
order in the incoming request body does not affect the hash. The algorithm
lives in an exported free function `computePayloadHash(dto)` so the test
suite can derive the same hash the use case derives — they cannot drift.

### 7.3 SQS redelivery — `inbox_messages` unique

```sql
UNIQUE (consumer_name, message_id)
```

The inbox key is the **SQS `MessageId`**, not the business identifier. A
redelivery with a new SQS `MessageId` but the same payload is treated as a
fresh message by the inbox — that is correct, because it corresponds to a
real new delivery. The **transaction-layer** idempotency (§7.1) then
short-circuits the use case, so the money still does not move twice.

**Identity-map cleanup on unique violation.** When the inbox insert raises a
unique violation (two consumer instances racing on the same `MessageId`), the
failed entity remains in the `EntityManager` change set until explicitly
discarded. Both the production consumer and the integration test address this
with `em.clear()` in a `finally` block.
`test/integration/inbox-redelivery.spec.ts` exercises exactly this scenario.

### 7.4 Two columns, two purposes

`wager_transactions` has both `UNIQUE (provider_id, external_transaction_id)`
and `UNIQUE (idempotency_key)`. They are not redundant:

- `idempotency_key` is the **primary** dedup key — the one the use case looks
  up first. It supports clients that use a header distinct from the business
  identity.
- `(provider_id, external_transaction_id)` is the **business** uniqueness
  guarantee — no two transactions from the same provider can ever share an
  external ID. It defends against a client that sends a _different_
  `Idempotency-Key` for the same external transaction.

**Concurrent race resolution.** When two requests with the same
`idempotency_key` arrive in parallel, both miss the fast-path lookup, both
attempt the transaction, and one hits the unique constraint at `flush()`. The
`execute()` method catches that violation, re-reads the winner in a **fresh
fork**, re-checks the payload hash (a concurrent replay with a different
payload is still a conflict, not a replay), and returns the winner's result.
This is exercised by Scenario C of `scripts/load-test.ts`.

---

## 8. Transactional Outbox

Every successful financial operation enqueues one or more events in
`outbox_messages` **inside the same SQL transaction** as the wallet and
ledger writes. This is the only correct way to guarantee that "if the money
moved, the event was recorded" without a two-phase commit with SQS.

Events emitted:

| Event                              | When                                   | Aggregate   |
| :--------------------------------- | :------------------------------------- | :---------- |
| `WagerTransactionProcessed`        | After `txn.markProcessed(...)`         | `txn.id`    |
| `WagerTransactionRejected`         | After `txn.reject(code)`               | `txn.id`    |
| `WalletBalanceChanged`             | Only when the balance actually changed | `wallet.id` |
| `WagerTransactionPendingReference` | When a REFUND/ROLLBACK is parked       | `txn.id`    |

Event names are constants in `src/infrastructure/messaging/event-types.ts`.
Each event payload carries a `correlationId` so downstream systems can
correlate.

### 8.1 The publisher worker

`OutboxWorker` runs a background loop:

1. **Fork a fresh `EntityManager`** at the start of each cycle. The injected
   `EntityManager` in `@mikro-orm/nestjs` is request-scoped and throws
   `RequestContext is not available` outside an HTTP request — a fork is the
   correct pattern for a long-lived worker.
2. Poll `outbox_messages WHERE status = 'PENDING' ORDER BY created_at LIMIT 50`.
3. For each row, call `SqsPublisher.publish({ body, groupId, deduplicationId })`.
4. Mark `SENT` + `published_at` (or `attempts++`, and `FAILED` after 10 tries).
5. `em.flush()`, `em.clear()`, sleep `OUTBOX_POLL_MS` (default 500 ms).

**At-least-once semantics.** A crash between step 4 and the DB flush causes
the same event to be published again on the next cycle. This is safe because
the consumer uses the inbox pattern (§7.3).

**Graceful shutdown.** Implements `OnModuleDestroy` with a `Promise.race`
bounded by 10 s. On `SIGTERM` the current batch finishes and the process
terminates cleanly.

**Verification:** `scripts/smoke.sh` step 11 checks that all outbox rows are
`SENT` (no `PENDING` after 2 seconds).

---

## 9. SQS Consumer

`SqsConsumer` polls `wager-transactions.fifo` with `WaitTimeSeconds: 5` and
a batch of 10. For each message:

1. Fork a fresh `EntityManager`.
2. **Validate the envelope.** Parse `message.Body` and require
   `type === 'WagerTransactionRequested'` with a well-formed `data` object.
   Any other message type (outbox events, foreign messages) is logged and
   **acked immediately**. Malformed bodies are also acked. This prevents the
   retry-loop crash that would occur if an outbox event reached the input
   queue.
3. Check the inbox by SQS `MessageId`. If the row exists → **ack and return**.
4. Call `ProcessWagerTransactionUseCase.execute(dto, correlationId, idempotencyKey)`
   — the exact same code path as the HTTP controller. The `idempotencyKey`
   comes from `data.idempotencyKey` or falls back to
   `providerId:externalTransactionId`.
5. Record the inbox row. A unique violation means another consumer instance
   already recorded this `MessageId` — logged as a race and ignored.
6. Ack the message **only after both the use case transaction and the inbox
   insert have committed**.

### 9.1 Error classification

| Error class                                                                                                                                                                        | Action                                                    |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------- |
| Parse errors (`SyntaxError`, `undefined is not an object`, etc.)                                                                                                                   | Ack — retrying the same bytes will reproduce the error    |
| Known terminal codes (`WALLET_NOT_FOUND`, `CURRENCY_MISMATCH`, `IDEMPOTENCY_KEY_REUSED`, `REFERENCE_NOT_FOUND`, `ALREADY_REVERSED`, `INVALID_STATE`, `REVERSAL_WOULD_BE_NEGATIVE`) | Ack                                                       |
| Transient (network, DB blip, deadlock)                                                                                                                                             | `ChangeMessageVisibility` with visibility timeout → retry |
| Repeated transient failure                                                                                                                                                         | SQS redrive policy → `wager-transactions-dlq.fifo`        |

The poll loop uses **exponential backoff** on transient errors
(1 s → 2 s → 4 s → … capped at 30 s), so a LocalStack restart does not
produce one error per second in the log.

### 9.2 Queue split

Two FIFO queues, one per direction:

| Queue                         | Direction | Producer                          | Consumer            |
| :---------------------------- | :-------- | :-------------------------------- | :------------------ |
| `wager-transactions.fifo`     | Inbound   | External providers                | `SqsConsumer`       |
| `wager-events.fifo`           | Outbound  | `OutboxWorker` via `SqsPublisher` | Downstream systems  |
| `wager-transactions-dlq.fifo` | DLQ       | SQS redrive                       | Manual / monitoring |

The split prevents the consumer from seeing its own outbox events. Without
it, every outbox event would be processed and discarded by the consumer,
wasting SQS operations and producing noise in the DLQ if retries are
misclassified. The envelope type gate (§9 step 2) is a defensive fallback
that keeps the consumer alive if a misconfiguration ever places the wrong
message type back on the input queue.

---

## 10. Reference Validation (REFUND / ROLLBACK)

REFUND and ROLLBACK are **not** symmetric to BET/WIN/LOSS. Both require a
`referenceExternalTransactionId` pointing at a previously-processed
transaction, and both must refuse invalid references. This logic lives in
`ProcessWagerTransactionUseCase.validateReference`.

Rules enforced, in order:

| Check                                                                    | Outcome                          |
| :----------------------------------------------------------------------- | :------------------------------- |
| `referenceExternalTransactionId` is present                              | else → `REFERENCE_NOT_FOUND`     |
| Referenced transaction exists                                            | else → `PENDING_REFERENCE` (§11) |
| Referenced transaction is `PENDING`/`PENDING_REFERENCE`                  | → `PENDING_REFERENCE`            |
| Referenced transaction is `REJECTED`/`FAILED`                            | → `REFERENCE_NOT_FOUND`          |
| Same `walletId`, `playerId`, `currency`                                  | else → `REFERENCE_NOT_FOUND`     |
| Same `roundId` (when both set)                                           | else → `REFERENCE_NOT_FOUND`     |
| REFUND only references BET                                               | else → `INVALID_STATE`           |
| ROLLBACK references only BET/WIN/REFUND                                  | else → `INVALID_STATE`           |
| Amount matches the reference exactly                                     | else → `INVALID_STATE`           |
| No existing `PROCESSED` operation of the **same kind** on this reference | else → `ALREADY_REVERSED`        |

The last rule is what prevents double refunds.

### 10.1 ROLLBACK inversion

A ROLLBACK's delta is the **inverse of the reference's actual effect**, not
a hardcoded `+amount`. The reference's effect is read from its ledger entry:

```typescript
private async deltaOfReference(tx, ref): Promise<Money | null> {
  const entry = await tx.findOne(WalletLedgerEntry, { transactionId: ref.id });
  if (!entry) return null;                          // no money moved (e.g. LOSS)
  return entry.direction === LedgerDirection.DEBIT
    ? Money.from({ amount: entry.amount, currency: entry.currency }).negate()
    : Money.from({ amount: entry.amount, currency: entry.currency });
}
```

Consequences:

- Rolling back a WIN `+50` produces `-50`.
- Rolling back a LOSS (no money moved) is a no-op.
- Rolling back a rollback works without special handling.

### 10.2 Reversal that would go negative

A ROLLBACK that would push the wallet below zero is rejected with a
**distinct** failure code — `REVERSAL_WOULD_BE_NEGATIVE` — not
`BALANCE_INSUFFICIENT`. The two situations are operationally different: an
insufficient balance on a BET means the player cannot afford to place it; a
reversal that would go negative means a refund or rollback was already
applied, or the ledger has drifted. The provider needs to tell them apart.
This is §7 rule 9 of the spec.

The distinction is enforced by `Wallet.revert()`, which throws
`REVERSAL_WOULD_BE_NEGATIVE` instead of the `BALANCE_INSUFFICIENT` that
`Wallet.debit()` throws. `mapFailure` translates each into the matching
`FailureCode` enum value.

---

## 11. `PENDING_REFERENCE` — Deferred Resolution

§7 rule 8 of the spec requires that a REFUND/ROLLBACK arriving **before** its
referenced transaction is persisted in `PENDING_REFERENCE` state and resolved
later. §7.1 specifies a **scheduled worker** with exponential backoff and a
TTL bound.

### 11.1 States

```
                         REFUND / ROLLBACK arrives
                         reference not found
                                 │
                                 ▼
                         ┌───────────────┐
                         │ PENDING_       │
                         │ REFERENCE      │  ← 202 Accepted to caller
                         └───────┬────────┘
                                 │
                  sweeper retries with exponential backoff
                                 │
              ┌──────────────────┼──────────────────┐
              │                  │                  │
    reference arrives     backoff not yet    TTL expired
    and is PROCESSED      elapsed (wait)              │
              │                  │                  │
              ▼                  │                  ▼
      ┌───────────────┐          │          ┌───────────────┐
      │  PROCESSED    │          │          │  REJECTED     │
      │  (deferred    │          │          │  REFERENCE_   │
      │   delta       │          │          │  EXPIRED      │
      │   applied)    │          │          └───────────────┘
      └───────────────┘          │
                                 ▼
                           (stays parked,
                            retried later)
```

### 11.2 Domain state

`WagerTransaction` carries two retry fields:

| Field                       | Type                         | Purpose                                   |
| :-------------------------- | :--------------------------- | :---------------------------------------- |
| `reference_attempts`        | `integer NOT NULL DEFAULT 0` | Incremented on each sweep                 |
| `next_reference_attempt_at` | `timestamptz NULL`           | Earliest time the sweeper should re-check |

Both are indexed together with `status`:
`(status, next_reference_attempt_at)` — the sweeper's due-query is an
indexed read.

### 11.3 The sweeper

`PendingReferenceWorker`
(`src/infrastructure/messaging/pending-reference.worker.ts`) polls every 5 s
(configurable via `PENDING_REFERENCE_POLL_MS`):

1. Query for `PENDING_REFERENCE` rows where
   `next_reference_attempt_at IS NULL OR next_reference_attempt_at <= now()`,
   ordered by `next_reference_attempt_at ASC`, limited to
   `PENDING_REFERENCE_BATCH_SIZE` (50). **No lock on the outer query.**
2. For each candidate, call
   `ProcessWagerTransactionUseCase.resolvePending(id, correlationId)`.
3. `resolvePending` opens its own transaction and re-loads the row with
   `LockMode.PESSIMISTIC_WRITE` **conditionally on
   `status = PENDING_REFERENCE`**. If it returns `null` (another sweeper
   resolved it between the outer query and the lock), skip. This is the
   double-apply guard.

Outcome per row:

| Condition                                            | Action                                                                                                                          |
| :--------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| TTL expired (`created_at + TTL < now()`)             | `reject(REFERENCE_EXPIRED)`, emit `WagerTransactionRejected`                                                                    |
| Reference now PROCESSED                              | re-run `validateReference`, apply the deferred delta via the shared `applyAndFinalize` helper, emit `WagerTransactionProcessed` |
| Reference still missing or not finalized             | `scheduleReferenceRetry(now)`, no outbox event                                                                                  |
| Reference is now REJECTED/FAILED                     | `reject(REFERENCE_NOT_FOUND)`, emit `WagerTransactionRejected`                                                                  |
| Reference validation fails (e.g. `ALREADY_REVERSED`) | `reject(<code>)`, emit `WagerTransactionRejected`                                                                               |

### 11.4 Backoff and TTL

**Backoff.** `min(1000 * 2^attempts, 300_000)` ms — 2s, 4s, 8s, 16s, 32s,
64s, 128s, 256s, then capped at 300s. The first retry is 2 s because most
out-of-order references arrive within a few seconds; the cap at 5 min keeps
a late reference discoverable without hammering the table.

**TTL.** Measured from `created_at` — the moment the reversal first arrived
— configurable via `PENDING_REFERENCE_TTL_MS`, default **1 hour**. At that
point the transaction is rejected with `REFERENCE_EXPIRED`. The TTL and the
backoff cap combine to roughly 15 sweep attempts before expiry.

### 11.5 Why `FOR UPDATE SKIP LOCKED` is not on the outer query

The outer query runs without a lock on purpose. If two worker instances both
see the same candidate in their `SELECT`, only one will win the
`findOne(PESSIMISTIC_WRITE)` inside `resolvePending`; the other gets `null`
and skips. The **correctness guarantee lives in the conditional lock**, not
in the outer query. Using `SKIP LOCKED` on the outer query would reduce the
duplicated `SELECT` traffic — a worthwhile optimisation at high volume — but
it would require the outer query and the inner transaction to share a lock
scope, which complicates the code for no correctness gain at this scale.

### 11.6 Metrics and observability

- `wager_pending_reference_swept_total{result}` — counter, labels
  `resolved`, `expired`, `rejected`, `still_waiting`.
- Structured log events: `pending_ref.worker.started`, `.stopping`,
  `.stopped`; `pending_ref.resolved`, `.expired`, `.rejected`,
  `.still_waiting`, `.poll_error`, `.row_error`.
- The existing `wager.processed` / `wager.rejected` events also fire for
  sweep resolutions, so the standard success/rejection counters increment
  correctly.

### 11.7 Verification

- `test/unit/wager-transaction.entity.spec.ts` — `markPendingReference`,
  `scheduleReferenceRetry`, backoff progression, TTL check.
- `test/integration/pending-reference-resolution.spec.ts` — park → arrive →
  resolve; park → reference REJECTED → REJECTED; park → TTL expired →
  `REFERENCE_EXPIRED`; backoff progression across repeated sweeps; TTL
  boundary.
- `test/concurrency/sweeper-races.spec.ts` — two concurrent `resolvePending`
  calls on the same row (exactly one wins); five sweepers over ten rows (each
  row resolved exactly once); reference arrives between lock acquisition and
  validation.
- `scripts/sweeper-stress.ts` — batch resolution (50 parked refunds), steady
  state under mixed load, cascading dependencies (REFUND → ROLLBACK both
  parked), race resolution (client fires refund and bet in parallel), TTL
  expiry at scale (50 backdated rows).

**Status: implemented.** All 5 stress scenarios and all 3 concurrency tests
pass.

---

## 12. Observability

### 12.1 Structured logs

Logging uses **`nestjs-pino`** with `PinoLogger` injected into every service
that emits an event. `main.ts` calls `app.useLogger(app.get(Logger))` so
Nest's internal boot logs also go through Pino.

Configuration:

- **Pretty in dev** (`pino-pretty`), **raw JSON in production** (env-driven).
- **Correlation ID** — either the incoming `X-Request-Id` or a freshly
  generated UUID, stored on the request via `genReqId`. Background workers
  generate their own per-message correlation ID and pass it explicitly.
- **Redaction** — `*.amount`, `*.playerId`, `*.balanceBefore`,
  `*.balanceAfter`, `authorization`, and `cookie` are redacted from every
  line. The challenge forbids logging full financial payloads.
- **Auto-logging is suppressed for `/health/live`, `/health/ready`, and
  `/metrics`** so probe traffic does not flood the log.

Event names emitted:

| Event                          | Severity | Emitted from                          |
| :----------------------------- | :------- | :------------------------------------ |
| `wager.processed`              | `info`   | Use case (after commit)               |
| `wager.rejected`               | `warn`   | Use case (after commit)               |
| `wager.idempotent_replay`      | `info`   | Use case (replay branch)              |
| `wager.pending_reference`      | `info`   | Use case (`PENDING_REFERENCE` branch) |
| `sqs.consumed`                 | `info`   | Consumer (after ack)                  |
| `sqs.duplicate`                | `debug`  | Consumer (inbox hit)                  |
| `sqs.skipped_foreign_message`  | `debug`  | Consumer (envelope type gate)         |
| `sqs.invalid_request_envelope` | `warn`   | Consumer (malformed data)             |
| `sqs.terminal_error`           | `warn`   | Consumer (parse or terminal code)     |
| `sqs.transient_error`          | `error`  | Consumer (retryable)                  |
| `outbox.published`             | `info`   | Outbox worker                         |
| `outbox.publish_failed`        | `error`  | Outbox worker                         |
| `pending_ref.resolved`         | `info`   | Sweeper                               |
| `pending_ref.expired`          | `warn`   | Sweeper                               |
| `pending_ref.rejected`         | `warn`   | Sweeper                               |
| `pending_ref.still_waiting`    | `debug`  | Sweeper                               |

**Log placement rule:** outcome logs (`wager.processed`, `wager.rejected`,
`wager.pending_reference`) fire **after** `em.transactional` resolves — never
inside the transaction callback. A rolled-back transaction must not claim to
have moved money.

### 12.2 Metrics

Metrics are exposed at `GET /metrics` via **`@willsoto/nestjs-prometheus`**
backed by `prom-client`. `defaultMetrics` is enabled.

Custom metrics:

| Metric                                | Type    | Labels         | Incremented in                  |
| :------------------------------------ | :------ | :------------- | :------------------------------ |
| `wager_transactions_processed_total`  | counter | `type`         | use case, after `markProcessed` |
| `wager_transactions_rejected_total`   | counter | `failure_code` | use case, after `reject`        |
| `wager_inbox_duplicates_total`        | counter | —              | consumer, on inbox hit or race  |
| `wager_outbox_published_total`        | counter | `event_type`   | outbox worker, after publish    |
| `wager_outbox_pending_rows`           | gauge   | —              | outbox worker, end of cycle     |
| `wager_pending_reference_swept_total` | counter | `result`       | sweeper, per outcome            |

The `wager_outbox_pending_rows` gauge is the most operationally meaningful:
under normal load it should return to `0` within one poll interval. If it
stays elevated, either the publisher is failing or SQS is unreachable.

### 12.3 Health checks

| Endpoint            | Checks                                                       | Used by         |
| :------------------ | :----------------------------------------------------------- | :-------------- |
| `GET /health/live`  | Process is alive                                             | Liveness probe  |
| `GET /health/ready` | `SELECT 1` on PostgreSQL **and** `GetQueueAttributes` on SQS | Readiness probe |

Neither endpoint requires authentication.

---

## 13. Failure Code Taxonomy

Every `REJECTED` transaction carries a stable `failureCode`:

| Code                         | Meaning                                                                       | Provider action                                                           |
| :--------------------------- | :---------------------------------------------------------------------------- | :------------------------------------------------------------------------ |
| `BALANCE_INSUFFICIENT`       | Wallet balance would go negative                                              | Do not retry — insufficient funds                                         |
| `CURRENCY_MISMATCH`          | Wallet currency differs from operation                                        | Do not retry — fix the payload                                            |
| `WALLET_NOT_FOUND`           | Wallet does not exist                                                         | Do not retry — fix the payload or create the wallet                       |
| `REFERENCE_NOT_FOUND`        | REFUND/ROLLBACK reference missing, wrong owner, or terminal non-PROCESSED     | Do not retry with the same payload                                        |
| `ALREADY_REVERSED`           | A PROCESSED REFUND/ROLLBACK of the same kind already exists on this reference | Do not retry — the reversal succeeded on a prior attempt                  |
| `INVALID_STATE`              | Operation not allowed in the reference's current state                        | Do not retry — fix the payload                                            |
| `REVERSAL_WOULD_BE_NEGATIVE` | A REFUND/ROLLBACK would push the balance below zero                           | Do not retry automatically — escalate to reconciliation                   |
| `IDEMPOTENCY_KEY_REUSED`     | Same `Idempotency-Key` sent with a different payload                          | Do not retry with this key — either use the original payload or a new key |
| `REFERENCE_EXPIRED`          | A `PENDING_REFERENCE` transaction waited past its TTL                         | Decide whether to resubmit now that the reference may exist               |

These codes are enforced at the schema level (`CHECK` constraint on the
`failure_code` column). The spec's §7.2 requirement — "toda rejeição precisa
carregar um failureCode estável e legível por máquina" — is what the
"provider action" column documents.

---

## 14. Trade-Offs and Known Limitations

### 14.1 Authentication omitted

See §2. Documented as an accepted omission with an explicit extension point.

### 14.2 Optimistic locking is not used

The `wallets.version` column exists and is manually incremented, but the
application does not use `LockMode.OPTIMISTIC`. Pessimistic locking is the
primary strategy (§6). Mixing both would be redundant and would introduce
retry loops with no benefit for single-row contention.

### 14.3 No distributed lock

Serialization is confined to the PostgreSQL row lock on the wallet. This is
sufficient because there is exactly one write path (the use case), invoked
from one process. Multiple instances would still serialize via the same
Postgres row lock.

A distributed lock (Redis, etcd) would be needed only if a second writer held
a competing in-memory view of the balance. There is none.

### 14.4 Outbox DLQ handling is not implemented

If `OutboxWorker` exhausts 10 publish attempts, the row is marked `FAILED`
and left in place. It is not moved to a DLQ. In practice `FAILED` rows are
investigated manually; an operator can reset `status = 'PENDING'` to retry.

### 14.5 Single outbox publisher per poll cycle

The current outbox query is `WHERE status = 'PENDING' ORDER BY created_at
LIMIT 50` with no row lock. Two `OutboxWorker` instances would race on the
same rows — safe for the consumer (idempotent), but wasteful. For higher
throughput, upgrade to `FOR UPDATE SKIP LOCKED`
(`LockMode.PESSIMISTIC_PARTIAL_WRITE`). Not needed at the current volume.

### 14.6 MikroORM v7 API differences

The project targets MikroORM v7, which removed several convenience APIs from
v6:

| v6 idiom                                           | v7 equivalent                                                                       |
| :------------------------------------------------- | :---------------------------------------------------------------------------------- |
| `orm.getSchemaGenerator()`                         | `orm.schema` getter                                                                 |
| `orm.schema.refreshDatabase()`                     | `orm.schema.refresh()`                                                              |
| `em.persistAndFlush(entity)`                       | `em.persist(entity); await em.flush()`                                              |
| `import { … } from '@mikro-orm/core'` (decorators) | `import { … } from '@mikro-orm/decorators/legacy'` (with `ReflectMetadataProvider`) |
| `@Enum(() => X, options)`                          | `@Enum({ items: () => X, ...options })`                                             |

The test harness (`test/integration/test-utils.ts`) mirrors the production
config for these options — in particular, `metadataProvider:
ReflectMetadataProvider` must be set explicitly, otherwise MikroORM v7
cannot resolve the column type of `@Property()` fields whose only type
source is the `design:type` reflection metadata.

---

## 15. Verification

Every claim in this document is verified by an executable artifact. Run them
in this order against a running stack.

### 15.1 Prerequisites

```bash
docker compose up -d
bun install
bun run migration:up
bun run start:dev          # in a separate terminal
```

For the integration tests, create the isolated test database once:

```bash
docker exec -it distributed_wagering-postgres-1 \
  psql -U wager -d postgres -c 'CREATE DATABASE wager_test;'
```

### 15.2 The eight verification commands

| Command                    | Tier        | What it proves                                                                                                                                                               |
| :------------------------- | :---------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run test:unit`        | unit        | `Money` arithmetic and validation, `Wallet` invariants, idempotent-replay fast path, payload-hash conflict, `PENDING_REFERENCE` domain transitions.                          |
| `bun run test:integration` | integration | `process-bet`, `inbox-redelivery`, and `pending-reference-resolution` — atomic writes, rejection paths, dedup, sweeper lifecycle. Real PostgreSQL.                           |
| `bun run test:concurrency` | concurrency | `two-simultaneous-bets`, `fifty-parallel-bets`, `parallel-wallets`, `sweeper-races` — parallel load, idempotent storm, cross-wallet throughput, double-apply prevention.     |
| `bun run smoke`            | E2E         | 13 steps: health, wallet creation, OPENING ledger, BET, balance, replay, `idempotentReplay: true`, rejection (HTTP 422), lookups, outbox, ledger invariants, reconciliation. |
| `bun run op-types`         | E2E         | All five operation kinds with correct sign, plus `ALREADY_REVERSED`, `REFERENCE_NOT_FOUND`, rollback inversion.                                                              |
| `bun run sqs-consumer`     | E2E         | Envelope parsing, inbox dedup, transaction-layer idempotency under redelivery with a new SQS `MessageId`.                                                                    |
| `bun run test:load`        | load        | Scenarios A/B/C (contention, throughput, idempotency storm), latency percentiles, metrics delta, DB invariants.                                                              |
| `bun run sweeper:stress`   | sweeper     | Batch resolution, steady state, cascading dependencies, race resolution, TTL expiry at scale.                                                                                |

All eight commands must pass for a complete verification of the challenge.

### 15.3 Reproducibility

All eight artifacts use unique `playerId` and `externalTransactionId` values
(timestamped / random suffixes), so they are idempotent and can be run
repeatedly without database cleanup between runs. The integration tests use
`wager_test` (dropped and recreated by `orm.schema.refresh()` in
`beforeAll`) so they cannot contaminate the development database.

### 15.4 The single acceptance gate

Across every test and every artifact, the final invariant is:

```
wallet.balance == sum of wallet_ledger_entries (CREDIT − DEBIT)
```

This is asserted in `smoke.sh` step 12, in `scripts/load-test.ts` invariants,
and implicitly by the `CHECK` arithmetic constraint on the ledger table. If a
future change ever violates it, at least one of those three will fail.

---

## 16. Summary

| Requirement (§ of the challenge)                              | Status | Verified by                                                                            |
| :------------------------------------------------------------ | :----- | :------------------------------------------------------------------------------------- |
| 1–4: Stack and structure                                      | ✅     | stack table in §1, `tsconfig.json`                                                     |
| 5: Domain entities                                            | ✅     | entity table in §4                                                                     |
| 5.9: Guarantees in schema                                     | ✅     | 4 `UNIQUE` constraints, 4 `CHECK` constraints                                          |
| 6: Money, ledger, invariants                                  | ✅     | `smoke.sh` step 12 + `process-bet.spec.ts`                                             |
| 6.2: `version` starts at 1, increments only on balance change | ✅     | `two-simultaneous-bets.spec.ts`                                                        |
| 6.3: `OPENING` as a real transaction                          | ✅     | `smoke.sh` step 3                                                                      |
| 7: All five operations + failure codes                        | ✅     | `op-types.sh`                                                                          |
| 7 rule 9: `REVERSAL_WOULD_BE_NEGATIVE`                        | ✅     | `op-types.sh`, §10.2                                                                   |
| 7.1: `PENDING_REFERENCE` deferred resolution                  | ✅     | §11, `pending-reference-resolution.spec.ts`, `sweeper-races.spec.ts`, `sweeper:stress` |
| 7.2: Failure-code taxonomy documented                         | ✅     | §13 with "provider action" column                                                      |
| 8: Concurrency on same wallet                                 | ✅     | 4 concurrency test files                                                               |
| 9: Six HTTP endpoints + reconciliation                        | ✅     | `smoke.sh` steps 1–10 and 13, `op-types.sh`                                            |
| 9: `Idempotency-Key` as source of truth                       | ✅     | `smoke.sh` step 7                                                                      |
| 9: Same key + different payload = conflict                    | ✅     | `process-wager-transaction.use-case.spec.ts`                                           |
| 9: Response carries `balance` and `idempotentReplay`          | ✅     | `smoke.sh` step 7                                                                      |
| 10: SQS consumer + inbox dedup + envelope parsing             | ✅     | `sqs-consumer.sh`                                                                      |
| 11: Transactional outbox                                      | ✅     | `smoke.sh` step 11                                                                     |
| 11: Concurrent idempotent replays safe                        | ✅     | Scenario C of `test:load`                                                              |
| 12: Health checks                                             | ✅     | `smoke.sh` step 1                                                                      |
| 12: Logs + metrics                                            | ✅     | `nestjs-pino` + Prometheus; `curl /metrics`                                            |
| 13–14: Test suite (unit + integration + concurrency)          | ✅     | three `bun test` tiers                                                                 |
| 14: Load test as `bun run test:load`                          | ✅     | `scripts/load-test.ts`                                                                 |
| 2: Authentication decision documented                         | ✅     | §2                                                                                     |

Every § of the specification is verified by at least one executable
artifact. The remaining gaps are the documented trade-offs in §14 —
deliberate design choices, not unfinished work.

The system is correct across:

- **Replay** — a duplicate HTTP request returns the original result without moving money.
- **Concurrency** — parallel operations on one wallet serialize through the row lock.
- **Redelivery** — a duplicate SQS message is absorbed by the inbox and the transaction-layer check.
- **Conflict** — a replay with a different payload is rejected, not silently applied.
- **Failure** — a business rejection is recorded with a stable code and the observed balance.
- **Reversal** — a ROLLBACK inverts its reference's actual ledger effect, including nested reversals.
- **Deferred resolution** — a REFUND arriving before its BET is parked, swept, and applied once the BET arrives.
- **Expiration** — a parked transaction past its TTL is reaped with `REFERENCE_EXPIRED`, not left in limbo.
- **Observability** — every outcome has a structured log line, a counter, and an audit row.
