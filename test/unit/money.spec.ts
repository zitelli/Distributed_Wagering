import { describe, it, expect } from "bun:test";
import { Money } from "../../src/domain/money/money";

describe("Money", () => {
  it("rejects more than two decimal places", () => {
    expect(() => Money.from({ amount: "1.001", currency: "BRL" })).toThrow();
  });

  it("rejects currency mismatch on add", () => {
    expect(() =>
      Money.from({ amount: "1", currency: "BRL" }).add(
        Money.from({ amount: "1", currency: "USD" }),
      ),
    ).toThrow();
  });

  it("keeps precision through arithmetic", () => {
    const result = Money.from({ amount: "0.1", currency: "BRL" }).add(
      Money.from({ amount: "0.2", currency: "BRL" }),
    );
    expect(result.toStorageString()).toBe("0.30");
  });
});
