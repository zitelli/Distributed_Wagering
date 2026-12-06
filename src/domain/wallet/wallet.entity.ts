import {
  Entity,
  PrimaryKey,
  Property,
  Unique,
  Check,
} from "@mikro-orm/decorators/legacy";
import { randomUUID } from "crypto";
import { Money, MoneyProps } from "../money/money";

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

@Entity({ tableName: "wallets" })
@Unique({ properties: ["playerId", "currency"] })
@Check({ name: "wallets_balance_non_negative", expression: "balance >= 0" })
@Check({ name: "wallets_version_positive", expression: "version >= 1" })
export class Wallet {
  @PrimaryKey({ type: "uuid" })
  id: string;

  @Property({ length: 64 })
  playerId: string;

  @Property({ length: 3 })
  currency: string;

  @Property({ type: "decimal", columnType: "numeric(20,2)" })
  balance: string;

  /** Increments ONLY when balance changes — spec §6.2. */
  @Property({ type: "integer", default: 1 })
  version: number;

  @Property()
  createdAt: Date;

  @Property({ onUpdate: () => new Date() })
  updatedAt: Date;

  private constructor(state: WalletState) {
    this.id = state.id;
    this.playerId = state.playerId;
    this.currency = state.currency;
    this.balance = state.balance;
    this.version = state.version;
    this.createdAt = state.createdAt;
    this.updatedAt = state.updatedAt;
  }

  static open(props: { playerId: string; initialBalance: Money }): Wallet {
    if (props.initialBalance.isNegative()) {
      throw new Error("INVALID_INITIAL_BALANCE");
    }
    const now = new Date();
    return new Wallet({
      id: randomUUID(),
      playerId: props.playerId,
      currency: props.initialBalance.currency,
      balance: props.initialBalance.toStorageString(),
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(state);
  }

  get balanceValue(): Money {
    return Money.from({ amount: this.balance, currency: this.currency });
  }

  debit(money: Money): { before: Money; after: Money } {
    const before = this.balanceValue;
    const after = before.subtract(money);
    if (after.isNegative()) throw new Error("BALANCE_INSUFFICIENT");
    this.balance = after.toStorageString();
    this.version++;
    this.updatedAt = new Date();
    return { before, after };
  }

  credit(money: Money): { before: Money; after: Money } {
    const before = this.balanceValue;
    const after = before.add(money);
    this.balance = after.toStorageString();
    this.version++;
    this.updatedAt = new Date();
    return { before, after };
  }

  /** For ROLLBACK: apply the inverse without the negative-balance guard
   *  from `debit()`, so the caller can throw REVERSAL_WOULD_BE_NEGATIVE. */
  revert(money: Money): { before: Money; after: Money } {
    const before = this.balanceValue;
    const after = before.add(money); // money is already signed as the inverse
    if (after.isNegative()) throw new Error("REVERSAL_WOULD_BE_NEGATIVE");
    this.balance = after.toStorageString();
    this.version++;
    this.updatedAt = new Date();
    return { before, after };
  }

  isAtVersion(expected: number): boolean {
    return this.version === expected;
  }
}
