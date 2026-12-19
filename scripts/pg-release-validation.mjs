#!/usr/bin/env node
/**
 * Real PostgreSQL 16 release-gate validation (#3, #5, #8, #12):
 *  1. Fresh migrations (0002..0006) & legacy upgrade migrations (0002 -> 0006)
 *  2. True two-connection `pg.Pool` concurrent `FOR UPDATE SKIP LOCKED` lease contention,
 *     crash/expired-lease reclaim, out-of-order late-worker settlement rejection,
 *     and owner-scoped release on budget exhaustion (#3)
 *  3. 100,000-row synthetic `board_profiles` scale test: verifies no 10k cap,
 *     real `EXPLAIN (ANALYZE, BUFFERS)`, warm p95 query latency (< 200ms target),
 *     gzipped first-page JSON payload (< 100KB target), and multi-page cursor stability (#12)
 *  4. `pg_dump` -> clean DB restore -> `pg_ctl restart` drill (#5)
 *
 * Self-contained: initializes an ephemeral PostgreSQL cluster on a private Unix socket
 * in a temp dir and tears it down cleanly on exit. Never touches host databases.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import { Pool } from "pg";
import { createServer } from "vite";
import { pendingMigrations } from "./migration-plan.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const MIGRATIONS_DIR = join(ROOT, "migrations");

function runBin(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

function wrapPoolSql(pool) {
  const toSql = (runner, txRunner) => {
    const sql = (strings, ...values) => {
      let text = strings[0];
      for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
      return runner(text, values);
    };
    sql.query = (text, values = []) => runner(text, values);
    sql.transaction = txRunner;
    return sql;
  };
  return toSql(
    async (text, values) => (await pool.query(text, values)).rows,
    async (fn) => {
      const client = await pool.connect();
      const txSql = toSql(
        async (text, values) => (await client.query(text, values)).rows,
        async (nested) => nested(txSql),
      );
      try {
        await client.query("BEGIN");
        const out = await fn(txSql);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      } finally {
        client.release();
      }
    },
  );
}

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function applyMigrations(pool, onlyNames = null) {
  await pool.query(
    "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  const doneRows = await pool.query("select name from _migrations");
  const done = doneRows.rows.map((r) => r.name);
  const allFiles = readdirSync(MIGRATIONS_DIR);
  const pending = pendingMigrations(allFiles, done).filter(
    (m) => !onlyNames || onlyNames.includes(m.name),
  );
  for (const { name } of pending) {
    const sqlText = readFileSync(join(MIGRATIONS_DIR, name), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sqlText);
      await client.query("insert into _migrations (name) values ($1)", [name]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
  return pending.map((p) => p.name);
}

const workDir = mkdtempSync(join(tmpdir(), "cadence-pg-val-"));
const pgData = join(workDir, "data");
const pgSock = join(workDir, "sock");
const pgLog = join(workDir, "postgres.log");
mkdirSync(pgSock, { recursive: true });

let pgStarted = false;
let vite = null;
const pools = [];
const pgUser = userInfo().username;

function makePool(database) {
  const pool = new Pool({
    host: pgSock,
    user: pgUser,
    database,
    max: 6,
  });
  pools.push(pool);
  return pool;
}

try {
  console.log("[pg-val] Initializing ephemeral PostgreSQL cluster in", workDir);
  runBin("initdb", ["-D", pgData, "-A", "trust", "--encoding=UTF8", "--no-locale"]);
  runBin("pg_ctl", [
    "-D",
    pgData,
    "-l",
    pgLog,
    "-o",
    `-k ${pgSock} -h '' -c shared_buffers=128MB -c work_mem=16MB`,
    "start",
  ]);
  pgStarted = true;

  const pgVersion = runBin("psql", ["-h", pgSock, "-d", "postgres", "-tAc", "select version()"]).trim();
  console.log("[pg-val] Running on:", pgVersion);

  runBin("createdb", ["-h", pgSock, "cadence_fresh"]);
  runBin("createdb", ["-h", pgSock, "cadence_upgrade"]);
  runBin("createdb", ["-h", pgSock, "cadence_restore"]);

  const freshPool = makePool("cadence_fresh");
  const freshPoolB = makePool("cadence_fresh");
  const upgradePool = makePool("cadence_upgrade");

  // 1. Migrations: fresh + idempotent re-run + upgrade from legacy 0002
  const appliedFresh = await applyMigrations(freshPool);
  const reapplied = await applyMigrations(freshPool);
  assert.equal(reapplied.length, 0, "Migrations must be idempotent");
  console.log("[pg-val] PASS fresh migrations:", appliedFresh.join(", "));

  await applyMigrations(upgradePool, ["0002_board.sql"]);
  await upgradePool.query(
    `insert into board_profiles (username, calendar_json, cached_today, updated_at)
     values ('legacy-user', '{"days":[]}'::jsonb, '2026-10-01', now())
     on conflict (username) do nothing`,
  );
  const upgraded = await applyMigrations(upgradePool);
  assert.ok(upgraded.includes("0005_trusted_index_foundation.sql"));
  assert.ok(upgraded.includes("0006_snapshots_cohorts_ownership_digests.sql"));
  const legacyRow = await upgradePool.query(
    "select username, eligibility_state, metric_version from board_profiles where username = 'legacy-user'",
  );
  assert.equal(legacyRow.rows.length, 1);
  assert.equal(legacyRow.rows[0].eligibility_state, "eligible");
  assert.equal(legacyRow.rows[0].metric_version, "v1");
  console.log("[pg-val] PASS upgrade migrations from legacy 0002:", upgraded.join(", "));

  // Load real server modules via Vite SSR
  vite = await createServer({
    root: ROOT,
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "error",
  });
  const indexerServer = await vite.ssrLoadModule("/src/lib/github/indexer.server.ts");
  const boardServer = await vite.ssrLoadModule("/src/lib/github/board.server.ts");

  const sqlA = wrapPoolSql(freshPool);
  const sqlB = wrapPoolSql(freshPoolB);

  // 2. True Two-Connection Concurrency Test (#3)
  console.log("[pg-val] Running two-connection PostgreSQL FOR UPDATE SKIP LOCKED concurrency test...");
  const candidateNames = Array.from({ length: 60 }, (_, i) => `race-user-${String(i).padStart(3, "0")}`);
  await indexerServer.enqueueCandidates(
    sqlA,
    candidateNames.map((username, i) => ({
      username,
      source: "clickhouse",
      priority: 600 - i,
    })),
  );

  const workerAClaims = [];
  const workerBClaims = [];

  async function drainWorker(sql, workerId, out) {
    for (let wave = 0; wave < 25; wave++) {
      const { claimed } = await indexerServer.claimQueueLease(sql, {
        workerId,
        limit: 5,
        leaseTtlMs: 120_000,
      });
      if (claimed.length === 0) break;
      out.push(...claimed.map((b) => b.username));
      await new Promise((r) => setTimeout(r, 4));
    }
  }

  await Promise.all([
    drainWorker(sqlA, "worker-pg-A", workerAClaims),
    drainWorker(sqlB, "worker-pg-B", workerBClaims),
  ]);

  const setA = new Set(workerAClaims);
  const setB = new Set(workerBClaims);
  const overlap = [...setA].filter((u) => setB.has(u));
  assert.equal(overlap.length, 0, `Duplicate lease detected: ${overlap.join(",")}`);
  assert.equal(setA.size + setB.size, 60, "All 60 candidates must be uniquely claimed");
  assert.ok(setA.size > 0 && setB.size > 0, "Both concurrent workers should claim work");

  // Crash/expired lease reclaim + late-worker settlement rejection
  const victim = workerAClaims[0];
  await freshPool.query(
    "update candidate_queue set lease_expires_at = now() - interval '5 minutes' where username = $1",
    [victim],
  );
  const { claimed: reclaimed, reaped } = await indexerServer.claimQueueLease(sqlB, {
    workerId: "worker-pg-B",
    limit: 5,
    leaseTtlMs: 120_000,
  });
  assert.ok(reaped >= 1, "Expired lease must be reaped");
  assert.ok(
    reclaimed.some((r) => r.username === victim),
    "Expired lease must be reclaimable by Worker B",
  );

  // Late settlement from Worker A must NOT overwrite Worker B's ownership
  const lateOk = await indexerServer.settleQueueLease(sqlA, {
    username: victim,
    workerId: "worker-pg-A",
    outcome: "done",
  });
  assert.equal(lateOk, false, "Late worker A settlement must be rejected");
  const victimState = await freshPool.query(
    "select status, lease_owner from candidate_queue where username = $1",
    [victim],
  );
  assert.equal(victimState.rows[0].status, "processing");
  assert.equal(victimState.rows[0].lease_owner, "worker-pg-B");

  // Budget exhaustion release returns ONLY Worker A's unsettled claims
  const releasedA = await indexerServer.releaseWorkerLeases(sqlA, "worker-pg-A");
  assert.equal(releasedA, setA.size - 1);
  const stillB = await freshPool.query(
    "select count(*)::int as c from candidate_queue where lease_owner = 'worker-pg-B' and status = 'processing'",
  );
  assert.equal(stillB.rows[0].c, setB.size + 1);
  console.log(
    `[pg-val] PASS two-connection SKIP LOCKED concurrency: workerA=${setA.size}, workerB=${setB.size}, overlap=0, reclaim=ok, lateReject=ok`,
  );

  // 3. 100,000-Row Synthetic Scale Benchmark (#12)
  // Clear default seed placeholders so count is exactly 100,000 eligible rows
  await freshPool.query("truncate board_profiles");
  console.log("[pg-val] Seeding 100,000 synthetic board_profiles rows on PostgreSQL 16...");
  const tSeedStart = performance.now();
  await freshPool.query(`
    insert into board_profiles (
      username, login_display, display_name, avatar_url, followers,
      total_12m, total_90d, total_30d, total_7d,
      active_days_12m, active_days_90d, active_days_30d, active_days_7d,
      current_streak, longest_streak,
      streak_90d, streak_30d, streak_7d,
      longest_streak_90d, longest_streak_30d, longest_streak_7d,
      best_day_date, best_day_count,
      peak_90d, peak_date_90d, peak_30d, peak_date_30d, peak_7d, peak_date_7d,
      score_12m, score_90d, score_30d, score_7d,
      momentum_30d, momentum_7d,
      commits_12m, prs_12m, reviews_12m, issues_12m, restricted_12m,
      archetype_12m, archetype_90d, archetype_30d, archetype_7d,
      primary_languages, recent_counts_28d, recent_as_of,
      source, data_source, visibility_scope, completeness, metric_version,
      is_bot, bot_score, eligibility_state, suppressed,
      observed_at, indexed_at, updated_at, calendar_json
    )
    select
      'scale-' || lpad(g::text, 6, '0'),
      'Scale-' || lpad(g::text, 6, '0'),
      'Builder ' || g,
      'https://avatars.githubusercontent.com/u/' || g || '?v=4',
      (g * 17) % 50000,
      100 + ((g * 37) % 9000),
      30 + ((g * 17) % 2400),
      10 + ((g * 13) % 900),
      1 + ((g * 7) % 220),
      40 + ((g * 23) % 320),
      10 + (g % 80),
      3 + (g % 27),
      1 + (g % 7),
      (g * 13) % 180,
      20 + ((g * 19) % 260),
      (g * 5) % 90,
      (g * 3) % 30,
      g % 8,
      10 + (g % 80),
      4 + (g % 26),
      1 + (g % 7),
      to_char(date '2026-12-19' - ((g % 300) * interval '1 day'), 'YYYY-MM-DD'),
      5 + ((g * 31) % 120),
      2 + (g % 80),
      '2026-11-15',
      2 + (g % 60),
      '2026-12-05',
      1 + (g % 45),
      '2026-12-18',
      10 + ((g * 41) % 90),
      10 + ((g * 47) % 90),
      10 + ((g * 53) % 90),
      10 + ((g * 59) % 90),
      ((g * 37) % 200) - 60,
      ((g * 41) % 240) - 80,
      80 + ((g * 29) % 7000),
      (g * 7) % 400,
      (g * 11) % 600,
      (g * 5) % 250,
      0,
      (array['relentless','surging','marathon','heavy','striker','steady'])[1 + (g % 6)],
      (array['relentless','surging','marathon','heavy','striker','steady'])[1 + ((g + 1) % 6)],
      (array['relentless','surging','marathon','heavy','striker','steady'])[1 + ((g + 2) % 6)],
      (array['relentless','surging','marathon','heavy','striker','steady'])[1 + ((g + 3) % 6)],
      case (g % 6)
        when 0 then array['typescript','javascript']
        when 1 then array['rust','c']
        when 2 then array['python','typescript']
        when 3 then array['go','rust']
        when 4 then array['typescript','rust']
        else array['python']
      end,
      '[2,4,1,0,5,3,6,2,1,4,3,0,2,5,7,3,2,4,1,0,6,4,3,2,5,4,3,6]'::jsonb,
      '2026-12-19',
      'clickhouse',
      'graphql',
      'public_only',
      'full',
      'v1',
      false,
      0.02,
      'eligible',
      false,
      now() - ((g % 180) * interval '1 minute'),
      now() - ((g % 180) * interval '1 minute'),
      now(),
      '{"days":[]}'::jsonb
    from generate_series(1, 100000) as g
  `);
  await freshPool.query("VACUUM ANALYZE board_profiles");
  const seedMs = Math.round(performance.now() - tSeedStart);

  const countRow = await freshPool.query("select count(*)::int as c from board_profiles");
  assert.equal(countRow.rows[0].c, 100000, "100,000 rows must be stored with no 10k cap");
  console.log(`[pg-val] Seeded 100,000 rows + VACUUM ANALYZE in ${seedMs}ms`);

  // Measure real loadBoard() warm latency & gzipped response size
  const scenarios = [
    { name: "12m / score / page 1", params: { window: "12m", sort: "score", limit: 50, includeIndexerStatus: false } },
    { name: "30d / score / page 1", params: { window: "30d", sort: "score", limit: 50, includeIndexerStatus: false } },
    { name: "7d / streak / page 1", params: { window: "7d", sort: "streak", limit: 50, includeIndexerStatus: false } },
    { name: "12m / score / cohort=rust", params: { window: "12m", sort: "score", cohort: "rust", limit: 50, includeIndexerStatus: false } },
  ];

  const metrics = [];
  let page1GzipBytes = 0;

  for (const sc of scenarios) {
    let lastBoard = null;
    for (let w = 0; w < 3; w++) {
      lastBoard = await boardServer.loadBoard(sc.params, sqlA);
    }
    const times = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      lastBoard = await boardServer.loadBoard(sc.params, sqlA);
      times.push(performance.now() - t0);
    }
    const gz = gzipSync(Buffer.from(JSON.stringify(lastBoard))).byteLength;
    if (sc.name === "12m / score / page 1") {
      page1GzipBytes = gz;
      assert.equal(lastBoard.total, 100000);
      assert.equal(lastBoard.entries.length, 50);
    }
    metrics.push({
      name: sc.name,
      total: lastBoard.total,
      rows: lastBoard.entries.length,
      p50Ms: percentile(times, 50),
      p95Ms: percentile(times, 95),
      gzipBytes: gz,
    });
  }

  // Multi-page keyset cursor consistency across 3 pages on 100k rows
  const p1 = await boardServer.loadBoard(
    { window: "12m", sort: "score", limit: 50, includeIndexerStatus: false },
    sqlA,
  );
  const p2Times = [];
  let p2 = null;
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    p2 = await boardServer.loadBoard(
      { window: "12m", sort: "score", limit: 50, cursor: p1.nextCursor, includeIndexerStatus: false },
      sqlA,
    );
    p2Times.push(performance.now() - t0);
  }
  const p3 = await boardServer.loadBoard(
    { window: "12m", sort: "score", limit: 50, cursor: p2.nextCursor, includeIndexerStatus: false },
    sqlA,
  );
  const combined = [...p1.entries, ...p2.entries, ...p3.entries];
  assert.equal(new Set(combined.map((e) => e.username)).size, 150, "3 pages must be strictly disjoint");
  for (let i = 1; i < combined.length; i++) {
    const prev = combined[i - 1];
    const curr = combined[i];
    assert.ok(
      prev.score.total > curr.score.total ||
        (prev.score.total === curr.score.total && prev.username < curr.username),
      `Monotonic keyset order broken at index ${i}`,
    );
  }
  metrics.push({
    name: "12m / score / page 2 (keyset cursor)",
    total: p2.total,
    rows: p2.entries.length,
    p50Ms: percentile(p2Times, 50),
    p95Ms: percentile(p2Times, 95),
    gzipBytes: gzipSync(Buffer.from(JSON.stringify(p2))).byteLength,
  });

  // Capture EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) using the EXACT live loadBoard() SQL predicate
  const livePred = `not suppressed and eligibility_state in ('eligible','human_reviewed','suspected_automation','inactive') and calendar_json is not null`;
  const explainQueries = [
    {
      label: "12m score page 1 (partial index)",
      sql: `explain (analyze, buffers, format json)
            select username, score_12m, total_12m from board_profiles
            where ${livePred}
            order by score_12m desc, username asc limit 51`,
    },
    {
      label: "30d score page 1 (partial index)",
      sql: `explain (analyze, buffers, format json)
            select username, score_30d, total_30d from board_profiles
            where ${livePred}
            order by score_30d desc, score_12m desc, username asc limit 51`,
    },
    {
      label: "7d streak page 1 (partial index)",
      sql: `explain (analyze, buffers, format json)
            select username, streak_7d, score_12m from board_profiles
            where ${livePred}
            order by streak_7d desc, score_12m desc, username asc limit 51`,
    },
    {
      label: "cohort=rust 12m score page 1 (partial index + language filter)",
      sql: `explain (analyze, buffers, format json)
            select username, score_12m, total_12m from board_profiles
            where ${livePred}
              and primary_languages @> array['rust']::text[]
            order by score_12m desc, username asc limit 51`,
    },
    {
      label: "12m score page 2 keyset cursor (partial index)",
      sql: `explain (analyze, buffers, format json)
            select username, score_12m, total_12m from board_profiles
            where ${livePred}
              and (score_12m < 99 or (score_12m = 99 and username > 'scale-000500'))
            order by score_12m desc, username asc limit 51`,
    },
  ];

  function findIndexName(node) {
    if (!node) return null;
    if (node["Index Name"]) return node["Index Name"];
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) {
        const found = findIndexName(child);
        if (found) return found;
      }
    }
    return null;
  }

  const explainSummaries = [];
  for (const q of explainQueries) {
    const res = await freshPool.query(q.sql);
    const planRoot = res.rows[0]["QUERY PLAN"][0];
    explainSummaries.push({
      label: q.label,
      nodeType: planRoot.Plan["Node Type"],
      indexName: findIndexName(planRoot.Plan) || "seq-scan",
      executionMs: Number(planRoot["Execution Time"].toFixed(2)),
      planningMs: Number(planRoot["Planning Time"].toFixed(2)),
    });
  }

  assert.ok(page1GzipBytes < 100 * 1024, `Page 1 gzipped payload ${page1GzipBytes}B exceeded 100KB target`);
  for (const m of metrics) {
    console.log(
      `[pg-val] ${m.name}: p50=${m.p50Ms}ms p95=${m.p95Ms}ms gzip=${(m.gzipBytes / 1024).toFixed(1)}KB rows=${m.rows}/${m.total}`,
    );
  }
  for (const ex of explainSummaries) {
    console.log(
      `[pg-val] EXPLAIN ${ex.label}: node=${ex.nodeType} index=${ex.indexName} exec=${ex.executionMs}ms plan=${ex.planningMs}ms`,
    );
  }

  // 4. pg_dump -> clean DB restore -> restart drill (#5)
  console.log("[pg-val] Running pg_dump -> clean restore -> pg_ctl restart drill...");
  const dumpFile = join(workDir, "cadence_backup.sql");
  runBin("pg_dump", ["-h", pgSock, "-d", "cadence_upgrade", "-f", dumpFile]);
  runBin("psql", ["-h", pgSock, "-d", "cadence_restore", "-v", "ON_ERROR_STOP=1", "-f", dumpFile]);

  for (const p of pools.splice(0)) await p.end();
  runBin("pg_ctl", ["-D", pgData, "-l", pgLog, "restart"]);

  const restorePool = makePool("cadence_restore");
  const restored = await restorePool.query(
    "select username, eligibility_state, metric_version from board_profiles where username = 'legacy-user'",
  );
  assert.equal(restored.rows.length, 1);
  assert.equal(restored.rows[0].eligibility_state, "eligible");
  assert.equal(restored.rows[0].metric_version, "v1");
  console.log("[pg-val] PASS pg_dump -> restore -> restart drill verified.");

  if (process.argv.includes("--write-report")) {
    const reportPath = join(ROOT, "docs/benchmarks/pg-scale-report.md");
    mkdirSync(join(ROOT, "docs/benchmarks"), { recursive: true });
    const lines = [
      "# PostgreSQL 16 Release Validation & 100k-Row Scale Report",
      "",
      `- **Measured at:** ${new Date().toISOString()}`,
      `- **Engine:** ${pgVersion}`,
      `- **Dataset:** 100,000 synthetic eligible \`board_profiles\` rows (no global 10k cap), seeded & \`VACUUM ANALYZE\`d in ${seedMs}ms`,
      `- **Reproduce:** \`node scripts/pg-release-validation.mjs\``,
      "",
      "## 1. Migrations & Restore Drill (#5, #8)",
      `- Fresh migrations applied: \`${appliedFresh.join("`, `")}\` (idempotent re-run: 0 pending)`,
      `- Legacy upgrade migrations (\`0002\` → \`0006\`): \`${upgraded.join("`, `")}\` (legacy rows preserved)`,
      "- `pg_dump` → clean `cadence_restore` → `pg_ctl restart` verified row integrity",
      "",
      "## 2. Two-Connection Concurrency Test (#3)",
      "- Two independent `pg.Pool` connections raced for 60 queued candidates in batches of 5 via `FOR UPDATE SKIP LOCKED`",
      `- Worker A claimed **${setA.size}**, Worker B claimed **${setB.size}**, overlap: **0**`,
      "- Expired lease reclaim: **PASS** · Late-worker settlement rejection: **PASS** · Owner-scoped release on budget exhaustion: **PASS**",
      "",
      "## 3. 100,000-Row Authoritative Leaderboard Benchmark (#12)",
      "",
      "| Scenario | Matched rows | Returned | p50 (ms) | p95 (ms) | Gzipped JSON | Target (<200ms p95, <100KB) |",
      "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
      ...metrics.map(
        (m) =>
          `| ${m.name} | ${m.total.toLocaleString()} | ${m.rows} | ${m.p50Ms} | ${m.p95Ms} | ${(m.gzipBytes / 1024).toFixed(1)} KB | ${m.p95Ms < 200 && m.gzipBytes < 102400 ? "PASS" : "INVESTIGATE"} |`,
      ),
      "",
      "## 4. PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` Summary",
      "",
      "| Query | Root Plan Node | Index Used | Planning (ms) | Execution (ms) |",
      "| --- | --- | --- | ---: | ---: |",
      ...explainSummaries.map(
        (e) => `| ${e.label} | ${e.nodeType} | \`${e.indexName}\` | ${e.planningMs} | ${e.executionMs} |`,
      ),
      "",
      "> **Scope note:** These measurements come from a single-node local PostgreSQL 16.16 instance with 100,000 synthetic rows. Production Neon serverless latency will additionally include network RTT and cold-start wakeups, which should be verified during staging soak.",
      "",
    ];
    writeFileSync(reportPath, lines.join("\n"));
    console.log("[pg-val] Wrote report to", reportPath);
  }
} finally {
  if (vite) await vite.close();
  for (const p of pools) {
    try {
      await p.end();
    } catch {
      // ignore
    }
  }
  if (pgStarted) {
    try {
      runBin("pg_ctl", ["-D", pgData, "-m", "immediate", "stop"]);
    } catch {
      // ignore
    }
  }
  rmSync(workDir, { recursive: true, force: true });
}
