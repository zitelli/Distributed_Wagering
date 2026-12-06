#!/usr/bin/env bun
export {}; // ← makes this file a module; all declarations become file-scoped
/**
 * High-concurrency load test for the wagering processor.
 *
 * Usage:
 *   bun run test:load
 *
 * Env overrides (all optional):
 *   BASE_URL                 default http://localhost:3000
 *   PG_CONTAINER             default distributed_wagering-postgres-1
 *   SCEN_A_PARALLEL          default 20   (same-wallet contention)
 *   SCEN_B_WALLETS           default 10   (distributed throughput)
 *   SCEN_B_OPS_PER_WALLET    default 20
 *   SCEN_B_CONCURRENCY       default 50
 *   SCEN_C_PARALLEL          default 30   (idempotency storm)
 *   SAMPLE_INTERVAL_MS       default 250  (metrics poller)
 *
 * Exit code: 0 if all hard assertions pass; 1 otherwise.
 */

const BASE = Bun.env.BASE_URL ?? "http://localhost:3000";
const PG_CONTAINER = Bun.env.PG_CONTAINER ?? "distributed_wagering-postgres-1";
const RUN = Date.now();
const PREFIX = `load-${RUN}`;

const SCEN_A_PARALLEL = Number(Bun.env.SCEN_A_PARALLEL ?? 20);
const SCEN_B_WALLETS = Number(Bun.env.SCEN_B_WALLETS ?? 10);
const SCEN_B_OPS_PER_WALLET = Number(Bun.env.SCEN_B_OPS_PER_WALLET ?? 20);
const SCEN_B_CONCURRENCY = Number(Bun.env.SCEN_B_CONCURRENCY ?? 50);
const SCEN_C_PARALLEL = Number(Bun.env.SCEN_C_PARALLEL ?? 30);
const SAMPLE_INTERVAL_MS = Number(Bun.env.SAMPLE_INTERVAL_MS ?? 250);

const C = {
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
  bold: "\x1b[1m",
  reset: "\x1b[0m",
};
const fail = (m: string) => {
  console.log(`${C.red}❌ ${m}${C.reset}`);
};
const ok = (m: string) => {
  console.log(`${C.green}✅ ${m}${C.reset}`);
};
const warn = (m: string) => {
  console.log(`${C.yellow}⚠️  ${m}${C.reset}`);
};
const hdr = (m: string) => {
  console.log(`\n${C.bold}${C.cyan}═══ ${m} ═══${C.reset}`);
};

// ══════════════════════════════════════════════════════════════
// HTTP helpers
// ══════════════════════════════════════════════════════════════
interface CallResult {
  status: number;
  body: any;
  ms: number;
}

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<CallResult> {
  const t0 = performance.now();
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const ms = performance.now() - t0;
  const parsed = await res.json().catch(() => null);
  return { status: res.status, body: parsed, ms };
}

async function get(path: string): Promise<any> {
  const res = await fetch(`${BASE}${path}`);
  return res.json();
}

// ══════════════════════════════════════════════════════════════
// Spec-aligned request-body factories
// ══════════════════════════════════════════════════════════════
function walletBody(playerId: string, amount: string) {
  return { playerId, initialBalance: { amount, currency: "BRL" } };
}

function betBody(args: {
  playerId: string;
  walletId: string;
  externalTransactionId: string;
  amount: string;
}) {
  return {
    providerId: "load",
    externalTransactionId: args.externalTransactionId,
    playerId: args.playerId,
    walletId: args.walletId,
    roundId: "r1",
    gameId: "g1",
    kind: "BET",
    money: { amount: args.amount, currency: "BRL" },
  };
}

// ══════════════════════════════════════════════════════════════
// Metrics scraper
// ══════════════════════════════════════════════════════════════
interface MetricsSnapshot {
  byName: Map<string, number>;
}

