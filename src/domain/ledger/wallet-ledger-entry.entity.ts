import {
  Entity,
  PrimaryKey,
  Property,
  Enum,
  Check,
  Index,
} from "@mikro-orm/decorators/legacy";
import { randomUUID } from "crypto";

export enum LedgerDirection {
  DEBIT = "DEBIT",
  CREDIT = "CREDIT",
}

export interface CreateLedgerEntryProps {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  amount: string;
  currency: string;
  balanceBefore: string;
  balanceAfter: string;
}

export interface LedgerEntryState extends CreateLedgerEntryProps {
  id: string;
  createdAt: Date;
}

@Entity({ tableName: "wallet_ledger_entries" })
@Index({ properties: ["walletId", "createdAt"] })
@Check({
  expression: `(direction = 'DEBIT'  AND balance_after = balance_before - amount)
            OR (direction = 'CREDIT' AND balance_after = balance_before + amount)`,
})
export class WalletLedgerEntry {
  @PrimaryKey({ type: "uuid" }) id!: string;
  @Property({ columnType: "uuid" }) walletId!: string;
  @Property({ columnType: "uuid" }) transactionId!: string;
  @Enum({ items: () => LedgerDirection, columnType: "varchar(10)" })
  direction!: LedgerDirection;
  @Property({ columnType: "numeric(20,2)" }) amount!: string;
  @Property({ length: 3 }) currency!: string;
  @Property({ columnType: "numeric(20,2)" }) balanceBefore!: string;
  @Property({ columnType: "numeric(20,2)" }) balanceAfter!: string;
  @Property() createdAt!: Date;

  private constructor(state: LedgerEntryState) {
    Object.assign(this, state);
  }

  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    const b = Number(props.balanceBefore),
      a = Number(props.balanceAfter),
      m = Number(props.amount);
    const expected = props.direction === LedgerDirection.DEBIT ? b - m : b + m;
    if (Math.abs(expected - a) > 1e-9) {
      throw new Error("LEDGER_ARITHMETIC_INVARIANT_VIOLATED");
    }
    return new WalletLedgerEntry({
      ...props,
      id: randomUUID(),
      createdAt: new Date(),
    });
  }

  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(state);
  }

  isBalanced(): boolean {
    const b = Number(this.balanceBefore),
      a = Number(this.balanceAfter),
      m = Number(this.amount);
    return this.direction === LedgerDirection.DEBIT
      ? Math.abs(b - m - a) < 1e-9
      : Math.abs(b + m - a) < 1e-9;
  }
}
