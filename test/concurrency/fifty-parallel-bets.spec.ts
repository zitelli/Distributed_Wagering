import { describe, it, expect } from "bun:test";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";

describe("concurrency: 50 parallel identical bets", () => {
  it("produces exactly one debit for a single externalTransactionId", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const playerId = `fifty-${suffix}`;

    const walletRes = await fetch(`${BASE}/wallets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        playerId,
        initialBalance: { amount: "1000.00", currency: "BRL" },
      }),
    });
    const wallet = await walletRes.json();

    const body = {
      providerId: "p",
      externalTransactionId: `fifty-${suffix}`,
      playerId,
      walletId: wallet.id,
      roundId: "r1",
      gameId: "g1",
      kind: "BET",
      money: { amount: "50.00", currency: "BRL" },
    };

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        fetch(`${BASE}/wagering/transactions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": `p:fifty-${suffix}`,
          },
          body: JSON.stringify(body),
        }).then((r) => r.json()),
      ),
    );

    const txnIds = new Set(results.map((r: any) => r.transactionId));
    expect(txnIds.size).toBe(1);

    const after = await fetch(`${BASE}/wallets/${wallet.id}`).then((r) =>
      r.json(),
    );
    expect(after.balance.amount).toBe("950.00");

    const ledger = await fetch(`${BASE}/wallets/${wallet.id}/ledger`).then(
      (r) => r.json(),
    );
    const debits = ledger.items.filter((i: any) => i.direction === "DEBIT");
    expect(debits).toHaveLength(1);
  });
});
