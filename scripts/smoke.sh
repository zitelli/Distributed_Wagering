#!/usr/bin/env bash
set -euo pipefail

BASE=http://localhost:3000
DB="docker exec -i distributed_wagering-postgres-1 psql -U wager -d wager_db -tA"

RUN_ID="$(date +%s)-$RANDOM"
PLAYER_ID="smoke-player-$RUN_ID"
EXT_1="smoke-ext-1-$RUN_ID"
EXT_2="smoke-ext-2-$RUN_ID"

RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RESET=$'\033[0m'
fail() { echo "${RED}❌ $*${RESET}" >&2; exit 1; }
ok()   { echo "${GREEN}✅ $*${RESET}"; }
warn() { echo "${YELLOW}⚠️  $*${RESET}" >&2; }

call() {
  local method=$1 path=$2 body=${3:-} header=${4:-} expected=${5:-2}
  local response status response_body
  local -a extra=()
  [[ -n "$header" ]] && extra=(-H "$header")

  if [[ -n "$body" ]]; then
    response=$(curl -sS -w '\n%{http_code}' -X "$method" "$BASE$path" \
      -H 'Content-Type: application/json' "${extra[@]}" -d "$body" 2>&1) \
      || fail "curl transport error on $method $path"
  else
    response=$(curl -sS -w '\n%{http_code}' -X "$method" "$BASE$path" \
      "${extra[@]}" 2>&1) \
      || fail "curl transport error on $method $path"
  fi

  status=$(echo "$response" | tail -n1)
  response_body=$(echo "$response" | sed '$d')

  if [[ "$expected" == "2" ]]; then
    if [[ ! "$status" =~ ^2 ]]; then
      echo "${RED}❌ $method $path → HTTP $status${RESET}" >&2
      echo "$response_body" >&2
      exit 1
    fi
  else
    if [[ "$status" != "$expected" ]]; then
      echo "${RED}❌ $method $path → HTTP $status (expected $expected)${RESET}" >&2
      echo "$response_body" >&2
      exit 1
    fi
  fi

  echo "$response_body"
}

if ! curl -sf "$BASE/health/live" >/dev/null 2>&1; then
  fail "app is not reachable at $BASE — is 'bun run start:dev' running?"
fi

echo "═══ 1. Health ═══"
call GET /health/live  | jq
call GET /health/ready | jq
ok "health endpoints respond"

echo "═══ 2. Create wallet (100.00 BRL) ═══"
CREATE=$(call POST /wallets \
  "{\"playerId\":\"$PLAYER_ID\",
    \"initialBalance\":{\"amount\":\"100.00\",\"currency\":\"BRL\"}}")
echo "$CREATE" | jq
W=$(echo "$CREATE" | jq -r .id)
[[ -n "$W" && "$W" != "null" ]] || fail "wallet creation returned no id"
ok "wallet=$W"

echo "═══ 3. Ledger after creation (expect 1 CREDIT entry) ═══"
LEDGER=$(call GET "/wallets/$W/ledger")
echo "$LEDGER" | jq
LEN=$(echo "$LEDGER" | jq '.items | length')
[[ "$LEN" -eq 1 ]] || fail "expected 1 ledger entry after creation, got $LEN"
ok "ledger has 1 entry"

echo "═══ 4. Place BET 30.00 ═══"
BET=$(call POST /wagering/transactions \
  "{\"providerId\":\"p1\",\"externalTransactionId\":\"$EXT_1\",
    \"playerId\":\"$PLAYER_ID\",\"walletId\":\"$W\",
    \"roundId\":\"r1\",\"gameId\":\"g1\",\"kind\":\"BET\",
    \"money\":{\"amount\":\"30.00\",\"currency\":\"BRL\"}}" \
  "Idempotency-Key: p1:$EXT_1")
echo "$BET" | jq
[[ "$(echo "$BET" | jq -r .status)" == "PROCESSED" ]] \
  || fail "BET was not PROCESSED (status=$(echo "$BET" | jq -r .status))"
[[ "$(echo "$BET" | jq -r .idempotentReplay)" == "false" ]] \
  || fail "fresh BET reported as a replay"
ok "BET processed"

echo "═══ 5. Wallet after BET (expect balance 70.00) ═══"
BAL=$(call GET "/wallets/$W" | jq -r .balance.amount)
echo "balance=$BAL"
[[ "$BAL" == "70.00" ]] || fail "expected 70.00 after BET 30.00, got $BAL"
ok "balance is 70.00"

