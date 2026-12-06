import { describe, it, expect } from "bun:test";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";

interface CallResult {
  status: number;
  body: any;
}

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<CallResult> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function get(path: string): Promise<any> {
  return fetch(`${BASE}${path}`).then((r) => r.json());
}

describe("concurrency: two simultaneous bets", () => {
  it("allows only one 80.00 bet from a 100.00 wallet", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const playerId = `conc-${suffix}`;

    // Arrange: wallet with exactly 100.00 BRL
    const walletRes = await post("/wallets", {
      playerId,
      initialBalance: { amount: "100.00", currency: "BRL" },
    });
    expect(walletRes.status).toBe(201);
    const walletId = walletRes.body.id as string;
    expect(walletId).toBeTruthy();

    // Two bets of 80.00 in parallel, distinct external ids so they are
    // not idempotent replays of each other — they genuinely compete.
    const dtoA = {
      providerId: "p",
      externalTransactionId: `conc-a-${suffix}`,
      playerId,
      walletId,
      roundId: "r1",
      gameId: "g1",
      kind: "BET",
      money: { amount: "80.00", currency: "BRL" },
    };
    const dtoB = { ...dtoA, externalTransactionId: `conc-b-${suffix}` };

    const [a, b] = await Promise.all([
      post("/wagering/transactions", dtoA, {
        "Idempotency-Key": `p:${dtoA.externalTransactionId}`,
      }),
      post("/wagering/transactions", dtoB, {
        "Idempotency-Key": `p:${dtoB.externalTransactionId}`,
      }),
    ]);

    // Both calls must have reached the use case — a 400 means the DTO shape is wrong,
    // a 500 means something below the use case broke.
    expect(a.status).toBeLessThan(500);
    expect(b.status).toBeLessThan(500);
    expect(a.body?.status).toBeDefined();
    expect(b.body?.status).toBeDefined();

    // Exactly one PROCESSED, one REJECTED
    const statuses = [a.body.status, b.body.status].sort();
    expect(statuses).toEqual(["PROCESSED", "REJECTED"]);

    // The rejected one must be BALANCE_INSUFFICIENT, not some other failure code
    const rejected = a.body.status === "REJECTED" ? a : b;
    expect(rejected.body.failureCode).toBe("BALANCE_INSUFFICIENT");
    expect(rejected.status).toBe(422); // spec §9: business rejection maps to 422

    // Final balance is exactly 20.00
    const after = await get(`/wallets/${walletId}`);
    expect(after.balance.amount).toBe("20.00");
    expect(after.balance.currency).toBe("BRL");

    // Exactly one DEBIT ledger entry
    const ledger = await get(`/wallets/${walletId}/ledger`);
    const debits = ledger.items.filter((i: any) => i.direction === "DEBIT");
    expect(debits).toHaveLength(1);
    expect(debits[0].amount).toBe("80.00");
    expect(debits[0].balanceBefore).toBe("100.00");
    expect(debits[0].balanceAfter).toBe("20.00");

    // The wallet version must have incremented exactly once (one balance change)
    expect(after.version).toBe(2); // 1 after creation + 1 after the BET
  });
});
