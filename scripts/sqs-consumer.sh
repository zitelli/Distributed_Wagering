#!/usr/bin/env bash
set -euo pipefail

BASE=http://localhost:3000
DB="docker exec -i distributed_wagering-postgres-1 psql -U wager -d wager_db -tA"
EP=http://localhost:4566
QUEUE=$EP/000000000000/wager-transactions.fifo

export AWS_ACCESS_KEY_ID=test
export AWS_SECRET_ACCESS_KEY=test
export AWS_DEFAULT_REGION=us-east-1

RED=$'\033[31m'; GREEN=$'\033[32m'; RESET=$'\033[0m'
fail() { echo "${RED}❌ $*${RESET}" >&2; exit 1; }
ok()   { echo "${GREEN}✅ $*${RESET}"; }

RUN=$(date +%s)-$RANDOM
PLAYER="sqs-$RUN"
EXT="sqs-ext-$RUN"
IDEMPOTENCY_KEY="p:$EXT"

# ── Pre-flight ─────────────────────────────────────────────────
curl -sf "$BASE/health/ready" | jq -e '.checks | index("sqs")' >/dev/null \
  || fail "SQS not ready on /health/ready"
aws --endpoint-url=$EP sqs get-queue-url --queue-name wager-transactions.fifo >/dev/null \
  || fail "queue wager-transactions.fifo missing — run ./scripts/init-queues.sh"

# ── Create wallet (new DTO shape) ─────────────────────────────
echo "═══ Create wallet (50.00 BRL) ═══"
W_BODY=$(curl -sS -X POST $BASE/wallets \
  -H 'Content-Type: application/json' \
  -d "{\"playerId\":\"$PLAYER\",\"initialBalance\":{\"amount\":\"50.00\",\"currency\":\"BRL\"}}")
W=$(echo "$W_BODY" | jq -r .id)
[[ -n "$W" && "$W" != "null" ]] || fail "wallet creation failed: $W_BODY"
echo "wallet=$W  balance=$(echo "$W_BODY" | jq -r .balance.amount)"
ok "wallet at 50.00 BRL"

# ── Helper: wait until a DB predicate holds ───────────────────
wait_db() {
  local query=$1 expected=$2 timeout=${3:-15} i=0
  while (( i < timeout )); do
    local actual=$($DB -c "$query" | tr -d ' \n\t')
    [[ "$actual" == "$expected" ]] && return 0
    sleep 1; ((i++))
  done
  return 1
}

# ── Phase 1: first delivery ───────────────────────────────────
echo
echo "═══ Phase 1 — first SQS delivery ═══"
MESSAGE_BODY=$(jq -cn \
  --arg msgId "spec-msg-1-$RUN" \
  --arg p "$PLAYER" \
  --arg w "$W" \
  --arg ext "$EXT" \
  --arg idem "$IDEMPOTENCY_KEY" \
  '{
    messageId: $msgId,
    type: "WagerTransactionRequested",
    occurredAt: (now | todate),
    data: {
      providerId: "p",
      externalTransactionId: $ext,
      idempotencyKey: $idem,
      playerId: $p,
      walletId: $w,
      roundId: "r1",
      gameId: "g1",
      kind: "BET",
      money: { amount: "10.00", currency: "BRL" }
    }
  }')

MSG_ID=$(aws --endpoint-url=$EP sqs send-message \
  --queue-url "$QUEUE" \
  --message-group-id "wallet-$W" \
  --message-deduplication-id "dedup-1-$RUN" \
  --message-body "$MESSAGE_BODY" \
  --query MessageId --output text)
echo "sent sqs messageId=$MSG_ID"

wait_db "select count(*) from inbox_messages where message_id = '$MSG_ID'" "1" 15 \
  || fail "consumer did not record inbox row within 15s (is SqsConsumer running?)"
ok "inbox row recorded"

wait_db "select balance from wallets where id = '$W'" "40.00" 15 \
  || fail "balance did not reach 40.00 (current: $(curl -s $BASE/wallets/$W | jq -r .balance.amount))"
ok "balance dropped to 40.00"

DEBITS=$(curl -s "$BASE/wallets/$W/ledger" \
  | jq '[.items[] | select(.direction=="DEBIT")] | length')
[[ "$DEBITS" -eq 1 ]] || fail "expected 1 DEBIT after first delivery, got $DEBITS"
ok "exactly 1 DEBIT ledger row"

# ── Phase 2: redelivery with a new SQS MessageId but same business payload ─
echo
echo "═══ Phase 2 — redelivery (new SQS MessageId, same business data) ═══"
MSG_ID_2=$(aws --endpoint-url=$EP sqs send-message \
  --queue-url "$QUEUE" \
  --message-group-id "wallet-$W" \
  --message-deduplication-id "dedup-2-$RUN" \
  --message-body "$MESSAGE_BODY" \
  --query MessageId --output text)
echo "sent sqs messageId=$MSG_ID_2"

wait_db "select count(*) from inbox_messages where message_id = '$MSG_ID_2'" "1" 15 \
  || fail "consumer did not record second inbox row within 15s"
ok "second inbox row recorded (expected — inbox key is SQS MessageId)"

# Wait for the outbox / consumer to settle, then assert no double movement
sleep 3
BAL=$(curl -s $BASE/wallets/$W | jq -r .balance.amount)
[[ "$BAL" == "40.00" ]] \
  || fail "redelivery moved money again (balance=$BAL, expected 40.00) — idempotency broken"
ok "balance still 40.00 — idempotency_key prevented double debit"

DEBITS=$(curl -s "$BASE/wallets/$W/ledger" \
  | jq '[.items[] | select(.direction=="DEBIT")] | length')
[[ "$DEBITS" -eq 1 ]] || fail "redelivery created a second DEBIT (count=$DEBITS)"
ok "still exactly 1 DEBIT"

TXN_ROWS=$($DB -c "select count(*) from wager_transactions
  where idempotency_key = '$IDEMPOTENCY_KEY'" | tr -d ' \n\t')
[[ "$TXN_ROWS" -eq 1 ]] || fail "expected 1 wager_transaction for the idempotency_key, got $TXN_ROWS"
ok "single wager_transactions row (idempotency_key unique constraint held)"

# ── Invariants ─────────────────────────────────────────────────
echo
echo "═══ Invariants ═══"
BAD=$($DB -c "select count(*) from wallet_ledger_entries
  where wallet_id = '$W'
    and ((direction='DEBIT'  and balance_after <> balance_before - amount)
      or (direction='CREDIT' and balance_after <> balance_before + amount))" | tr -d ' \n\t')
[[ "${BAD:-0}" -eq 0 ]] || fail "ledger arithmetic violated ($BAD rows)"
ok "ledger arithmetic holds"

RECON=$($DB -c "select w.balance -
  sum(case when l.direction='CREDIT' then l.amount else -l.amount end)
  from wallets w join wallet_ledger_entries l on l.wallet_id = w.id
  where w.id = '$W' group by w.id, w.balance" | tr -d ' \n\t')
[[ "$RECON" == "0.00" || "$RECON" == "0" ]] \
  || fail "wallet balance does not match ledger sum (delta=$RECON)"
ok "wallet balance reconciles with ledger"

echo
echo "${GREEN}✅ SQS consumer test complete${RESET}"