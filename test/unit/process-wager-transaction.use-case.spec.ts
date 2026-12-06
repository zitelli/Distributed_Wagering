import "reflect-metadata";
import { describe, it, expect, mock } from "bun:test";
import { EntityManager } from "@mikro-orm/postgresql";

import {
  ProcessWagerTransactionUseCase,
  computePayloadHash,
} from "../../src/application/use-cases/process-wager-transaction.use-case";
import { WagerTransaction } from "../../src/domain/wager-transaction/wager-transaction.entity";
import {
  WagerTransactionStatus,
  WagerTransactionType,
} from "../../src/domain/wager-transaction/enums";
import { WagerTransactionDto } from "../../src/application/dto/wager-transaction.dto";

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

function fullDto(
  overrides: Partial<WagerTransactionDto> = {},
): WagerTransactionDto {
  return {
    providerId: "p",
    externalTransactionId: "ext-1",
    playerId: "player-1",
    walletId: "00000000-0000-0000-0000-000000000001",
    roundId: "r1",
    gameId: "g1",
    kind: WagerTransactionType.BET,
    money: { amount: "30.00", currency: "BRL" },
    ...overrides,
  } as WagerTransactionDto;
}

/**
 * Build a fake `WagerTransaction` that reports as a replay for the
 * given DTO. `matchesPayload` closes over the expected hash instead of
 * reading it from `this` — that avoids the "this is {} inside an object
 * literal method" typing problem entirely.
 */
function fakeWinnerFor(
  dto: WagerTransactionDto,
  balanceAfter = "70.00",
): WagerTransaction {
  const expectedHash = computePayloadHash(dto);
  return {
    id: "txn-1",
    status: WagerTransactionStatus.PROCESSED,
    balanceAfter,
    payloadHash: expectedHash,
    matchesPayload(hash: string) {
      return hash === expectedHash;
    },
  } as unknown as WagerTransaction;
}

describe("ProcessWagerTransactionUseCase (unit)", () => {
  it("returns the existing transaction on idempotent replay", async () => {
    const dto = fullDto({ externalTransactionId: "ext-1" });
    const existing = fakeWinnerFor(dto, "70.00");

    const em = {
      fork: () => em,
      findOne: mock(async () => existing),
      transactional: mock(async () => {
        throw new Error("transactional should not run on a replay");
      }),
      persist: mock(() => {}),
      flush: mock(async () => {}),
      refresh: mock(async () => {}),
      clear: mock(() => {}),
    };

    const log = makeLogger();
    const processedCounter = makeCounter();
    const rejectedCounter = makeCounter();

    const useCase = new ProcessWagerTransactionUseCase(
      em as unknown as EntityManager,
      log as any,
      processedCounter as any,
      rejectedCounter as any,
    );

    const result = await useCase.execute(dto, "corr-1");

    // execute() returns ProcessResult now
    expect(result.txn).toBe(existing);
    expect(result.replayed).toBe(true);
    expect(result.balanceAfter).toBe("70.00");

    // Fast path — no transactional work happened
    expect(em.transactional).not.toHaveBeenCalled();

    // Counters untouched — the winner already counted
    expect(processedCounter.inc).not.toHaveBeenCalled();
    expect(rejectedCounter.inc).not.toHaveBeenCalled();

    // One replay log line, at info level
    expect(log.info).toHaveBeenCalledTimes(1);
    const logged = (log.info as any).mock.calls[0][0];
    expect(logged.event).toBe("wager.idempotent_replay");
    expect(logged.transactionId).toBe("txn-1");
  });

  it("throws IDEMPOTENCY_KEY_REUSED when the payload hash differs", async () => {
    // A winner recorded with a payload hash that will never match the DTO
    const existing = {
      id: "txn-1",
      status: WagerTransactionStatus.PROCESSED,
      balanceAfter: "70.00",
      payloadHash: "a".repeat(64),
      matchesPayload(hash: string) {
        return hash === "a".repeat(64);
      },
    } as unknown as WagerTransaction;

    const em = {
      fork: () => em,
      findOne: mock(async () => existing),
    };

    const useCase = new ProcessWagerTransactionUseCase(
      em as unknown as EntityManager,
      makeLogger() as any,
      makeCounter() as any,
      makeCounter() as any,
    );

    await expect(
      useCase.execute(fullDto({ externalTransactionId: "ext-1" }), "corr-1"),
    ).rejects.toThrow("IDEMPOTENCY_KEY_REUSED");
  });
});
