import { Injectable } from "@nestjs/common";
import { EntityManager } from "@mikro-orm/postgresql";
import { WagerTransaction } from "../../domain/wager-transaction/wager-transaction.entity";
import { toTransactionView } from "../views/transaction-view";

@Injectable()
export class GetTransactionByExternalIdUseCase {
  constructor(private readonly em: EntityManager) {}

  async execute(providerId: string, externalTransactionId: string) {
    const txn = await this.em.findOne(WagerTransaction, {
      providerId,
      externalTransactionId,
    });
    if (!txn) throw new Error("TRANSACTION_NOT_FOUND");
    return toTransactionView(txn);
  }
}
