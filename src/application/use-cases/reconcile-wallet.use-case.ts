import { Injectable } from "@nestjs/common";
import { EntityManager } from "@mikro-orm/postgresql";
import { Wallet } from "../../domain/wallet/wallet.entity";
import {
  WalletLedgerEntry,
  LedgerDirection,
} from "../../domain/ledger/wallet-ledger-entry.entity";
import { Money } from "../../domain/money/money";

@Injectable()
export class ReconcileWalletUseCase {
  constructor(private readonly em: EntityManager) {}

  async execute(walletId: string) {
    const wallet = await this.em.findOne(Wallet, { id: walletId });
    if (!wallet) throw new Error("WALLET_NOT_FOUND");

    const entries = await this.em.find(WalletLedgerEntry, { walletId });
    let calculated = Money.zero(wallet.currency);
    for (const e of entries) {
      const m = Money.from({ amount: e.amount, currency: e.currency });
      calculated =
        e.direction === LedgerDirection.CREDIT
          ? calculated.add(m)
          : calculated.subtract(m);
    }

    const stored = wallet.balanceValue;
    const difference = stored.subtract(calculated);
    const consistent = difference.isZero();

    return {
      walletId: wallet.id,
      storedBalance: stored.toJSON(),
      calculatedBalance: calculated.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries: entries.length,
    };
  }
}
