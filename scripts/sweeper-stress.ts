#!/usr/bin/env bun
export {}; // ← makes this file a module; all declarations become file-scoped
/**
 * Sweeper stress test — five scenarios validating the PENDING_REFERENCE
 * deferred-resolution mechanism under load.
 *
 * Usage:
 *   bun run sweeper:stress
 *
 * Env overrides:
 *   BASE_URL                 default http://localhost:3000
 *   PG_CONTAINER             default distributed_wagering-postgres-1
 *   SWEEP_WAIT_MS            default 15000  (wait for ≥2 poll cycles)
 *   PENDING_REFERENCE_POLL_MS should be lowered in the app for fast tests
 *                            (e.g. PENDING_REFERENCE_POLL_MS=1000)
 *
 * Exit: 0 if all hard assertions pass; 1 otherwise.
 */

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const PG = process.env.PG_CONTAINER ?? "distributed_wagering-postgres-1";
const RUN = Date.now();
const PREFIX = `sweep-${RUN}`;
const WAIT_MS = Number(process.env.SWEEP_WAIT_MS ?? 15000);

const C = {
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  bold: "\x1b[1m",
  reset: "\x1b[0m",
};
const fail = (m: string) => console.log(`${C.red}❌ ${m}${C.reset}`);
const ok = (m: string) => console.log(`${C.green}✅ ${m}${C.reset}`);
const warn = (m: string) => console.log(`${C.yellow}⚠️  ${m}${C.reset}`);
const hdr = (m: string) =>
  console.log(`\n${C.bold}${C.cyan}═══ ${m} ═══${C.reset}`);

