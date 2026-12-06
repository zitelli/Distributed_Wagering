import { WagerTransaction } from "../../domain/wager-transaction/wager-transaction.entity";

export interface TransactionView {
  id: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  currency: string;
  kind: string;
  status: string;
  amount: string;
  referenceExternalTransactionId: string | null;
  roundId: string | null;
  failureCode: string | null;
  processedAt: string | null;
  createdAt: string;
}

export function toTransactionView(txn: WagerTransaction): TransactionView {
  return {
    id: txn.id,
    providerId: txn.providerId,
    externalTransactionId: txn.externalTransactionId,
    walletId: txn.walletId,
    playerId: txn.playerId,
    currency: txn.currency,
    kind: txn.kind,
    status: txn.status,
    amount: txn.amount,
    referenceExternalTransactionId: txn.referenceExternalTransactionId ?? null,
    roundId: txn.roundId ?? null,
    failureCode: txn.failureCode ?? null,
    processedAt: txn.processedAt ? txn.processedAt.toISOString() : null,
    createdAt: txn.createdAt.toISOString(),
  };
}
