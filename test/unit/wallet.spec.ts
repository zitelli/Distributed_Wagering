import { describe, it, expect } from "bun:test";
import { Wallet } from "../../src/domain/wallet/wallet.entity";
import { Money } from "../../src/domain/money/money";

describe("Wallet", () => {
  it("rejects a debit that would make the balance negative", () => {
    const wallet = Wallet.open({
      playerId: "p1",
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    });
    expect(() =>
      wallet.debit(Money.from({ amount: "150.00", currency: "BRL" })),
    ).toThrow("BALANCE_INSUFFICIENT");
  });

  it("updates the balance after a valid debit", () => {
    const wallet = Wallet.open({
      playerId: "p1",
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    });
    wallet.debit(Money.from({ amount: "80.00", currency: "BRL" }));
    expect(wallet.balance).toBe("20.00");
  });
});
