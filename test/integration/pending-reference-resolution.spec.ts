import "reflect-metadata";
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  mock,
} from "bun:test";

import { createTestContext, TestContext } from "./test-utils";
import { ProcessWagerTransactionUseCase } from "../../src/application/use-cases/process-wager-transaction.use-case";
import { Wallet } from "../../src/domain/wallet/wallet.entity";
import { Money } from "../../src/domain/money/money";
import { WagerTransaction } from "../../src/domain/wager-transaction/wager-transaction.entity";
import {
  WagerTransactionStatus,
  WagerTransactionType,
  FailureCode,
} from "../../src/domain/wager-transaction/enums";
import {
  WalletLedgerEntry,
  LedgerDirection,
} from "../../src/domain/ledger/wallet-ledger-entry.entity";

// ══════════════════════════════════════════════════════════════
// Test doubles for the observability dependencies. They are not
// asserted on — the point of these tests is DB state, not logs.
// ══════════════════════════════════════════════════════════════
function makeLogger() {
  return {
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
    debug: mock(() => {}),
    trace: mock(() => {}),
    fatal: mock(() => {}),
  };
}

function makeCounter() {
  return { inc: mock(() => {}) };
}

describe("PendingReference sweeper (integration)", () => {
  let ctx: TestContext;
  let useCase: ProcessWagerTransactionUseCase;

  beforeAll(async () => {
    ctx = await createTestContext();
    useCase = new ProcessWagerTransactionUseCase(
      ctx.em,
      makeLogger() as any,
      makeCounter() as any,
      makeCounter() as any,
    );
  });

  afterAll(async () => {
    await ctx.close();
  });

  // Fresh identity map per test — the use case opens its own transactions
  // internally, so the outer EntityManager's cache is stale after each call.
  // Clearing it guarantees each findOne reads committed state.
  beforeEach(() => {
    ctx.em.clear();
  });

  // ════════════════════════════════════════════════════════════
  // Helpers
  // ════════════════════════════════════════════════════════════
  async function openWallet(playerId: string, amount: string): Promise<Wallet> {
    const w = Wallet.open({
      playerId,
      initialBalance: Money.from({ amount, currency: "BRL" }),
    });
    ctx.em.persist(w);
    await ctx.em.flush();
    return w;
  }

  async function submitBet(
    playerId: string,
    walletId: string,
    ext: string,
    amount: string,
  ) {
    return useCase.execute(
      {
        providerId: "p",
        externalTransactionId: ext,
        playerId,
        walletId,
        roundId: "r1",
        gameId: "g1",
        kind: WagerTransactionType.BET,
        money: { amount, currency: "BRL" },
      } as any,
      `corr-bet-${ext}`,
    );
  }

  async function parkRefund(
    playerId: string,
    walletId: string,
    ext: string,
    refExt: string,
    amount: string,
  ): Promise<WagerTransaction> {
    const result = await useCase.execute(
      {
        providerId: "p",
        externalTransactionId: ext,
        playerId,
        walletId,
        roundId: "r1",
        gameId: "g1",
        kind: WagerTransactionType.REFUND,
        money: { amount, currency: "BRL" },
        referenceExternalTransactionId: refExt,
      } as any,
      `corr-refund-${ext}`,
    );
    expect(result.txn.status).toBe(WagerTransactionStatus.PENDING_REFERENCE);
    return result.txn;
  }

  /** Load a transaction with a fresh read, bypassing the identity map. */
  async function reloadTxn(id: string): Promise<WagerTransaction | null> {
    ctx.em.clear();
    return ctx.em.findOne(WagerTransaction, { id });
  }

  /** Backdate a transaction's `created_at` by `hoursAgo` hours. */
  async function backdateTxn(id: string, hoursAgo: number): Promise<void> {
    const txn = await ctx.em.findOne(WagerTransaction, { id });
    if (!txn) throw new Error(`backdateTxn: transaction ${id} not found`);
    txn.createdAt = new Date(Date.now() - hoursAgo * 60 * 60 * 1000);
    await ctx.em.flush();
    ctx.em.clear();
  }

  // ════════════════════════════════════════════════════════════
  // Test 1 — promotion: parked REFUND resolves when its BET arrives
  // ════════════════════════════════════════════════════════════
  it("resolves a parked REFUND once its BET arrives", async () => {
    const player = "resolve-p1";
    const wallet = await openWallet(player, "100.00");

    // 1. REFUND first → parked as PENDING_REFERENCE
    const refund = await parkRefund(
      player,
      wallet.id,
      "refund-1",
      "bet-1",
      "30.00",
    );

    // 2. Now the referenced BET arrives → PROCESSED
    const betResult = await submitBet(player, wallet.id, "bet-1", "30.00");
    expect(betResult.txn.status).toBe(WagerTransactionStatus.PROCESSED);

    // 3. Sweep the parked REFUND → resolved
    const outcome = await useCase.resolvePending(refund.id, "corr-sweep-1");
    expect(outcome).toBe("resolved");

    // 4. Assertions
    const refundFresh = await reloadTxn(refund.id);
    expect(refundFresh?.status).toBe(WagerTransactionStatus.PROCESSED);
    expect(refundFresh?.balanceAfter).toBe("100.00");

    ctx.em.clear();
    const walletFresh = await ctx.em.findOne(Wallet, { id: wallet.id });
    expect(walletFresh?.balance).toBe("100.00");

    const credits = await ctx.em.find(WalletLedgerEntry, {
      transactionId: refund.id,
      direction: LedgerDirection.CREDIT,
    });
    expect(credits).toHaveLength(1);
    expect(credits[0].amount).toBe("30.00");
    expect(credits[0].balanceBefore).toBe("70.00");
    expect(credits[0].balanceAfter).toBe("100.00");
  });

  // ════════════════════════════════════════════════════════════
  // Test 2 — reject: parked-with-rejected-reference is rejected, not swept
  // ════════════════════════════════════════════════════════════
  it("rejects a parked REFUND when its reference is REJECTED", async () => {
    const player = "reject-p2";
    const wallet = await openWallet(player, "10.00");

    // BET that will be REJECTED (balance insufficient)
    const badBet = await submitBet(player, wallet.id, "bet-bad", "999.00");
    expect(badBet.txn.status).toBe(WagerTransactionStatus.REJECTED);
    expect(badBet.txn.failureCode).toBe(FailureCode.BALANCE_INSUFFICIENT);

    // REFUND referencing the rejected BET → rejected immediately,
    // never parked, because the reference exists but is terminal non-PROCESSED
    const refundResult = await useCase.execute(
      {
        providerId: "p",
        externalTransactionId: "refund-bad",
        playerId: player,
        walletId: wallet.id,
        roundId: "r1",
        gameId: "g1",
        kind: WagerTransactionType.REFUND,
        money: { amount: "999.00", currency: "BRL" },
        referenceExternalTransactionId: "bet-bad",
      } as any,
      "corr-refund-bad",
    );

    expect(refundResult.txn.status).toBe(WagerTransactionStatus.REJECTED);
    expect(refundResult.txn.failureCode).toBe(FailureCode.REFERENCE_NOT_FOUND);
  });

  // ════════════════════════════════════════════════════════════
  // Test 3 — expiration: parked past TTL is reaped as REFERENCE_EXPIRED
  // ════════════════════════════════════════════════════════════
  it("expires a parked REFUND past the TTL", async () => {
    const player = "expire-p3";
    const wallet = await openWallet(player, "100.00");

    const refund = await parkRefund(
      player,
      wallet.id,
      "refund-never",
      "bet-never",
      "10.00",
    );

    // Backdate past the 1h default TTL
    await backdateTxn(refund.id, 2);

    const outcome = await useCase.resolvePending(
      refund.id,
      "corr-sweep-expire",
    );
    expect(outcome).toBe("expired");

    const refundFresh = await reloadTxn(refund.id);
    expect(refundFresh?.status).toBe(WagerTransactionStatus.REJECTED);
    expect(refundFresh?.failureCode).toBe(FailureCode.REFERENCE_EXPIRED);
  });

  // ════════════════════════════════════════════════════════════
  // Part C, Test 1 — backoff progression across repeated sweeps
  // ════════════════════════════════════════════════════════════
  it("scheduleReferenceRetry increments attempts on each still_waiting sweep", async () => {
    const player = "backoff-p4";
    const wallet = await openWallet(player, "100.00");

    const refund = await parkRefund(
      player,
      wallet.id,
      "backoff-refund",
      "backoff-bet",
      "10.00",
    );

    // After markPendingReference: attempts=1
    let fresh = await reloadTxn(refund.id);
    expect(fresh?.referenceAttempts).toBe(1);
    expect(fresh?.nextReferenceAttemptAt).toBeDefined();

    // Sweep #1 — reference still missing → attempts=2
    const outcome1 = await useCase.resolvePending(refund.id, "corr-sweep-1");
    expect(outcome1).toBe("still_waiting");
    fresh = await reloadTxn(refund.id);
    expect(fresh?.referenceAttempts).toBe(2);
    expect(fresh?.status).toBe(WagerTransactionStatus.PENDING_REFERENCE);

    // Sweep #2 → attempts=3
    const outcome2 = await useCase.resolvePending(refund.id, "corr-sweep-2");
    expect(outcome2).toBe("still_waiting");
    fresh = await reloadTxn(refund.id);
    expect(fresh?.referenceAttempts).toBe(3);

    // Sweep #3 → attempts=4
    const outcome3 = await useCase.resolvePending(refund.id, "corr-sweep-3");
    expect(outcome3).toBe("still_waiting");
    fresh = await reloadTxn(refund.id);
    expect(fresh?.referenceAttempts).toBe(4);
  });

  // ════════════════════════════════════════════════════════════
  // Part C, Test 2 — TTL boundary: expired vs still-waiting
  // ════════════════════════════════════════════════════════════
  it("TTL boundary: 2h past → expired; freshly parked → still waiting", async () => {
    // ── Case A: well past the TTL → expired ─────────────────
    const walletA = await openWallet("ttl-a", "100.00");
    const expired = await parkRefund(
      "ttl-a",
      walletA.id,
      "ttl-refund-a",
      "ttl-bet-a",
      "5.00",
    );
    await backdateTxn(expired.id, 2);

    const outcomeA = await useCase.resolvePending(expired.id, "corr-ttl-a");
    expect(outcomeA).toBe("expired");

    const expiredFresh = await reloadTxn(expired.id);
    expect(expiredFresh?.status).toBe(WagerTransactionStatus.REJECTED);
    expect(expiredFresh?.failureCode).toBe(FailureCode.REFERENCE_EXPIRED);

    // ── Case B: freshly parked → still waiting (TTL not exceeded) ─
    const walletB = await openWallet("ttl-b", "100.00");
    const fresh = await parkRefund(
      "ttl-b",
      walletB.id,
      "ttl-refund-b",
      "ttl-bet-b",
      "5.00",
    );

    const outcomeB = await useCase.resolvePending(fresh.id, "corr-ttl-b");
    expect(outcomeB).toBe("still_waiting");

    const freshFresh = await reloadTxn(fresh.id);
    expect(freshFresh?.status).toBe(WagerTransactionStatus.PENDING_REFERENCE);
  });
});
