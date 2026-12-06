import { Injectable } from "@nestjs/common";
import { EntityManager, LockMode } from "@mikro-orm/postgresql";
import { PinoLogger, InjectPinoLogger } from "nestjs-pino";
import { Counter } from "prom-client";
import { InjectMetric } from "@willsoto/nestjs-prometheus";
import { createHash } from "crypto";

import { Wallet } from "../../domain/wallet/wallet.entity";
import { WagerTransaction } from "../../domain/wager-transaction/wager-transaction.entity";
import {
  WagerTransactionType,
  WagerTransactionStatus,
  FailureCode,
} from "../../domain/wager-transaction/enums";
import {
  WalletLedgerEntry,
  LedgerDirection,
} from "../../domain/ledger/wallet-ledger-entry.entity";
import {
  OutboxMessage,
  OutboxStatus,
} from "../../domain/outbox/outbox-message.entity";
import { Money } from "../../domain/money/money";
import { WagerTransactionDto } from "../dto/wager-transaction.dto";
import { EventTypes } from "../../infrastructure/messaging/event-types";

export interface ProcessResult {
  txn: WagerTransaction;
  replayed: boolean;
  balanceAfter?: string;
}

export type SweepOutcome =
  | "resolved"
  | "expired"
  | "rejected"
  | "still_waiting";

interface ReferenceValidationInput {
  providerId: string;
  playerId: string;
  walletId: string;
  currency: string;
  roundId?: string;
  kind: WagerTransactionType;
  amount: string;
  referenceExternalTransactionId?: string;
}

const PENDING_REFERENCE_TTL_MS = Number(
  process.env.PENDING_REFERENCE_TTL_MS ?? 3_600_000,
);