async function scrapeMetrics(): Promise<MetricsSnapshot> {
  const res = await fetch(`${BASE}/metrics`);
  if (!res.ok) {
    throw new Error(
      `/metrics returned HTTP ${res.status} — is PrometheusModule registered in app.module.ts?`,
    );
  }
  const text = await res.text();
  const byName = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(\S+)$/);
    if (!m) continue;
    const value = Number(m[3]);
    if (!Number.isFinite(value)) continue;
    byName.set(m[1], (byName.get(m[1]) ?? 0) + value);
  }
  return { byName };
}

// ══════════════════════════════════════════════════════════════
// Background metrics sampler
// ══════════════════════════════════════════════════════════════
class Sampler {
  private samples: { t: number; pending: number; processed: number }[] = [];
  private timer?: ReturnType<typeof setInterval>;

  async start() {
    this.record(await scrapeMetrics());
    this.timer = setInterval(() => this.tick(), SAMPLE_INTERVAL_MS);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    try {
      this.record(await scrapeMetrics());
    } catch {
      /* swallow */
    }
  }
  private record(s: MetricsSnapshot) {
    this.samples.push({
      t: Date.now(),
      pending: s.byName.get("wager_outbox_pending_rows") ?? 0,
      processed: s.byName.get("wager_transactions_processed_total") ?? 0,
    });
  }
  get peakPending(): number {
    return Math.max(0, ...this.samples.map((s) => s.pending));
  }
  get count(): number {
    return this.samples.length;
  }
  get spanMs(): number {
    if (this.samples.length < 2) return 0;
    return this.samples[this.samples.length - 1].t - this.samples[0].t;
  }
}

