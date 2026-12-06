import { Injectable } from "@nestjs/common";
import { EntityManager } from "@mikro-orm/postgresql";
import { createHash } from "crypto";
import { PinoLogger, InjectPinoLogger } from "nestjs-pino";

import { Wallet } from "../../domain/wallet/wallet.entity";
import { WagerTransaction } from "../../domain/wager-transaction/wager-transaction.entity";
import {
  WalletLedgerEntry,
  LedgerDirection,
} from "../../domain/ledger/wallet-ledger-entry.entity";
import { WagerTransactionStatus } from "../../domain/wager-transaction/enums";
import { Money } from "../../domain/money/money";

@Injectable()
export class CreateWalletUseCase {
  constructor(
    private readonly em: EntityManager,
    @InjectPinoLogger(CreateWalletUseCase.name)
    private readonly log: PinoLogger,
  ) {}

  async execute(input: { playerId: string; initialBalance: Money }) {
    return this.em.transactional(async (tx) => {
      const wallet = Wallet.open({
        playerId: input.playerId,
        initialBalance: input.initialBalance,
      });
      tx.persist(wallet);

      // §9 — initial balance > 0 creates an internal OPENING transaction + CREDIT ledger entry
      if (!input.initialBalance.isZero()) {
        const opening = WagerTransaction.openForWallet({
          providerId: "internal",
          externalTransactionId: `OPENING-${wallet.id}`,
          idempotencyKey: `internal:OPENING-${wallet.id}`,
          payloadHash: createHash("sha256")
            .update(`OPENING-${wallet.id}`)
            .digest("hex"),
          walletId: wallet.id,
          playerId: wallet.playerId,
          currency: wallet.currency,
          amount: input.initialBalance.toStorageString(),
        });
        opening.markProcessed(
          undefined,
          input.initialBalance.toStorageString(),
        );
        tx.persist(opening);

        tx.persist(
          WalletLedgerEntry.create({
            walletId: wallet.id,
            transactionId: opening.id, // real UUID, not 'OPENING' string
            direction: LedgerDirection.CREDIT,
            amount: input.initialBalance.toStorageString(),
            currency: wallet.currency,
            balanceBefore: "0.00",
            balanceAfter: input.initialBalance.toStorageString(),
          }),
        );
      }

      await tx.flush();
      this.log.info({
        event: "wallet.created",
        walletId: wallet.id,
        playerId: wallet.playerId,
      });
      return wallet;
    });
  }
}
