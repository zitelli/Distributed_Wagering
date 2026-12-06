import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll, mock } from "bun:test";

import { createTestContext, TestContext } from "./test-utils";
import { ProcessWagerTransactionUseCase } from "../../src/application/use-cases/process-wager-transaction.use-case";
import { Wallet } from "../../src/domain/wallet/wallet.entity";
import { Money } from "../../src/domain/money/money";
import {
  WalletLedgerEntry,
  LedgerDirection,
} from "../../src/domain/ledger/wallet-ledger-entry.entity";
import {
  WagerTransactionStatus,
  WagerTransactionType,
  FailureCode,
} from "../../src/domain/wager-transaction/enums";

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

describe("ProcessWagerTransactionUseCase (integration)", () => {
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

  it("persists a processed BET and its ledger entry atomically", async () => {
    const wallet = Wallet.open({
      playerId: "p1",
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    });
    ctx.em.persist(wallet);
    await ctx.em.flush();

    const result = await useCase.execute(
      {
        providerId: "p",
        externalTransactionId: "ext-bet-1",
        playerId: "p1",
        walletId: wallet.id,
        roundId: "r1",
        gameId: "g1",
        kind: WagerTransactionType.BET,
        money: { amount: "30.00", currency: "BRL" },
      } as any,
      "corr-integration-1",
    );

    expect(result.txn.status).toBe(WagerTransactionStatus.PROCESSED);
    expect(result.txn.failureCode).toBeUndefined();

    const refreshed = await ctx.em.findOne(Wallet, { id: wallet.id });
    expect(refreshed).not.toBeNull();
    expect(refreshed?.balance).toBe("70.00");

    const entries = await ctx.em.find(WalletLedgerEntry, {
      walletId: wallet.id,
    });
    const debits = entries.filter((e) => e.direction === LedgerDirection.DEBIT);
    expect(debits).toHaveLength(1);
    expect(debits[0].amount).toBe("30.00");
    expect(debits[0].balanceBefore).toBe("100.00");
    expect(debits[0].balanceAfter).toBe("70.00");
  });

  it("rejects a BET that would make the balance negative", async () => {
    const wallet = Wallet.open({
      playerId: "p2",
      initialBalance: Money.from({ amount: "10.00", currency: "BRL" }),
    });
    ctx.em.persist(wallet);
    await ctx.em.flush();

    const result = await useCase.execute(
      {
        providerId: "p",
        externalTransactionId: "ext-bet-2",
        playerId: "p2",
        walletId: wallet.id,
        roundId: "r1",
        gameId: "g1",
        kind: WagerTransactionType.BET,
        money: { amount: "999.00", currency: "BRL" },
      } as any,
      "corr-integration-2",
    );

    expect(result.txn.status).toBe(WagerTransactionStatus.REJECTED);
    expect(result.txn.failureCode).toBe(FailureCode.BALANCE_INSUFFICIENT);

    const refreshed = await ctx.em.findOne(Wallet, { id: wallet.id });
    expect(refreshed?.balance).toBe("10.00");

    const debits = await ctx.em.find(WalletLedgerEntry, {
      walletId: wallet.id,
      direction: LedgerDirection.DEBIT,
    });
    expect(debits).toHaveLength(0);
  });

  it("returns the existing transaction on an idempotent replay", async () => {
    const wallet = Wallet.open({
      playerId: "p3",
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    });
    ctx.em.persist(wallet);
    await ctx.em.flush();

    const dto = {
      providerId: "p",
      externalTransactionId: "ext-replay-1",
      playerId: "p3",
      walletId: wallet.id,
      roundId: "r1",
      gameId: "g1",
      kind: WagerTransactionType.BET,
      money: { amount: "40.00", currency: "BRL" },
    } as any;

    const first = await useCase.execute(dto, "corr-integration-3a");
    expect(first.txn.status).toBe(WagerTransactionStatus.PROCESSED);

    const balanceAfterFirst = (await ctx.em.findOne(Wallet, { id: wallet.id }))
      ?.balance;
    expect(balanceAfterFirst).toBe("60.00");

    const replay = await useCase.execute(dto, "corr-integration-3b");

    expect(replay.txn.id).toBe(first.txn.id);
    expect(replay.txn.status).toBe(WagerTransactionStatus.PROCESSED);

    const balanceAfterReplay = (await ctx.em.findOne(Wallet, { id: wallet.id }))
      ?.balance;
    expect(balanceAfterReplay).toBe("60.00");

    const debits = await ctx.em.find(WalletLedgerEntry, {
      walletId: wallet.id,
      direction: LedgerDirection.DEBIT,
    });
    expect(debits).toHaveLength(1);
  });
});
