import {
  Entity,
  PrimaryKey,
  Property,
  Unique,
  Enum,
  Index,
} from "@mikro-orm/decorators/legacy";
import { randomUUID } from "crypto";
import {
  WagerTransactionType,
  WagerTransactionStatus,
  FailureCode,
} from "./enums";

export interface CreateWagerTransactionProps {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionType;
  amount: string;
  currency: string;
  referenceExternalTransactionId?: string;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  id: string;
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  balanceAfter?: string;
  processedAt?: Date;
  createdAt: Date;
  referenceAttempts?: number;
  nextReferenceAttemptAt?: Date;
}

@Entity({ tableName: "wager_transactions" })
@Unique({ properties: ["providerId", "externalTransactionId"] })
@Unique({ properties: ["idempotencyKey"] })
@Index({ properties: ["walletId", "createdAt"] })
@Index({ properties: ["status", "referenceExternalTransactionId"] })
@Index({ properties: ["status", "nextReferenceAttemptAt"] })
export class WagerTransaction {
  @PrimaryKey({ type: "uuid" }) id!: string;
  @Property() providerId!: string;
  @Property() externalTransactionId!: string;
  @Property() idempotencyKey!: string;
  @Property() payloadHash!: string;
  @Property({ columnType: "uuid" }) walletId!: string;
  @Property() playerId!: string;
  @Property({ length: 3 }) currency!: string;
  @Enum({ items: () => WagerTransactionType, columnType: "varchar(20)" })
  kind!: WagerTransactionType;
  @Enum({ items: () => WagerTransactionStatus, columnType: "varchar(20)" })
  status!: WagerTransactionStatus;
  @Enum({ items: () => FailureCode, columnType: "varchar(30)", nullable: true })
  failureCode?: FailureCode;
  @Property({ columnType: "numeric(20,2)" }) amount!: string;
  @Property({ nullable: true }) referenceExternalTransactionId?: string;
  @Property({ type: "uuid", nullable: true }) referenceTransactionId?: string;
  @Property({ nullable: true }) roundId?: string;
  @Property({ nullable: true }) gameId?: string;
  @Property({ columnType: "numeric(20,2)", nullable: true })
  balanceAfter?: string;
  @Property({ nullable: true }) processedAt?: Date;
  @Property() createdAt!: Date;

  @Property({ type: "integer", default: 0 })
  referenceAttempts!: number;

  @Property({ nullable: true })
  nextReferenceAttemptAt?: Date;

  private constructor(state: WagerTransactionState) {
    Object.assign(this, state);
    this.referenceAttempts = state.referenceAttempts ?? 0;
    this.nextReferenceAttemptAt = state.nextReferenceAttemptAt;
  }

  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerTransactionType.OPENING) {
      throw new Error("INVALID_STATE: OPENING cannot be created via API/SQS");
    }
    return new WagerTransaction({
      ...props,
      id: randomUUID(),
      status: WagerTransactionStatus.PENDING,
      createdAt: new Date(),
    });
  }

  static openForWallet(props: {
    providerId: string;
    externalTransactionId: string;
    idempotencyKey: string;
    payloadHash: string;
    walletId: string;
    playerId: string;
    currency: string;
    amount: string;
  }): WagerTransaction {
    return new WagerTransaction({
      ...props,
      roundId: "",
      gameId: "internal",
      kind: WagerTransactionType.OPENING,
      status: WagerTransactionStatus.PENDING,
      id: randomUUID(),
      createdAt: new Date(),
    });
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(state);
  }

  isTerminal(): boolean {
    return (
      this.status === WagerTransactionStatus.PROCESSED ||
      this.status === WagerTransactionStatus.REJECTED ||
      this.status === WagerTransactionStatus.FAILED
    );
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionType.LOSS;
  }

  requiresReference(): boolean {
    return (
      this.kind === WagerTransactionType.REFUND ||
      this.kind === WagerTransactionType.ROLLBACK
    );
  }

  matchesPayload(hash: string): boolean {
    return this.payloadHash === hash;
  }

  markProcessed(
    referenceTransactionId: string | undefined,
    balanceAfter: string,
    at: Date = new Date(),
  ): void {
    if (this.isTerminal()) throw new Error("INVALID_STATE: terminal");
    this.status = WagerTransactionStatus.PROCESSED;
    this.referenceTransactionId = referenceTransactionId;
    this.balanceAfter = balanceAfter;
    this.processedAt = at;
  }

  reject(code: FailureCode): void {
    if (this.isTerminal()) throw new Error("INVALID_STATE: terminal");
    this.status = WagerTransactionStatus.REJECTED;
    this.failureCode = code;
    this.processedAt = new Date();
  }

  fail(code: FailureCode): void {
    if (this.isTerminal()) throw new Error("INVALID_STATE: terminal");
    this.status = WagerTransactionStatus.FAILED;
    this.failureCode = code;
    this.processedAt = new Date();
  }

  /**
   * Enter PENDING_REFERENCE and schedule the first sweep attempt.
   * The first attempt is short (2s) — most references arrive within
   * a few seconds of the reversal.
   */
  markPendingReference(now: Date = new Date()): void {
    if (this.isTerminal() || this.status !== WagerTransactionStatus.PENDING) {
      throw new Error("INVALID_STATE: cannot park outside PENDING");
    }
    this.status = WagerTransactionStatus.PENDING_REFERENCE;
    this.referenceAttempts = 1;
    this.nextReferenceAttemptAt = new Date(now.getTime() + 2000);
  }

  /**
   * Schedule the next sweep attempt with exponential backoff.
   * Backoff: 2s, 4s, 8s, 16s, 32s, 64s, 128s, 256s, 300s, 300s, …
   * Capped at 5 min so a slow reference is still found quickly.
   */
  scheduleReferenceRetry(now: Date = new Date()): void {
    if (this.status !== WagerTransactionStatus.PENDING_REFERENCE) {
      throw new Error(
        "INVALID_STATE: scheduleReferenceRetry outside PENDING_REFERENCE",
      );
    }
    this.referenceAttempts++;
    const backoffMs = Math.min(1000 * 2 ** this.referenceAttempts, 300_000);
    this.nextReferenceAttemptAt = new Date(now.getTime() + backoffMs);
  }

  /**
   * True when the transaction has waited longer than the configured TTL.
   * Measured from createdAt — the moment the reversal first arrived —
   * not from the most recent retry.
   */
  isReferenceExpired(now: Date, ttlMs: number): boolean {
    return now.getTime() - this.createdAt.getTime() >= ttlMs;
  }
}
