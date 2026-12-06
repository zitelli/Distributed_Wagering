export const EventTypes = {
  WagerTransactionProcessed: "WagerTransactionProcessed",
  WagerTransactionRejected: "WagerTransactionRejected",
  WalletBalanceChanged: "WalletBalanceChanged",
  WagerTransactionPendingReference: "WagerTransactionPendingReference",
} as const;

export type EventType = (typeof EventTypes)[keyof typeof EventTypes];
