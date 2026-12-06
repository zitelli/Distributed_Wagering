import { Migration } from '@mikro-orm/migrations';

export class Migration20261206120215_pending_reference_sweeper extends Migration {

  override name = 'Migration20261206120215_pending_reference_sweeper';

  override up(): void | Promise<void> {
    this.addSql(`alter table "wager_transactions" drop constraint "wager_transactions_failure_code_check";`);
    this.addSql(`alter table "wager_transactions" add "reference_attempts" int not null default 0, add "next_reference_attempt_at" timestamptz null;`);
    this.addSql(`create index "wager_transactions_status_next_reference_attempt_at_index" on "wager_transactions" ("status", "next_reference_attempt_at");`);
    this.addSql(`alter table "wager_transactions" add constraint "wager_transactions_failure_code_check" check ("failure_code" in ('BALANCE_INSUFFICIENT', 'CURRENCY_MISMATCH', 'WALLET_NOT_FOUND', 'REFERENCE_NOT_FOUND', 'ALREADY_REVERSED', 'INVALID_STATE', 'IDEMPOTENCY_KEY_REUSED', 'REVERSAL_WOULD_BE_NEGATIVE', 'REFERENCE_EXPIRED'));`);

    this.addSql(`alter table "wallet_ledger_entries" alter column "direction" type varchar(10) using ("direction"::varchar(10));`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index "wager_transactions_status_next_reference_attempt_at_index";`);
    this.addSql(`alter table "wager_transactions" drop constraint "wager_transactions_failure_code_check";`);
    this.addSql(`alter table "wager_transactions" drop column "reference_attempts", drop column "next_reference_attempt_at";`);
    this.addSql(`alter table "wager_transactions" add constraint "wager_transactions_failure_code_check" check ("failure_code" in ('BALANCE_INSUFFICIENT', 'CURRENCY_MISMATCH', 'WALLET_NOT_FOUND', 'REFERENCE_NOT_FOUND', 'ALREADY_REVERSED', 'INVALID_STATE', 'IDEMPOTENCY_KEY_REUSED', 'REVERSAL_WOULD_BE_NEGATIVE'));`);

    this.addSql(`alter table "wallet_ledger_entries" alter column "direction" type text using ("direction"::text);`);
  }

}
