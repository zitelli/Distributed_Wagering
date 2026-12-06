#!/usr/bin/env bash
set -euo pipefail

BASE=http://localhost:3000
RUN=$(date +%s)-$RANDOM
P="optest-$RUN"
EXT_PREFIX="optest-$RUN"

RED=$'\033[31m'; GREEN=$'\033[32m'; RESET=$'\033[0m'
fail() { echo "${RED}❌ $*${RESET}" >&2; exit 1; }
ok()   { echo "${GREEN}✅ $*${RESET}"; }

# call METHOD PATH [BODY] [EXTRA_HEADER] [EXPECTED_STATUS]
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

# Helper: extract a scalar field from a JSON response
show() { echo "$1" | jq -c .; }

# ── Create wallet ──────────────────────────────────────────────
W_BODY=$(call POST /wallets \
  "{\"playerId\":\"$P\",\"initialBalance\":{\"amount\":\"100.00\",\"currency\":\"BRL\"}}")
W=$(echo "$W_BODY" | jq -r .id)
[[ -n "$W" && "$W" != "null" ]] || fail "wallet creation failed: $W_BODY"
echo "wallet=$W  balance=$(echo "$W_BODY" | jq -r .balance.amount)"

# Helper: send one wagering transaction and print its body
submit() {
  local kind=$1 amount=$2 ext=$3 ref=${4:-}
  local ref_json=""
  [[ -n "$ref" ]] && ref_json=",\"referenceExternalTransactionId\":\"$ref\""
  call POST /wagering/transactions \
    "{\"providerId\":\"p\",\"externalTransactionId\":\"$ext\",
      \"playerId\":\"$P\",\"walletId\":\"$W\",
      \"roundId\":\"r1\",\"gameId\":\"g1\",\"kind\":\"$kind\",
      \"money\":{\"amount\":\"$amount\",\"currency\":\"BRL\"}$ref_json}" \
    "Idempotency-Key: p:$ext" \
    "${5:-2}"
}

balance_of() { call GET "/wallets/$W" | jq -r .balance.amount; }
ledger_len() { call GET "/wallets/$W/ledger" | jq '.items | length'; }

# ── WIN 50.00 → 150.00 ────────────────────────────────────────
echo
echo "── WIN 50.00 ──"
R=$(submit WIN "50.00" "$EXT_PREFIX-win")
echo "  $(show "$R")"
BAL=$(balance_of)
echo "  balance=$BAL  (expect 150.00)"
[[ "$BAL" == "150.00" ]] || fail "WIN: expected 150.00, got $BAL"
ok "WIN credited"

# ── LOSS 20.00 → balance unchanged, no ledger row ────────────
echo
echo "── LOSS 20.00 ──"
BEFORE=$(ledger_len)
R=$(submit LOSS "20.00" "$EXT_PREFIX-loss")
echo "  $(show "$R")"
AFTER=$(ledger_len)
echo "  ledger rows: $BEFORE → $AFTER  (expect unchanged)"
[[ "$BEFORE" == "$AFTER" ]] || fail "LOSS wrote a ledger entry"
ok "LOSS is a no-op on the ledger"

# ── BET 30.00 → 120.00 ────────────────────────────────────────
echo
echo "── BET 30.00 ──"
R=$(submit BET "30.00" "$EXT_PREFIX-bet")
echo "  $(show "$R")"
BAL=$(balance_of)
echo "  balance=$BAL  (expect 120.00)"
[[ "$BAL" == "120.00" ]] || fail "BET: expected 120.00, got $BAL"
ok "BET debited"

# ── REFUND 30.00 (valid) → 150.00 ────────────────────────────
echo
echo "── REFUND 30.00 referencing the BET ──"
R=$(submit REFUND "30.00" "$EXT_PREFIX-refund" "$EXT_PREFIX-bet")
echo "  $(show "$R")"
BAL=$(balance_of)
echo "  balance=$BAL  (expect 150.00)"
[[ "$BAL" == "150.00" ]] || fail "REFUND: expected 150.00, got $BAL"
ok "REFUND credited"

# ── REFUND twice → 422 ALREADY_REVERSED ──────────────────────
echo
echo "── REFUND same reference again (expect 422 ALREADY_REVERSED) ──"
R=$(submit REFUND "30.00" "$EXT_PREFIX-refund2" "$EXT_PREFIX-bet" "422")
echo "  $(show "$R")"
[[ "$(echo "$R" | jq -r .failureCode)" == "ALREADY_REVERSED" ]] \
  || fail "expected ALREADY_REVERSED, got $(echo "$R" | jq -r .failureCode)"
ok "duplicate REFUND rejected"

# ── REFUND without reference → 422 REFERENCE_NOT_FOUND ───────
echo
echo "── REFUND with no reference (expect 422 REFERENCE_NOT_FOUND) ──"
R=$(call POST /wagering/transactions \
  "{\"providerId\":\"p\",\"externalTransactionId\":\"$EXT_PREFIX-refund3\",
    \"playerId\":\"$P\",\"walletId\":\"$W\",
    \"roundId\":\"r1\",\"gameId\":\"g1\",\"kind\":\"REFUND\",
    \"money\":{\"amount\":\"30.00\",\"currency\":\"BRL\"}}" \
  "Idempotency-Key: p:$EXT_PREFIX-refund3" \
  "422")
echo "  $(show "$R")"
[[ "$(echo "$R" | jq -r .failureCode)" == "REFERENCE_NOT_FOUND" ]] \
  || fail "expected REFERENCE_NOT_FOUND, got $(echo "$R" | jq -r .failureCode)"
ok "reference-less REFUND rejected"

# ── ROLLBACK the WIN → 100.00 ────────────────────────────────
echo
echo "── ROLLBACK the WIN (expect balance back to 100.00) ──"
R=$(submit ROLLBACK "50.00" "$EXT_PREFIX-rb" "$EXT_PREFIX-win")
echo "  $(show "$R")"
BAL=$(balance_of)
echo "  balance=$BAL  (expect 100.00)"
[[ "$BAL" == "100.00" ]] || fail "ROLLBACK: expected 100.00, got $BAL"
ok "ROLLBACK inverted the WIN"

echo
echo "${GREEN}✅ op-types complete — all operations behave as specified${RESET}"