async function post(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function get(path: string): Promise<any> {
  return fetch(`${BASE}${path}`).then((r) => r.json());
}
async function psql(query: string): Promise<string> {
  const proc = Bun.spawn(
    [
      "docker",
      "exec",
      "-i",
      PG,
      "psql",
      "-U",
      "wager",
      "-d",
      "wager_db",
      "-tA",
      "-c",
      query,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeWallet(playerId: string, amount: string) {
  return post("/wallets", {
    playerId,
    initialBalance: { amount, currency: "BRL" },
  });
}
function makeTxn(args: {
  playerId: string;
  walletId: string;
  ext: string;
  kind: "BET" | "WIN" | "LOSS" | "REFUND" | "ROLLBACK";
  amount: string;
  reference?: string;
}) {
  return post("/wagering/transactions", {
    providerId: "sweepstress",
    externalTransactionId: args.ext,
    playerId: args.playerId,
    walletId: args.walletId,
    roundId: "r1",
    gameId: "g1",
    kind: args.kind,
    money: { amount: args.amount, currency: "BRL" },
    ...(args.reference
      ? { referenceExternalTransactionId: args.reference }
      : {}),
  });
}

let hardFailures = 0;

async function main() {
  hdr("Pre-flight");
  const health = await get("/health/ready").catch(() => null);
  if (!health || health.status !== "ok") {
    fail(`/health/ready is not ok: ${JSON.stringify(health)}`);
    process.exit(1);
  }
  ok(`/health/ready ok (${health.checks.join(", ")})`);

  // ══════════════════════════════════════════════════════════
  // Scenario 1: Batch resolution — 50 parked refunds, 50 bets arrive
  // ══════════════════════════════════════════════════════════
  hdr("Scenario 1 — batch resolution (50 parked refunds + 50 bets)");
  {
    const player = `${PREFIX}-batch`;
    const w = (await makeWallet(player, "1000.00")).body;

    // Park 50 refunds referencing bets that do not exist yet
    for (let i = 0; i < 50; i++) {
      const r = await makeTxn({
        playerId: player,
        walletId: w.id,
        ext: `batch-refund-${i}`,
        kind: "REFUND",
        amount: "5.00",
        reference: `batch-bet-${i}`,
      });
      if (r.body?.status !== "PENDING_REFERENCE") {
        fail(`refund ${i} not parked: ${JSON.stringify(r.body)}`);
        hardFailures++;
      }
    }

    // Send the 50 matching bets in parallel — each will resolve its refund
    // on the next sweep cycle
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        makeTxn({
          playerId: player,
          walletId: w.id,
          ext: `batch-bet-${i}`,
          kind: "BET",
          amount: "5.00",
        }),
      ),
    );

    await sleep(WAIT_MS);

    const stillParked = Number(
      await psql(`select count(*) from wager_transactions
        where player_id = '${player}' and status = 'PENDING_REFERENCE'`),
    );
    const processedRefunds = Number(
      await psql(`select count(*) from wager_transactions
        where player_id = '${player}' and kind = 'REFUND' and status = 'PROCESSED'`),
    );
    const finalBalance = (await get(`/wallets/${w.id}`)).balance.amount;
    const debits = Number(
      await psql(
        `select count(*) from wallet_ledger_entries
        where wallet_id = '${w.id}' and direction = 'DEBIT'`,
      ),
    );
    const credits = Number(
      await psql(
        `select count(*) from wallet_ledger_entries
        where wallet_id = '${w.id}' and direction = 'CREDIT'`,
      ),
    );

    console.log(
      `  parked_remaining=${stillParked} refunds_processed=${processedRefunds} ` +
        `balance=${finalBalance} credits=${credits} debits=${debits}`,
    );

    // Expected: 1000 - 250 (bets) + 250 (refunds) = 1000
    // Ledger: 1 OPENING credit + 50 BET debits + 50 REFUND credits = 101 rows
    if (
      stillParked === 0 &&
      processedRefunds === 50 &&
      finalBalance === "1000.00" &&
      debits === 50 &&
      credits === 51
    ) {
      ok(`all 50 refunds resolved, balance 1000.00, ledger arithmetic intact`);
    } else {
      fail(`batch resolution incomplete — see counts above`);
      hardFailures++;
    }
  }

  // ══════════════════════════════════════════════════════════
  // Scenario 2: Steady state — mixed workload, no parked rows left behind
  // ══════════════════════════════════════════════════════════
  hdr("Scenario 2 — steady state (100 normal bets + 30 park-then-resolve)");
  {
    const player = `${PREFIX}-steady`;
    const w = (await makeWallet(player, "2000.00")).body;

    // Phase 1: 100 normal bets — should process immediately, no parking
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        makeTxn({
          playerId: player,
          walletId: w.id,
          ext: `steady-bet-${i}`,
          kind: "BET",
          amount: "1.00",
        }),
      ),
    );

    // Phase 2: interleave 30 refund-before-bet cycles with slight offsets
    // so some pairs race and some are sequential — both must converge.
    for (let i = 0; i < 30; i++) {
      await makeTxn({
        playerId: player,
        walletId: w.id,
        ext: `steady-refund-${i}`,
        kind: "REFUND",
        amount: "2.00",
        reference: `steady-bet-late-${i}`,
      });
    }
    // Delay a bit so the first sweeps happen while references are missing
    await sleep(2000);
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        makeTxn({
          playerId: player,
          walletId: w.id,
          ext: `steady-bet-late-${i}`,
          kind: "BET",
          amount: "2.00",
        }),
      ),
    );

    await sleep(WAIT_MS);

    const stillParked = Number(
      await psql(`select count(*) from wager_transactions
        where player_id = '${player}' and status = 'PENDING_REFERENCE'`),
    );
    const finalBalance = (await get(`/wallets/${w.id}`)).balance.amount;
    // 2000 - 100 (normal bets) - 60 (late bets) + 60 (refunds) = 1900
    console.log(`  parked_remaining=${stillParked} balance=${finalBalance}`);

    if (stillParked === 0 && finalBalance === "1900.00") {
      ok(`steady state converged, balance 1900.00`);
    } else {
      fail(`steady state not converged`);
      hardFailures++;
    }
  }

  // ══════════════════════════════════════════════════════════
  // Scenario 3: Cascading — REFUND of missing BET, then ROLLBACK of REFUND
  // ══════════════════════════════════════════════════════════
  hdr("Scenario 3 — cascading (REFUND→ROLLBACK both parked)");
  {
    const player = `${PREFIX}-cascade`;
    const w = (await makeWallet(player, "100.00")).body;

    // Park REFUND-A — references a BET that does not exist yet
    await makeTxn({
      playerId: player,
      walletId: w.id,
      ext: "cascade-refund-a",
      kind: "REFUND",
      amount: "50.00",
      reference: "cascade-bet",
    });
    // Park ROLLBACK-B — references REFUND-A which is PENDING_REFERENCE
    await makeTxn({
      playerId: player,
      walletId: w.id,
      ext: "cascade-rollback-b",
      kind: "ROLLBACK",
      amount: "50.00",
      reference: "cascade-refund-a",
    });

    // Both should currently be PENDING_REFERENCE
    const parked0 = Number(
      await psql(`select count(*) from wager_transactions
        where player_id = '${player}' and status = 'PENDING_REFERENCE'`),
    );
    if (parked0 !== 2) {
      fail(`expected 2 parked rows, got ${parked0}`);
      hardFailures++;
    } else {
      ok(`both REFUND-A and ROLLBACK-B are PENDING_REFERENCE`);
    }

    // The chain-release: BET arrives → REFUND resolves → ROLLBACK resolves
    await makeTxn({
      playerId: player,
      walletId: w.id,
      ext: "cascade-bet",
      kind: "BET",
      amount: "50.00",
    });

    await sleep(WAIT_MS);

    const parked = Number(
      await psql(`select count(*) from wager_transactions
        where player_id = '${player}' and status = 'PENDING_REFERENCE'`),
    );
    const refundStatus = await psql(`select status from wager_transactions
      where player_id = '${player}' and external_transaction_id = 'cascade-refund-a'`);
    const rollbackStatus = await psql(`select status from wager_transactions
      where player_id = '${player}' and external_transaction_id = 'cascade-rollback-b'`);
    const finalBalance = (await get(`/wallets/${w.id}`)).balance.amount;

    // Trace: 100 - 50 (bet) + 50 (refund) - 50 (rollback of refund) = 50
    console.log(
      `  parked=${parked} refund=${refundStatus} rollback=${rollbackStatus} balance=${finalBalance}`,
    );

    if (
      parked === 0 &&
      refundStatus === "PROCESSED" &&
      rollbackStatus === "PROCESSED" &&
      finalBalance === "50.00"
    ) {
      ok(`cascade resolved in dependency order, balance 50.00`);
    } else {
      fail(`cascade did not resolve`);
      hardFailures++;
    }
  }

  // ══════════════════════════════════════════════════════════
  // Scenario 4: Race — refund and bet fired in parallel from the client
  // ══════════════════════════════════════════════════════════
  hdr("Scenario 4 — race (refund and bet submitted in parallel)");
  {
    const player = `${PREFIX}-race`;
    const w = (await makeWallet(player, "500.00")).body;

    // 20 pairs fired in parallel. Depending on the HTTP arrival order:
    //   - BET first → REFUND processes immediately
    //   - REFUND first → REFUND parks, sweeper resolves after BET
    // Both are valid. Invariants must hold either way.
    const results = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const bet = makeTxn({
          playerId: player,
          walletId: w.id,
          ext: `race-bet-${i}`,
          kind: "BET",
          amount: "10.00",
        });
        const refund = makeTxn({
          playerId: player,
          walletId: w.id,
          ext: `race-refund-${i}`,
          kind: "REFUND",
          amount: "10.00",
          reference: `race-bet-${i}`,
        });
        return Promise.all([bet, refund]);
      }),
    );

    const parkedImmediately = results.filter(
      ([, refund]) => refund.body?.status === "PENDING_REFERENCE",
    ).length;
    const processedImmediately = results.filter(
      ([, refund]) => refund.body?.status === "PROCESSED",
    ).length;
    const rejectedImmediately = results.filter(
      ([, refund]) => refund.body?.status === "REJECTED",
    ).length;

    console.log(
      `  initial: parked=${parkedImmediately} processed=${processedImmediately} rejected=${rejectedImmediately}`,
    );

    await sleep(WAIT_MS);

    const stillParked = Number(
      await psql(`select count(*) from wager_transactions
        where player_id = '${player}' and status = 'PENDING_REFERENCE'`),
    );
    const finalBalance = (await get(`/wallets/${w.id}`)).balance.amount;
    const debitRows = Number(
      await psql(
        `select count(*) from wallet_ledger_entries
        where wallet_id = '${w.id}' and direction = 'DEBIT'`,
      ),
    );
    const creditRows = Number(
      await psql(
        `select count(*) from wallet_ledger_entries
        where wallet_id = '${w.id}' and direction = 'CREDIT'`,
      ),
    );

    // 500 - 200 + 200 = 500; ledger: 1 OPENING credit + 20 debits + 20 credits
    console.log(
      `  final: parked=${stillParked} balance=${finalBalance} debits=${debitRows} credits=${creditRows}`,
    );
    if (
      stillParked === 0 &&
      finalBalance === "500.00" &&
      debitRows === 20 &&
      creditRows === 21
    ) {
      ok(`race resolved correctly regardless of arrival order`);
    } else {
      fail(`race left inconsistent state`);
      hardFailures++;
    }
  }

  // ══════════════════════════════════════════════════════════
  // Scenario 5: TTL expiry pressure — 50 rows backdated past the TTL
  // ══════════════════════════════════════════════════════════
  hdr(
    "Scenario 5 — TTL expiry (50 rows backdated past PENDING_REFERENCE_TTL_MS)",
  );
  {
    const player = `${PREFIX}-ttl`;
    const w = (await makeWallet(player, "100.00")).body;

    // Park 50 refunds with references that will never arrive
    for (let i = 0; i < 50; i++) {
      await makeTxn({
        playerId: player,
        walletId: w.id,
        ext: `ttl-refund-${i}`,
        kind: "REFUND",
        amount: "1.00",
        reference: `ttl-missing-bet-${i}`,
      });
    }

    // Backdate all 50 past the default 1h TTL
    await psql(`
      update wager_transactions
      set created_at = now() - interval '2 hours'
      where player_id = '${player}' and status = 'PENDING_REFERENCE'`);

    await sleep(WAIT_MS);

    const expired = Number(
      await psql(`select count(*) from wager_transactions
        where player_id = '${player}' and status = 'REJECTED'
          and failure_code = 'REFERENCE_EXPIRED'`),
    );
    const stillParked = Number(
      await psql(`select count(*) from wager_transactions
        where player_id = '${player}' and status = 'PENDING_REFERENCE'`),
    );
    const rejEvents = Number(
      await psql(`select count(*) from outbox_messages
        where event_type = 'WagerTransactionRejected'
          and payload->>'failureCode' = 'REFERENCE_EXPIRED'
          and created_at > now() - interval '5 minutes'`),
    );

    console.log(
      `  expired=${expired} still_parked=${stillParked} rej_events=${rejEvents}`,
    );
    if (expired === 50 && stillParked === 0 && rejEvents >= 50) {
      ok(`all 50 expired with REFERENCE_EXPIRED and outbox events emitted`);
    } else {
      fail(`TTL expiry did not complete`);
      hardFailures++;
    }
  }

  // ══════════════════════════════════════════════════════════
  // Final verdict
  // ══════════════════════════════════════════════════════════
  hdr("Verdict");
  if (hardFailures === 0) {
    console.log(
      `${C.green}${C.bold}✅ SWEEPER STRESS PASSED${C.reset} — 5/5 scenarios green`,
    );
    process.exit(0);
  } else {
    console.log(
      `${C.red}${C.bold}❌ SWEEPER STRESS FAILED — ${hardFailures} hard failure(s)${C.reset}`,
    );
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
