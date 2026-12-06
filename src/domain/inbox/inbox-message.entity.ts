import {
  Entity,
  PrimaryKey,
  Property,
  Unique,
  Check,
} from "@mikro-orm/decorators/legacy";

@Entity({ tableName: "inbox_messages" })
@Unique({ properties: ["consumerName", "messageId"] })
export class InboxMessage {
  @PrimaryKey({ type: "uuid" }) id: string = crypto.randomUUID();
  @Property() consumerName!: string;
  @Property() messageId!: string;
  @Property() receivedAt: Date = new Date();
  @Property({ columnType: "jsonb", nullable: true }) result?: Record<
    string,
    any
  >;
}