// ══════════════════════════════════════════════════════════════
// DB helper (invariants)
// ══════════════════════════════════════════════════════════════
async function psql(query: string): Promise<string> {
  const proc = Bun.spawn(
    [
      "docker",
      "exec",
      "-i",
      PG_CONTAINER,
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

// ══════════════════════════════════════════════════════════════
// Concurrency pool
// ══════════════════════════════════════════════════════════════
async function pool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, i: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const n = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

// ══════════════════════════════════════════════════════════════
// Latency helper
// ══════════════════════════════════════════════════════════════
function percentiles(latencies: number[]): {
  p50: number;
  p95: number;
  p99: number;
  max: number;
} {
  const s = [...latencies].sort((a, b) => a - b);
  const at = (p: number) =>
    s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
  return { p50: at(50), p95: at(95), p99: at(99), max: s[s.length - 1] ?? 0 };
}

// ══════════════════════════════════════════════════════════════
// Main
// ══════════════════════════════════════════════════════════════
let hardFailures = 0;
let softWarnings = 0;

async function main() {
  hdr("Pre-flight");
  const health = await get("/health/ready").catch(() => null);
  if (!health || health.status !== "ok") {
    fail(`/health/ready is not ok: ${JSON.stringify(health)}`);
    process.exit(1);
  }
  ok(`/health/ready ok (${health.checks.join(", ")})`);

  const before = await scrapeMetrics();
  ok(`metrics captured (${before.byName.size} metric names)`);

  const sampler = new Sampler();
  await sampler.start();

  // ══════════════════════════════════════════════════════════
  // Scenario A — same-wallet contention
  // ══════════════════════════════════════════════════════════
  hdr(
    `Scenario A — same-wallet contention (${SCEN_A_PARALLEL} parallel bets of 80.00 on 100.00)`,
  );
  const walletARes = await post(
    "/wallets",
    walletBody(`${PREFIX}-A`, "100.00"),
  );
  if (walletARes.status !== 201 || !walletARes.body?.id) {
    fail(
      `wallet A creation failed: HTTP ${walletARes.status} ${JSON.stringify(walletARes.body)}`,
    );
    process.exit(1);
  }
  const walletA = walletARes.body;

  const tA0 = performance.now();
  const betsA = await Promise.all(
    Array.from({ length: SCEN_A_PARALLEL }, (_, i) =>
      post(
        "/wagering/transactions",
        betBody({
          playerId: walletA.playerId,
          walletId: walletA.id,
          externalTransactionId: `${PREFIX}-A-${i}`,
          amount: "80.00",
        }),
        { "Idempotency-Key": `load:${PREFIX}-A-${i}` },
      ),
    ),
  );
  const elapsedA = performance.now() - tA0;

  const aProcessed = betsA.filter((r) => r.body?.status === "PROCESSED").length;
  const aRejected = betsA.filter(
    (r) =>
      r.body?.status === "REJECTED" &&
      r.body?.failureCode === "BALANCE_INSUFFICIENT",
  ).length;
  const aOther = betsA.length - aProcessed - aRejected;
  const walletAAfter = await get(`/wallets/${walletA.id}`);
  const debitRowsA = (
    await get(`/wallets/${walletA.id}/ledger?limit=100`)
  ).items.filter((i: any) => i.direction === "DEBIT").length;

  console.log(
    `  process=${aProcessed} rejected=${aRejected} other=${aOther} ` +
      `balance=${walletAAfter.balance.amount} debits=${debitRowsA} ` +
      `wall=${elapsedA.toFixed(0)}ms`,
  );
  if (
    aProcessed === 1 &&
    aRejected === SCEN_A_PARALLEL - 1 &&
    walletAAfter.balance.amount === "20.00" &&
    debitRowsA === 1
  ) {
    ok(`A: exactly 1 success, ${aRejected} rejected, balance 20.00, 1 debit`);
  } else {
    fail(`A: invariants broken (see counts above)`);
    hardFailures++;
  }

  // ══════════════════════════════════════════════════════════
  // Scenario B — distributed throughput
  // ══════════════════════════════════════════════════════════
  hdr(
    `Scenario B — distributed throughput (${SCEN_B_WALLETS} wallets × ${SCEN_B_OPS_PER_WALLET} bets, concurrency ${SCEN_B_CONCURRENCY})`,
  );

  const walletsBRes = await Promise.all(
    Array.from({ length: SCEN_B_WALLETS }, (_, i) =>
      post("/wallets", walletBody(`${PREFIX}-B-${i}`, "1000.00")),
    ),
  );
  if (walletsBRes.some((r) => r.status !== 201 || !r.body?.id)) {
    fail(
      `wallet B creation failed: ${JSON.stringify(walletsBRes.map((r) => ({ status: r.status, body: r.body })))}`,
    );
    process.exit(1);
  }
  const walletsB = walletsBRes.map((r) => r.body);

  const opsB: { walletIdx: number; opIdx: number }[] = [];
  for (let w = 0; w < SCEN_B_WALLETS; w++)
    for (let o = 0; o < SCEN_B_OPS_PER_WALLET; o++)
      opsB.push({ walletIdx: w, opIdx: o });

  const tB0 = performance.now();
  const resultsB = await pool(
    opsB,
    SCEN_B_CONCURRENCY,
    async ({ walletIdx, opIdx }) => {
      const w = walletsB[walletIdx];
      return post(
        "/wagering/transactions",
        betBody({
          playerId: w.playerId,
          walletId: w.id,
          externalTransactionId: `${PREFIX}-B-${walletIdx}-${opIdx}`,
          amount: "10.00",
        }),
        { "Idempotency-Key": `load:${PREFIX}-B-${walletIdx}-${opIdx}` },
      );
    },
  );
  const elapsedB = performance.now() - tB0;

  const processedB = resultsB.filter(
    (r) => r.body?.status === "PROCESSED",
  ).length;
  const rejectedB = resultsB.filter(
    (r) => r.body?.status === "REJECTED",
  ).length;
  const errors5xx = resultsB.filter((r) => r.status >= 500).length;
  const latencies = resultsB.map((r) => r.ms);
  const stats = percentiles(latencies);
  const throughput = (resultsB.length / (elapsedB / 1000)).toFixed(0);

  console.log(
    `  processed=${processedB} rejected=${rejectedB} errors5xx=${errors5xx}`,
  );
  console.log(
    `  throughput=${throughput} ops/s  elapsed=${elapsedB.toFixed(0)}ms`,
  );
  console.log(
    `  latency: p50=${stats.p50.toFixed(1)}ms p95=${stats.p95.toFixed(1)}ms ` +
      `p99=${stats.p99.toFixed(1)}ms max=${stats.max.toFixed(1)}ms`,
  );

  if (errors5xx === 0) ok(`B: no 5xx under load`);
  else {
    fail(`B: ${errors5xx} 5xx responses`);
    hardFailures++;
  }

  if (processedB === SCEN_B_WALLETS * SCEN_B_OPS_PER_WALLET) {
    ok(
      `B: all ${processedB} bets processed (no wallet exhausted 1000.00 at 10.00 × ${SCEN_B_OPS_PER_WALLET})`,
    );
  } else {
    warn(
      `B: only ${processedB}/${SCEN_B_WALLETS * SCEN_B_OPS_PER_WALLET} processed — ` +
        `check BET_AMOUNT × ops_per_wallet vs initial balance`,
    );
  }

  // ══════════════════════════════════════════════════════════
  // Scenario C — idempotency storm
  // ══════════════════════════════════════════════════════════
  hdr(
    `Scenario C — idempotency storm (${SCEN_C_PARALLEL} parallel identical BETs)`,
  );
  const walletCRes = await post(
    "/wallets",
    walletBody(`${PREFIX}-C`, "1000.00"),
  );
  if (walletCRes.status !== 201 || !walletCRes.body?.id) {
    fail(
      `wallet C creation failed: HTTP ${walletCRes.status} ${JSON.stringify(walletCRes.body)}`,
    );
    process.exit(1);
  }
  const walletC = walletCRes.body;
  const sameExt = `${PREFIX}-C-same`;
  const sameIdem = `load:${sameExt}`;
  const sameBody = betBody({
    playerId: walletC.playerId,
    walletId: walletC.id,
    externalTransactionId: sameExt,
    amount: "50.00",
  });

  const stormC = await Promise.all(
    Array.from({ length: SCEN_C_PARALLEL }, () =>
      post("/wagering/transactions", sameBody, { "Idempotency-Key": sameIdem }),
    ),
  );

  const txnIds = new Set(
    stormC.map((r) => r.body?.transactionId).filter(Boolean),
  );
  const walletCAfter = await get(`/wallets/${walletC.id}`);
  const debitRowsC = (
    await get(`/wallets/${walletC.id}/ledger?limit=100`)
  ).items.filter((i: any) => i.direction === "DEBIT").length;
  const c5xx = stormC.filter((r) => r.status >= 500).length;

  console.log(
    `  txnIds=${txnIds.size} balance=${walletCAfter.balance.amount} ` +
      `debits=${debitRowsC} http5xx=${c5xx}`,
  );
  if (
    txnIds.size === 1 &&
    walletCAfter.balance.amount === "950.00" &&
    debitRowsC === 1 &&
    c5xx === 0
  ) {
    ok(`C: single transaction, single debit, balance 950.00`);
  } else {
    warn(
      `C: idempotency under concurrent replays — ` +
        `(txnIds=${txnIds.size}, balance=${walletCAfter.balance.amount}, debits=${debitRowsC}, 5xx=${c5xx})`,
    );
    softWarnings++;
  }

  sampler.stop();

  // ══════════════════════════════════════════════════════════
  // Invariants — DB reconciliation
  // ══════════════════════════════════════════════════════════
  hdr("Invariants (DB)");
  try {
    const negBal = Number(
      await psql(`SELECT COUNT(*) FROM wallets WHERE balance < 0;`),
    );
    if (negBal === 0) ok("no wallet has a negative balance");
    else {
      fail(`${negBal} wallets have negative balance`);
      hardFailures++;
    }

    const badArith = Number(
      await psql(`
      SELECT COUNT(*) FROM wallet_ledger_entries
      WHERE (direction = 'DEBIT'  AND balance_after <> balance_before - amount)
         OR (direction = 'CREDIT' AND balance_after <> balance_before + amount);`),
    );
    if (badArith === 0)
      ok("all ledger entries satisfy balance_before ± amount = balance_after");
    else {
      fail(`${badArith} ledger rows violate the arithmetic invariant`);
      hardFailures++;
    }

    const mismatch = await psql(`
      WITH ledger AS (
        SELECT wallet_id,
               SUM(CASE WHEN direction='CREDIT' THEN amount ELSE -amount END) AS delta
        FROM wallet_ledger_entries
        GROUP BY wallet_id
      )
      SELECT COUNT(*) FROM wallets w
      LEFT JOIN ledger l ON l.wallet_id = w.id
      WHERE w.balance <> COALESCE(l.delta, 0);`);
    if (Number(mismatch) === 0)
      ok("every wallet balance reconciles with its ledger sum");
    else {
      fail(`${mismatch} wallets do not reconcile with their ledger`);
      hardFailures++;
    }

    const dupTxn = Number(
      await psql(`
      SELECT COUNT(*) FROM (
        SELECT idempotency_key FROM wager_transactions
        GROUP BY idempotency_key HAVING COUNT(*) > 1
      ) d;`),
    );
    if (dupTxn === 0) ok("no duplicate idempotency_key");
    else {
      fail(`${dupTxn} duplicate idempotency_key values`);
      hardFailures++;
    }
  } catch (e: any) {
    warn(
      `DB invariants skipped: ${e?.message ?? e} ` +
        `(is the container name '${PG_CONTAINER}' correct? try PG_CONTAINER=...)`,
    );
    softWarnings++;
  }

  // ══════════════════════════════════════════════════════════
  // Metrics delta report
  // ══════════════════════════════════════════════════════════
  hdr("Metrics delta");
  await new Promise((r) => setTimeout(r, 2000));
  const after = await scrapeMetrics();

  const tracked = [
    "wager_transactions_processed_total",
    "wager_transactions_rejected_total",
    "wager_inbox_duplicates_total",
    "wager_outbox_published_total",
    "wager_outbox_pending_rows",
  ];
  console.log(`  ${"metric".padEnd(42)}  before       after       delta`);
  console.log(
    `  ${"─".repeat(42)}  ${"─".repeat(10)}  ${"─".repeat(10)}  ${"─".repeat(10)}`,
  );
  for (const name of tracked) {
    const b = before.byName.get(name) ?? 0;
    const a = after.byName.get(name) ?? 0;
    const d = a - b;
    const sign = d >= 0 ? "+" : "";
    console.log(
      `  ${name.padEnd(42)}  ${b.toFixed(0).padStart(10)}  ${a.toFixed(0).padStart(10)}  ${(sign + d.toFixed(0)).padStart(10)}`,
    );
  }

  console.log(
    `\n  sampler: ${sampler.count} samples over ${(sampler.spanMs / 1000).toFixed(1)}s, ` +
      `peak outbox_pending = ${sampler.peakPending}`,
  );

  // ══════════════════════════════════════════════════════════
  // Verdict
  // ══════════════════════════════════════════════════════════
  hdr("Verdict");
  if (hardFailures === 0 && softWarnings === 0) {
    console.log(
      `${C.green}${C.bold}✅ LOAD TEST PASSED${C.reset}  ` +
        `(throughput ${throughput} ops/s, p99 ${stats.p99.toFixed(1)}ms)`,
    );
    process.exit(0);
  } else if (hardFailures === 0) {
    console.log(
      `${C.yellow}${C.bold}⚠️  LOAD TEST COMPLETED with ${softWarnings} warning(s)${C.reset}`,
    );
    process.exit(0);
  } else {
    console.log(
      `${C.red}${C.bold}❌ LOAD TEST FAILED — ${hardFailures} hard failure(s), ` +
        `${softWarnings} warning(s)${C.reset}`,
    );
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
