import { Migration } from '@mikro-orm/migrations';

export class Migration20261205172136 extends Migration {

  override name = 'Migration20261205172136';

  override up(): void | Promise<void> {
    this.addSql(`create table "inbox_messages" ("id" uuid not null, "consumer_name" varchar(255) not null, "message_id" varchar(255) not null, "received_at" timestamptz not null, "result" jsonb null, primary key ("id"));`);
    this.addSql(`alter table "inbox_messages" add constraint "inbox_messages_consumer_name_message_id_unique" unique ("consumer_name", "message_id");`);

    this.addSql(`create table "outbox_messages" ("id" uuid not null, "status" varchar(20) not null default 'PENDING', "event_type" varchar(255) not null, "aggregate_id" varchar(255) not null, "payload" jsonb not null, "created_at" timestamptz not null, "published_at" timestamptz null, "attempts" int not null default 0, primary key ("id"));`);
    this.addSql(`create index "outbox_messages_status_created_at_index" on "outbox_messages" ("status", "created_at");`);
    this.addSql(`alter table "outbox_messages" add constraint "outbox_messages_status_check" check ("status" in ('PENDING', 'SENT', 'FAILED'));`);

    this.addSql(`create table "wager_transactions" ("id" uuid not null, "provider_id" varchar(255) not null, "external_transaction_id" varchar(255) not null, "idempotency_key" varchar(255) not null, "payload_hash" varchar(255) not null, "wallet_id" uuid not null, "player_id" varchar(255) not null, "currency" varchar(3) not null, "kind" varchar(20) not null, "status" varchar(20) not null, "failure_code" varchar(30) null, "amount" numeric(20,2) not null, "reference_external_transaction_id" varchar(255) null, "reference_transaction_id" uuid null, "round_id" varchar(255) null, "game_id" varchar(255) null, "balance_after" numeric(20,2) null, "processed_at" timestamptz null, "created_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "wager_transactions_status_reference_external_trans_a8737_index" on "wager_transactions" ("status", "reference_external_transaction_id");`);
    this.addSql(`create index "wager_transactions_wallet_id_created_at_index" on "wager_transactions" ("wallet_id", "created_at");`);
    this.addSql(`alter table "wager_transactions" add constraint "wager_transactions_idempotency_key_unique" unique ("idempotency_key");`);
    this.addSql(`alter table "wager_transactions" add constraint "wager_transactions_provider_id_external_transaction_id_unique" unique ("provider_id", "external_transaction_id");`);
    this.addSql(`alter table "wager_transactions" add constraint "wager_transactions_kind_check" check ("kind" in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'));`);
    this.addSql(`alter table "wager_transactions" add constraint "wager_transactions_status_check" check ("status" in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED'));`);
    this.addSql(`alter table "wager_transactions" add constraint "wager_transactions_failure_code_check" check ("failure_code" in ('BALANCE_INSUFFICIENT', 'CURRENCY_MISMATCH', 'WALLET_NOT_FOUND', 'REFERENCE_NOT_FOUND', 'ALREADY_REVERSED', 'INVALID_STATE', 'IDEMPOTENCY_KEY_REUSED', 'REVERSAL_WOULD_BE_NEGATIVE'));`);

    this.addSql(`create table "wallets" ("id" uuid not null, "player_id" varchar(64) not null, "currency" varchar(3) not null, "balance" numeric(20,2) not null, "version" int not null default 1, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "wallets" add constraint "wallets_player_id_currency_unique" unique ("player_id", "currency");`);
    this.addSql(`alter table "wallets" add constraint "wallets_version_positive" check (version >= 1);`);
    this.addSql(`alter table "wallets" add constraint "wallets_balance_non_negative" check (balance >= 0);`);

    this.addSql(`create table "wallet_ledger_entries" ("id" uuid not null, "wallet_id" uuid not null, "transaction_id" uuid not null, "direction" text not null, "amount" numeric(20,2) not null, "currency" varchar(3) not null, "balance_before" numeric(20,2) not null, "balance_after" numeric(20,2) not null, "created_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "wallet_ledger_entries_wallet_id_created_at_index" on "wallet_ledger_entries" ("wallet_id", "created_at");`);
    this.addSql(`alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_check" check ((direction = 'DEBIT'  AND balance_after = balance_before - amount)
            OR (direction = 'CREDIT' AND balance_after = balance_before + amount));`);
    this.addSql(`alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_direction_check" check ("direction" in ('DEBIT', 'CREDIT'));`);
  }

}
