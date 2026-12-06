import { describe, it, expect } from "bun:test";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";

describe("concurrency: different wallets in parallel", () => {
  it("processes 20 wallets × 10 bets concurrently without cross-wallet contention", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const wallets = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        fetch(`${BASE}/wallets`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            playerId: `pw-${suffix}-${i}`,
            initialBalance: { amount: "1000.00", currency: "BRL" },
          }),
        }).then((r) => r.json()),
      ),
    );

    const ops = wallets.flatMap((w: any, wIdx: number) =>
      Array.from({ length: 10 }, (_, oIdx) => ({ w, wIdx, oIdx })),
    );

    const results = await Promise.all(
      ops.map(({ w, wIdx, oIdx }) =>
        fetch(`${BASE}/wagering/transactions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            providerId: "p",
            externalTransactionId: `pw-${suffix}-${wIdx}-${oIdx}`,
            playerId: w.playerId,
            walletId: w.id,
            roundId: "r1",
            gameId: "g1",
            kind: "BET",
            money: { amount: "10.00", currency: "BRL" },
          }),
        }).then((r) => r.json()),
      ),
    );

    const processed = results.filter((r: any) => r.status === "PROCESSED");
    expect(processed.length).toBe(200);

    const finals = await Promise.all(
      wallets.map((w: any) =>
        fetch(`${BASE}/wallets/${w.id}`).then((r) => r.json()),
      ),
    );
    for (const f of finals) {
      expect(f.balance.amount).toBe("900.00");
    }
  });
});
