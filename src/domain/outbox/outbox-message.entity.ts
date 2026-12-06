import {
  Entity,
  PrimaryKey,
  Property,
  Index,
  Enum,
} from "@mikro-orm/decorators/legacy";

export enum OutboxStatus {
  PENDING = "PENDING",
  SENT = "SENT",
  FAILED = "FAILED",
}

@Entity({ tableName: "outbox_messages" })
@Index({ properties: ["status", "createdAt"] })
export class OutboxMessage {
  @PrimaryKey({ type: "uuid" }) id: string = crypto.randomUUID();

  @Enum({ items: () => OutboxStatus, columnType: "varchar(20)" })
  @Property()
  status: OutboxStatus = OutboxStatus.PENDING;
  @Property() eventType!: string;
  @Property() aggregateId!: string;
  @Property({ columnType: "jsonb" }) payload!: unknown;

  @Property() createdAt: Date = new Date();
  @Property({ nullable: true }) publishedAt?: Date;
  @Property({ default: 0 }) attempts: number = 0;
}