echo "═══ 6. Ledger after BET (expect 2 entries) ═══"
LEDGER=$(call GET "/wallets/$W/ledger")
echo "$LEDGER" | jq '.items'
LEN=$(echo "$LEDGER" | jq '.items | length')
[[ "$LEN" -eq 2 ]] || fail "expected 2 ledger entries, got $LEN"
DEBIT_COUNT=$(echo "$LEDGER" | jq '[.items[] | select(.direction=="DEBIT")] | length')
[[ "$DEBIT_COUNT" -eq 1 ]] || fail "expected 1 DEBIT, got $DEBIT_COUNT"
ok "ledger has 2 entries (1 CREDIT, 1 DEBIT)"

echo "═══ 7. Idempotency replay ═══"
REPLAY=$(call POST /wagering/transactions \
  "{\"providerId\":\"p1\",\"externalTransactionId\":\"$EXT_1\",
    \"playerId\":\"$PLAYER_ID\",\"walletId\":\"$W\",
    \"roundId\":\"r1\",\"gameId\":\"g1\",\"kind\":\"BET\",
    \"money\":{\"amount\":\"30.00\",\"currency\":\"BRL\"}}" \
  "Idempotency-Key: p1:$EXT_1")
echo "$REPLAY" | jq
[[ "$(echo "$REPLAY" | jq -r .transactionId)" == "$(echo "$BET" | jq -r .transactionId)" ]] \
  || fail "replay returned a different transactionId"
[[ "$(echo "$REPLAY" | jq -r .idempotentReplay)" == "true" ]] \
  || fail "replay did not report idempotentReplay: true"
LEN=$(call GET "/wallets/$W/ledger" | jq '.items | length')
[[ "$LEN" -eq 2 ]] || fail "replay added a ledger row (count=$LEN)"
ok "replay was idempotent"

echo "═══ 8. Insufficient balance (BET 999.00 → REJECTED 422) ═══"
OVER=$(call POST /wagering/transactions \
  "{\"providerId\":\"p1\",\"externalTransactionId\":\"$EXT_2\",
    \"playerId\":\"$PLAYER_ID\",\"walletId\":\"$W\",
    \"roundId\":\"r1\",\"gameId\":\"g1\",\"kind\":\"BET\",
    \"money\":{\"amount\":\"999.00\",\"currency\":\"BRL\"}}" \
  "Idempotency-Key: p1:$EXT_2" \
  "422")
echo "$OVER" | jq
[[ "$(echo "$OVER" | jq -r .status)" == "REJECTED" ]] || fail "overdraft was not REJECTED"
[[ "$(echo "$OVER" | jq -r .failureCode)" == "BALANCE_INSUFFICIENT" ]] || fail "wrong failureCode"
ok "overdraft rejected with BALANCE_INSUFFICIENT"

echo "═══ 9. Get transaction by ID ═══"
TXN=$(echo "$BET" | jq -r .transactionId)
BY_ID=$(call GET "/wagering/transactions/$TXN")
echo "$BY_ID" | jq
[[ "$(echo "$BY_ID" | jq -r .id)" == "$TXN" ]] || fail "by-id lookup returned different id"
ok "lookup by id works"

echo "═══ 10. Get transaction by external ID ═══"
BY_EXT=$(call GET "/providers/p1/wagering/transactions/$EXT_1")
echo "$BY_EXT" | jq
[[ "$(echo "$BY_EXT" | jq -r .id)" == "$TXN" ]] || fail "external lookup returned different id"
ok "lookup by external id matches"

echo "═══ 11. Outbox rows (should be SENT within ~2s) ═══"
sleep 2
$DB -c "select event_type, status, attempts from outbox_messages order by created_at desc limit 10;"
PENDING=$($DB -c "select count(*) from outbox_messages where status = 'PENDING'" | tr -d ' \n\t')
[[ "${PENDING:-0}" -eq 0 ]] || fail "$PENDING outbox rows still PENDING"
ok "all outbox rows published"

echo "═══ 12. Invariants ═══"
BAD=$($DB -c "select count(*) from wallet_ledger_entries
  where (direction='DEBIT'  and balance_after <> balance_before - amount)
     or (direction='CREDIT' and balance_after <> balance_before + amount);" | tr -d ' \n\t')
[[ "${BAD:-0}" -eq 0 ]] || fail "ledger arithmetic violated ($BAD rows)"
ok "ledger arithmetic holds"

echo "═══ 13. Reconciliation (new endpoint) ═══"
RECON=$(call POST "/wallets/$W/reconciliation")
echo "$RECON" | jq
[[ "$(echo "$RECON" | jq -r .consistent)" == "true" ]] || fail "reconciliation inconsistent"
[[ "$(echo "$RECON" | jq -r .difference.amount)" == "0.00" ]] || fail "reconciliation difference non-zero"
ok "wallet reconciles with ledger"

echo
echo "${GREEN}✅ smoke complete — all checks passed${RESET}"