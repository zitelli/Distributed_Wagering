import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll, mock } from "bun:test";

import { createTestContext, TestContext } from "../integration/test-utils";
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

function makeLogger() {
  return {
    info: mock(),
    warn: mock(),
    error: mock(),
    debug: mock(),
    trace: mock(),
    fatal: mock(),
  };
}
function makeCounter() {
  return { inc: mock() };
}

describe("Sweeper concurrency races", () => {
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

  async function openWallet(playerId: string, amount: string): Promise<Wallet> {
    const w = Wallet.open({
      playerId,
      initialBalance: Money.from({ amount, currency: "BRL" }),
    });
    ctx.em.persist(w);
    await ctx.em.flush();
    return w;
  }

  async function parkRefund(
    playerId: string,
    walletId: string,
    ext: string,
    ref: string,
  ): Promise<WagerTransaction> {
    const r = await useCase.execute(
      {
        providerId: "p",
        externalTransactionId: ext,
        playerId,
        walletId,
        roundId: "r1",
        gameId: "g1",
        kind: WagerTransactionType.REFUND,
        money: { amount: "20.00", currency: "BRL" },
        referenceExternalTransactionId: ref,
      } as any,
      `corr-park-${ext}`,
    );
    expect(r.txn.status).toBe(WagerTransactionStatus.PENDING_REFERENCE);
    return r.txn;
  }

  it("two concurrent resolvePending calls on the same row: exactly one wins", async () => {
    const player = "race-double-1";
    const w = await openWallet(player, "100.00");
    const parked = await parkRefund(
      player,
      w.id,
      "double-r-1",
      "double-missing-bet-1",
    );

    await useCase.execute(
      {
        providerId: "p",
        externalTransactionId: "double-missing-bet-1",
        playerId: player,
        walletId: w.id,
        roundId: "r1",
        gameId: "g1",
        kind: WagerTransactionType.BET,
        money: { amount: "20.00", currency: "BRL" },
      } as any,
      "corr-double-bet-1",
    );

    // Fire two sweepers on the same row simultaneously
    const outcomes = await Promise.all([
      useCase.resolvePending(parked.id, "corr-sweep-a"),
      useCase.resolvePending(parked.id, "corr-sweep-b"),
    ]);

    // Exactly one "resolved", one null (or another idempotent outcome)
    const resolved = outcomes.filter((o) => o === "resolved").length;
    expect(resolved).toBe(1);
    expect(outcomes.filter((o) => o === null).length).toBe(1);

    // Exactly one ledger credit for this transaction — no double-apply
    const entries = await ctx.em.find(WalletLedgerEntry, {
      transactionId: parked.id,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].direction).toBe(LedgerDirection.CREDIT);
    expect(entries[0].amount).toBe("20.00");

    // Final balance is correct (100 - 20 + 20 = 100)
    const final = await ctx.em.findOne(Wallet, { id: w.id });
    expect(final?.balance).toBe("100.00");
  });

  it("five sweepers fan out over 10 parked rows: each row resolved exactly once", async () => {
    const player = "race-fanout";
    const w = await openWallet(player, "500.00");
    const parked: WagerTransaction[] = [];
    for (let i = 0; i < 10; i++) {
      parked.push(
        await parkRefund(player, w.id, `fanout-r-${i}`, `fanout-bet-${i}`),
      );
    }
    for (let i = 0; i < 10; i++) {
      await useCase.execute(
        {
          providerId: "p",
          externalTransactionId: `fanout-bet-${i}`,
          playerId: player,
          walletId: w.id,
          roundId: "r1",
          gameId: "g1",
          kind: WagerTransactionType.BET,
          money: { amount: "20.00", currency: "BRL" },
        } as any,
        `corr-fanout-bet-${i}`,
      );
    }

    // Five workers each try to sweep every row
    await Promise.all(
      Array.from({ length: 5 }, async (_, workerId) => {
        for (const p of parked) {
          await useCase.resolvePending(p.id, `corr-w${workerId}-${p.id}`);
        }
      }),
    );

    // Every parked refund is PROCESSED and has exactly one ledger credit
    for (const p of parked) {
      const fresh = await ctx.em.findOne(WagerTransaction, { id: p.id });
      expect(fresh?.status).toBe(WagerTransactionStatus.PROCESSED);
      const entries = await ctx.em.find(WalletLedgerEntry, {
        transactionId: p.id,
      });
      expect(entries).toHaveLength(1);
    }

    // Final balance: 500 - 10*20 + 10*20 = 500
    const final = await ctx.em.findOne(Wallet, { id: w.id });
    expect(final?.balance).toBe("500.00");
  });

  it("reference arrives between resolvePending transaction open and lock acquisition", async () => {
    const player = "race-between";
    const w = await openWallet(player, "200.00");
    const parked = await parkRefund(player, w.id, "r-between", "bet-between");

    // Simultaneously: send the reference BET (arrives mid-sweep) AND run resolvePending.
    // Either ordering is valid — but exactly one path applies the delta.
    const [betResult, sweepResult] = await Promise.all([
      useCase.execute(
        {
          providerId: "p",
          externalTransactionId: "bet-between",
          playerId: player,
          walletId: w.id,
          roundId: "r1",
          gameId: "g1",
          kind: WagerTransactionType.BET,
          money: { amount: "20.00", currency: "BRL" },
        } as any,
        "corr-bet-between",
      ),
      useCase.resolvePending(parked.id, "corr-sweep-between"),
    ]);

    expect(betResult.txn.status).toBe(WagerTransactionStatus.PROCESSED);
    // Sweep may have resolved it or scheduled a retry — both valid
    expect(["resolved", "still_waiting", null]).toContain(sweepResult);

    // If still_waiting, run one more sweep — it MUST resolve now
    if (sweepResult === "still_waiting") {
      const retry = await useCase.resolvePending(parked.id, "corr-sweep-retry");
      expect(retry).toBe("resolved");
    }

    // Final state: refund PROCESSED, one ledger credit, balance correct
    const fresh = await ctx.em.findOne(WagerTransaction, { id: parked.id });
    expect(fresh?.status).toBe(WagerTransactionStatus.PROCESSED);
    const entries = await ctx.em.find(WalletLedgerEntry, {
      transactionId: parked.id,
    });
    expect(entries).toHaveLength(1);
    const final = await ctx.em.findOne(Wallet, { id: w.id });
    expect(final?.balance).toBe("200.00"); // 200 - 20 + 20
  });
});