export function computePayloadHash(dto: WagerTransactionDto): string {
  const canonical = {
    providerId: dto.providerId,
    externalTransactionId: dto.externalTransactionId,
    playerId: dto.playerId,
    walletId: dto.walletId,
    roundId: dto.roundId,
    gameId: dto.gameId,
    kind: dto.kind,
    money: { amount: dto.money.amount, currency: dto.money.currency },
    referenceExternalTransactionId: dto.referenceExternalTransactionId ?? null,
  };
  const sorted = Object.keys(canonical)
    .sort()
    .reduce(
      (a, k) => {
        (a as any)[k] = (canonical as any)[k];
        return a;
      },
      {} as Record<string, unknown>,
    );
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

interface TransactionCallbackResult {
  txn: WagerTransaction;
  replayed: boolean;
}

@Injectable()
export class ProcessWagerTransactionUseCase {
  constructor(
    private readonly em: EntityManager,
    @InjectPinoLogger(ProcessWagerTransactionUseCase.name)
    private readonly log: PinoLogger,
    @InjectMetric("wager_transactions_processed_total")
    private readonly processedCounter: Counter<string>,
    @InjectMetric("wager_transactions_rejected_total")
    private readonly rejectedCounter: Counter<string>,
  ) {}

  // ═══════════════════════════════════════════════════════════════
  // PUBLIC: execute (unchanged behaviour, refactored internals)
  // ═══════════════════════════════════════════════════════════════
  async execute(
    dto: WagerTransactionDto,
    correlationId: string,
    idempotencyHeader?: string,
  ): Promise<ProcessResult> {
    const idempotencyKey =
      idempotencyHeader ?? `${dto.providerId}:${dto.externalTransactionId}`;
    const payloadHash = computePayloadHash(dto);

    const existing = await this.em
      .fork()
      .findOne(WagerTransaction, { idempotencyKey });
    if (existing) {
      if (!existing.matchesPayload(payloadHash))
        throw new Error("IDEMPOTENCY_KEY_REUSED");
      this.emitOutcome(existing, true, correlationId);
      return {
        txn: existing,
        replayed: true,
        balanceAfter: existing.balanceAfter,
      };
    }

    try {
      return await this._runOnce(
        dto,
        idempotencyKey,
        payloadHash,
        correlationId,
      );
    } catch (err: any) {
      const msg = String(err?.message ?? "");
      const isUniqueViolation =
        /duplicate key value violates unique constraint/i.test(msg) &&
        /wager_transactions_idempotency_key_unique/.test(msg);
      if (!isUniqueViolation) throw err;

      const fork = this.em.fork();
      try {
        const winner = await fork.findOne(WagerTransaction, { idempotencyKey });
        if (!winner) throw err;
        if (!winner.matchesPayload(payloadHash))
          throw new Error("IDEMPOTENCY_KEY_REUSED");
        this.emitOutcome(winner, true, correlationId);
        return {
          txn: winner,
          replayed: true,
          balanceAfter: winner.balanceAfter,
        };
      } finally {
        fork.clear();
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // PUBLIC: resolvePending — called by the sweeper
  // ═══════════════════════════════════════════════════════════════
  async resolvePending(
    transactionId: string,
    correlationId: string,
  ): Promise<SweepOutcome | null> {
    const result = await this.em.transactional(async (tx) => {
      // 1. Row must still be PENDING_REFERENCE — conditional lock
      const txn = await tx.findOne(
        WagerTransaction,
        { id: transactionId, status: WagerTransactionStatus.PENDING_REFERENCE },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!txn) return null; // another sweeper resolved it

      // 2. TTL expired? Reap.
      if (txn.isReferenceExpired(new Date(), PENDING_REFERENCE_TTL_MS)) {
        txn.reject(FailureCode.REFERENCE_EXPIRED);
        tx.persist(
          this.outbox(
            EventTypes.WagerTransactionRejected,
            txn.id,
            {
              transactionId: txn.id,
              failureCode: txn.failureCode,
              referenceExternalTransactionId:
                txn.referenceExternalTransactionId,
            },
            correlationId,
          ),
        );
        await tx.flush();
        return { txn, outcome: "expired" as const };
      }

      // 3. Lock the wallet
      const wallet = await tx.findOne(
        Wallet,
        { id: txn.walletId },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!wallet) throw new Error("WALLET_NOT_FOUND");

      // 4. Re-validate reference against the current state
      try {
        const reference = await this.validateReference(tx, this.fromTxn(txn));

        if (reference === "PENDING_REFERENCE" || reference === null) {
          // Still waiting — schedule the next attempt
          txn.scheduleReferenceRetry(new Date());
          await tx.flush();
          return { txn, outcome: "still_waiting" as const };
        }

        // 5. Reference is now PROCESSED — apply the deferred delta
        await this.applyAndFinalize(tx, txn, wallet, reference, correlationId);
        await tx.flush();
        return { txn, outcome: "resolved" as const };
      } catch (err: any) {
        await tx.refresh(wallet);
        txn.reject(this.mapFailure(err));
        tx.persist(
          this.outbox(
            EventTypes.WagerTransactionRejected,
            txn.id,
            {
              transactionId: txn.id,
              failureCode: txn.failureCode,
            },
            correlationId,
          ),
        );
        await tx.flush();
        return { txn, outcome: "rejected" as const };
      }
    });

    if (!result) return null;

    this.emitOutcome(result.txn, false, correlationId);
    return result.outcome;
  }

  // ═══════════════════════════════════════════════════════════════
  // _runOnce — unchanged behaviour, uses the shared helper
  // ═══════════════════════════════════════════════════════════════
  private async _runOnce(
    dto: WagerTransactionDto,
    idempotencyKey: string,
    payloadHash: string,
    correlationId: string,
  ): Promise<ProcessResult> {
    const { txn, replayed } = await this.em.transactional(
      async (tx): Promise<TransactionCallbackResult> => {
        const existing = await tx.findOne(WagerTransaction, { idempotencyKey });
        if (existing) {
          if (!existing.matchesPayload(payloadHash))
            throw new Error("IDEMPOTENCY_KEY_REUSED");
          return { txn: existing, replayed: true };
        }

        const wallet = await tx.findOne(
          Wallet,
          { id: dto.walletId },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
        );
        if (!wallet) throw new Error("WALLET_NOT_FOUND");
        if (wallet.currency !== dto.money.currency)
          throw new Error("CURRENCY_MISMATCH");

        const txn = WagerTransaction.create({
          providerId: dto.providerId,
          externalTransactionId: dto.externalTransactionId,
          idempotencyKey,
          payloadHash,
          walletId: dto.walletId,
          playerId: dto.playerId,
          roundId: dto.roundId,
          gameId: dto.gameId,
          kind: dto.kind,
          amount: dto.money.amount,
          currency: dto.money.currency,
          referenceExternalTransactionId: dto.referenceExternalTransactionId,
        });
        tx.persist(txn);

        try {
          const reference = await this.validateReference(tx, this.fromDto(dto));

          if (reference === "PENDING_REFERENCE") {
            txn.markPendingReference();
            tx.persist(
              this.outbox(
                EventTypes.WagerTransactionPendingReference,
                txn.id,
                {
                  transactionId: txn.id,
                  referenceExternalTransactionId:
                    dto.referenceExternalTransactionId,
                },
                correlationId,
              ),
            );
            await tx.flush();
            return { txn, replayed: false };
          }

          await this.applyAndFinalize(
            tx,
            txn,
            wallet,
            reference,
            correlationId,
          );
        } catch (err: any) {
          await tx.refresh(wallet);
          txn.reject(this.mapFailure(err));
          tx.persist(
            this.outbox(
              EventTypes.WagerTransactionRejected,
              txn.id,
              {
                transactionId: txn.id,
                failureCode: txn.failureCode,
              },
              correlationId,
            ),
          );
        }

        await tx.flush();
        return { txn, replayed: false };
      },
    );

    this.emitOutcome(txn, replayed, correlationId);
    return { txn, replayed, balanceAfter: txn.balanceAfter };
  }

  // ═══════════════════════════════════════════════════════════════
  // Shared helper: apply + ledger + outbox + markProcessed
  // ═══════════════════════════════════════════════════════════════
  private async applyAndFinalize(
    tx: EntityManager,
    txn: WagerTransaction,
    wallet: Wallet,
    reference: WagerTransaction | null,
    correlationId: string,
  ): Promise<void> {
    const { before, after, direction } = this.applyOperation(
      wallet,
      txn,
      reference,
      await this.deltaOfReference(tx, reference),
    );

    if (direction !== null) {
      tx.persist(
        WalletLedgerEntry.create({
          walletId: wallet.id,
          transactionId: txn.id,
          direction,
          amount: after.subtract(before).isNegative()
            ? before.subtract(after).toStorageString()
            : after.subtract(before).toStorageString(),
          currency: wallet.currency,
          balanceBefore: before.toStorageString(),
          balanceAfter: after.toStorageString(),
        }),
      );

      tx.persist(
        this.outbox(
          EventTypes.WalletBalanceChanged,
          wallet.id,
          {
            walletId: wallet.id,
            balanceAfter: after.toStorageString(),
            currency: wallet.currency,
          },
          correlationId,
        ),
      );
    }

    txn.markProcessed(reference?.id, after.toStorageString());
    tx.persist(
      this.outbox(
        EventTypes.WagerTransactionProcessed,
        txn.id,
        {
          transactionId: txn.id,
          status: txn.status,
          walletId: wallet.id,
        },
        correlationId,
      ),
    );
  }

  // ═══════════════════════════════════════════════════════════════
  // Helpers: input shims for validateReference
  // ═══════════════════════════════════════════════════════════════
  private fromDto(dto: WagerTransactionDto): ReferenceValidationInput {
    return {
      providerId: dto.providerId,
      playerId: dto.playerId,
      walletId: dto.walletId,
      currency: dto.money.currency,
      roundId: dto.roundId,
      kind: dto.kind,
      amount: dto.money.amount,
      referenceExternalTransactionId: dto.referenceExternalTransactionId,
    };
  }

  private fromTxn(txn: WagerTransaction): ReferenceValidationInput {
    return {
      providerId: txn.providerId,
      playerId: txn.playerId,
      walletId: txn.walletId,
      currency: txn.currency,
      roundId: txn.roundId,
      kind: txn.kind,
      amount: txn.amount,
      referenceExternalTransactionId: txn.referenceExternalTransactionId,
    };
  }

  // ═══════════════════════════════════════════════════════════════
  // validateReference — takes the shim, unchanged logic
  // ═══════════════════════════════════════════════════════════════
  private async validateReference(
    tx: EntityManager,
    input: ReferenceValidationInput,
  ): Promise<WagerTransaction | null | "PENDING_REFERENCE"> {
    const needsReference =
      input.kind === WagerTransactionType.REFUND ||
      input.kind === WagerTransactionType.ROLLBACK;
    if (!needsReference) return null;

    if (!input.referenceExternalTransactionId)
      throw new Error("REFERENCE_NOT_FOUND");

    const reference = await tx.findOne(WagerTransaction, {
      providerId: input.providerId,
      externalTransactionId: input.referenceExternalTransactionId,
    });

    if (!reference) return "PENDING_REFERENCE";
    if (
      reference.status === WagerTransactionStatus.PENDING ||
      reference.status === WagerTransactionStatus.PENDING_REFERENCE
    )
      return "PENDING_REFERENCE";
    if (
      reference.status === WagerTransactionStatus.REJECTED ||
      reference.status === WagerTransactionStatus.FAILED
    )
      throw new Error("REFERENCE_NOT_FOUND");

    if (reference.walletId !== input.walletId)
      throw new Error("REFERENCE_NOT_FOUND");
    if (reference.playerId !== input.playerId)
      throw new Error("REFERENCE_NOT_FOUND");
    if (reference.currency !== input.currency)
      throw new Error("REFERENCE_NOT_FOUND");
    if (
      reference.roundId &&
      input.roundId &&
      reference.roundId !== input.roundId
    ) {
      throw new Error("REFERENCE_NOT_FOUND");
    }

    if (
      input.kind === WagerTransactionType.REFUND &&
      reference.kind !== WagerTransactionType.BET
    ) {
      throw new Error("INVALID_STATE");
    }
    if (
      input.kind === WagerTransactionType.ROLLBACK &&
      reference.kind !== WagerTransactionType.BET &&
      reference.kind !== WagerTransactionType.WIN &&
      reference.kind !== WagerTransactionType.REFUND
    )
      throw new Error("INVALID_STATE");

    if (
      !Money.from({
        amount: reference.amount,
        currency: reference.currency,
      }).equals(Money.from({ amount: input.amount, currency: input.currency }))
    ) {
      throw new Error("INVALID_STATE");
    }

    const alreadyReversed = await tx.findOne(WagerTransaction, {
      providerId: input.providerId,
      referenceExternalTransactionId: input.referenceExternalTransactionId,
      kind: input.kind,
      status: WagerTransactionStatus.PROCESSED,
    });
    if (alreadyReversed) throw new Error("ALREADY_REVERSED");

    return reference;
  }

  // ═══════════════════════════════════════════════════════════════
  // applyOperation — takes the entity instead of the DTO
  // ═══════════════════════════════════════════════════════════════
  private applyOperation(
    wallet: Wallet,
    txn: WagerTransaction,
    reference: WagerTransaction | null,
    refDelta: Money | null,
  ): { before: Money; after: Money; direction: LedgerDirection | null } {
    const money = Money.from({ amount: txn.amount, currency: txn.currency });

    switch (txn.kind) {
      case WagerTransactionType.BET: {
        const r = wallet.debit(money);
        return {
          before: r.before,
          after: r.after,
          direction: LedgerDirection.DEBIT,
        };
      }
      case WagerTransactionType.WIN:
      case WagerTransactionType.REFUND: {
        const r = wallet.credit(money);
        return {
          before: r.before,
          after: r.after,
          direction: LedgerDirection.CREDIT,
        };
      }
      case WagerTransactionType.LOSS: {
        const b = wallet.balanceValue;
        return { before: b, after: b, direction: null };
      }
      case WagerTransactionType.ROLLBACK: {
        if (!refDelta || refDelta.isZero()) {
          const b = wallet.balanceValue;
          return { before: b, after: b, direction: null };
        }
        const inverse = refDelta.negate();
        const r = wallet.revert(inverse);
        return {
          before: r.before,
          after: r.after,
          direction: inverse.isNegative()
            ? LedgerDirection.DEBIT
            : LedgerDirection.CREDIT,
        };
      }
      default:
        throw new Error("INVALID_STATE");
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // deltaOfReference — unchanged
  // ═══════════════════════════════════════════════════════════════
  private async deltaOfReference(
    tx: EntityManager,
    ref: WagerTransaction | null,
  ): Promise<Money | null> {
    if (!ref) return null;
    const entry = await tx.findOne(WalletLedgerEntry, {
      transactionId: ref.id,
    });
    if (!entry) return null;
    const amount = Money.from({
      amount: entry.amount,
      currency: entry.currency,
    });
    return entry.direction === LedgerDirection.DEBIT ? amount.negate() : amount;
  }

  // ═══════════════════════════════════════════════════════════════
  // emitOutcome — now takes the txn directly (no dto)
  // ═══════════════════════════════════════════════════════════════
  private emitOutcome(
    txn: WagerTransaction,
    replayed: boolean,
    correlationId: string,
  ): void {
    if (replayed) {
      this.log.info({
        event: "wager.idempotent_replay",
        transactionId: txn.id,
        providerId: txn.providerId,
        externalTransactionId: txn.externalTransactionId,
        status: txn.status,
        correlationId,
      });
      return;
    }

    if (txn.status === WagerTransactionStatus.PROCESSED) {
      this.log.info({
        event: "wager.processed",
        transactionId: txn.id,
        walletId: txn.walletId,
        providerId: txn.providerId,
        kind: txn.kind,
        status: txn.status,
        correlationId,
      });
      this.processedCounter.inc({ type: txn.kind });
    } else if (txn.status === WagerTransactionStatus.PENDING_REFERENCE) {
      this.log.info({
        event: "wager.pending_reference",
        transactionId: txn.id,
        walletId: txn.walletId,
        providerId: txn.providerId,
        kind: txn.kind,
        referenceExternalTransactionId: txn.referenceExternalTransactionId,
        correlationId,
      });
    } else {
      this.log.warn({
        event: "wager.rejected",
        transactionId: txn.id,
        walletId: txn.walletId,
        providerId: txn.providerId,
        kind: txn.kind,
        status: txn.status,
        failureCode: txn.failureCode,
        correlationId,
      });
      this.rejectedCounter.inc({ failure_code: txn.failureCode ?? "UNKNOWN" });
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // mapFailure / outbox — unchanged
  // ═══════════════════════════════════════════════════════════════
  private mapFailure(err: any): FailureCode {
    const msg = String(err?.message ?? "");
    if (msg.includes("REVERSAL_WOULD_BE_NEGATIVE"))
      return FailureCode.REVERSAL_WOULD_BE_NEGATIVE;
    if (msg.includes("INSUFFICIENT")) return FailureCode.BALANCE_INSUFFICIENT;
    if (msg.includes("CURRENCY")) return FailureCode.CURRENCY_MISMATCH;
    if (msg.includes("REFERENCE")) return FailureCode.REFERENCE_NOT_FOUND;
    if (msg.includes("ALREADY")) return FailureCode.ALREADY_REVERSED;
    if (msg.includes("IDEMPOTENCY")) return FailureCode.IDEMPOTENCY_KEY_REUSED;
    return FailureCode.INVALID_STATE;
  }

  private outbox(
    type: string,
    aggregateId: string,
    payload: unknown,
    correlationId: string,
  ): OutboxMessage {
    const m = new OutboxMessage();
    m.eventType = type;
    m.aggregateId = aggregateId;
    m.payload = { ...(payload as object), correlationId };
    m.status = OutboxStatus.PENDING;
    return m;
  }
}
