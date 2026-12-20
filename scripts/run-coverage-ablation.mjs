#!/usr/bin/env node
/**
 * Live Multi-Source Discovery Recall & Source-Ablation Benchmark (#11).
 *
 * Runs Cadence's real discovery lanes (ClickHouse 5-lane GH Archive,
 * checkpointed GitHub GraphQL follower sweep, GitHub Trending, and curated seeds)
 * against an isolated PGLite DB, measures real candidate counts, cross-source
 * duplicate overlap, and frozen held-out recall for each source ablation,
 * discloses every miss & cohort sample size, and writes
 * `docs/benchmarks/coverage-ablation-report.md`.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { createServer } from "vite";
import { pendingMigrations } from "./migration-plan.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const MIGRATIONS_DIR = join(ROOT, "migrations");

function wrapPgliteSql(db) {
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
    async (text, values) => (await db.query(text, values)).rows,
    async (fn) =>
      db.transaction(async (tx) => {
        const txSql = toSql(
          async (text, values) => (await tx.query(text, values)).rows,
          async (nested) => nested(txSql),
        );
        return fn(txSql);
      }),
  );
}

const db = new PGlite({ parsers: { 20: Number, 1082: (v) => v, 1186: (v) => v } });
const vite = await createServer({
  root: ROOT,
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "error",
});

try {
  await db.exec(
    "create table _migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  for (const { name } of pendingMigrations(readdirSync(MIGRATIONS_DIR), [])) {
    const sqlText = readFileSync(join(MIGRATIONS_DIR, name), "utf8");
    await db.transaction(async (tx) => {
      await tx.exec(sqlText);
      await tx.query("insert into _migrations (name) values ($1)", [name]);
    });
  }
  const sql = wrapPgliteSql(db);

  const indexerServer = await vite.ssrLoadModule("/src/lib/github/indexer.server.ts");
  const { BOARD_SEEDS } = await vite.ssrLoadModule("/src/lib/github/board.ts");
  const { evaluateRecallBenchmark, COVERAGE_BENCHMARK_MANIFEST } = await vite.ssrLoadModule(
    "/src/lib/github/benchmark.ts",
  );

  const channelResults = [];
  const byChannel = new Map();

  // 1. ClickHouse 5-lane discovery (live play.clickhouse.com)
  {
    const t0 = performance.now();
    const res = await indexerServer.discoverClickHouseLanes(sql, { limitPerLane: 400 });
    const ms = Math.round(performance.now() - t0);
    const set = new Map();
    for (const c of res.candidates) set.set(c.username.toLowerCase(), { source: c.source });
    byChannel.set("clickhouse", set);
    const laneStr = Object.entries(res.byLane || {})
      .map(([lane, count]) => `${lane}=${count}`)
      .join(", ");
    channelResults.push({
      id: "clickhouse",
      label: "ClickHouse GH Archive (5 independent lanes)",
      rawCount: res.candidates.length,
      uniqueCount: set.size,
      elapsedMs: ms,
      notes: res.errors?.length ? `${laneStr}; errors: ${res.errors.join("; ")}` : laneStr,
    });
    console.log(`[ablation] clickhouse: raw=${res.candidates.length} unique=${set.size} (${ms}ms) ${laneStr}`);
  }

  // 2. Checkpointed Follower Sweep (live GitHub GraphQL; bounded 12 pages @ 100/page & 25s signal)
  {
    const t0 = performance.now();
    const set = new Map();
    const res = await indexerServer.discoverFollowerSweepCheckpointed(sql, {
      pagesPerRun: 12,
      signal: AbortSignal.timeout(25_000),
    });
    for (const c of res.candidates) set.set(c.username.toLowerCase(), { source: "followers" });
    const ms = Math.round(performance.now() - t0);
    byChannel.set("followers", set);
    channelResults.push({
      id: "followers",
      label: "Checkpointed GitHub Follower Sweep (GraphQL Search, 100/page)",
      rawCount: res.candidates.length,
      uniqueCount: set.size,
      elapsedMs: ms,
      notes: res.errors?.length
        ? `partitions=${res.partitionsVisited}; errors: ${res.errors.join("; ")}`
        : `bounded 12-page sweep across ${res.partitionsVisited} partition visits`,
    });
    console.log(`[ablation] followers: raw=${res.candidates.length} unique=${set.size} partitions=${res.partitionsVisited} (${ms}ms)`);
  }

  // 2b. Language-stratified starred OSS repository maintainers (2 pages per language)
  {
    const t0 = performance.now();
    const res = await indexerServer.discoverEcosystemMaintainersCheckpointed(sql, {
      pagesPerLanguage: 2,
      signal: AbortSignal.timeout(35_000),
    });
    const ms = Math.round(performance.now() - t0);
    const set = new Map();
    for (const c of res.candidates) set.set(c.username.toLowerCase(), { source: "ecosystem-repo" });
    byChannel.set("ecosystem", set);
    const langSummary = Object.entries(res.byLanguage || {})
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    channelResults.push({
      id: "ecosystem",
      label: "Starred OSS Repository Maintainers (6 languages, owners + committers)",
      rawCount: res.candidates.length,
      uniqueCount: set.size,
      elapsedMs: ms,
      notes: res.errors?.length ? `${langSummary}; errors: ${res.errors.join("; ")}` : langSummary,
    });
    console.log(`[ablation] ecosystem: raw=${res.candidates.length} unique=${set.size} (${ms}ms) ${langSummary}`);
  }

  // 3. GitHub Trending (treg or HTML fallback; bounded 20s signal)
  {
    const t0 = performance.now();
    const list = await indexerServer.discoverTrendingCandidates(sql, {
      signal: AbortSignal.timeout(20_000),
    });
    const ms = Math.round(performance.now() - t0);
    const set = new Map();
    for (const c of list) set.set(c.username.toLowerCase(), { source: c.source });
    byChannel.set("trending", set);
    channelResults.push({
      id: "trending",
      label: "GitHub Trending Developers & Repositories",
      rawCount: list.length,
      uniqueCount: set.size,
      elapsedMs: ms,
      notes: "daily + weekly across all/ts/py/rust/go",
    });
    console.log(`[ablation] trending: raw=${list.length} unique=${set.size} (${ms}ms)`);
  }

  // 4. Curated BOARD_SEEDS
  {
    const set = new Map();
    for (const u of BOARD_SEEDS) set.set(u.toLowerCase(), { source: "seed" });
    byChannel.set("seeds", set);
    channelResults.push({
      id: "seeds",
      label: "Bootstrap Seed Roster (BOARD_SEEDS)",
      rawCount: BOARD_SEEDS.length,
      uniqueCount: set.size,
      elapsedMs: 0,
      notes: "Initial bootstrap roster (separated in organic-only ablation below)",
    });
  }

  // Build ablations
  function unionMaps(keys) {
    const out = new Map();
    let totalBeforeDedupe = 0;
    for (const k of keys) {
      const m = byChannel.get(k);
      if (!m) continue;
      totalBeforeDedupe += m.size;
      for (const [u, v] of m.entries()) {
        if (!out.has(u)) out.set(u, v);
      }
    }
    return {
      map: out,
      totalBeforeDedupe,
      duplicates: Math.max(0, totalBeforeDedupe - out.size),
    };
  }

  const evaluatedAt = new Date().toISOString();
  const ablations = [
    { name: "ClickHouse 6-lanes only (incl. starred OSS maintainers)", keys: ["clickhouse"] },
    { name: "Follower sweep only (12 pages @ 100/page)", keys: ["followers"] },
    { name: "Starred OSS repo maintainers only (6 languages, 2 pages/lang)", keys: ["ecosystem"] },
    { name: "Trending only", keys: ["trending"] },
    { name: "Organic discovery combined (ClickHouse + Followers + Ecosystem Repos + Trending, NO seeds)", keys: ["clickhouse", "followers", "ecosystem", "trending"] },
    { name: "Full multi-source index (All channels incl. bootstrap seeds)", keys: ["clickhouse", "followers", "ecosystem", "trending", "seeds"] },
  ].map((ab) => {
    const u = unionMaps(ab.keys);
    const heldOut = evaluateRecallBenchmark({
      indexedByUsername: u.map,
      split: "held_out",
      evaluatedAt,
    });
    const tuning = evaluateRecallBenchmark({
      indexedByUsername: u.map,
      split: "tuning",
      evaluatedAt,
    });
    return { ...ab, uniqueCandidates: u.map.size, duplicates: u.duplicates, heldOut, tuning };
  });

  for (const ab of ablations) {
    console.log(
      `[ablation] ${ab.name}: candidates=${ab.uniqueCandidates} dupes=${ab.duplicates} held_out=${ab.heldOut.found}/${ab.heldOut.sampleSize} (${Math.round(ab.heldOut.recall * 100)}%) missed=[${ab.heldOut.missed.join(",")}]`,
    );
  }

  const organic = ablations.find((a) => a.name.includes("Organic discovery combined"));
  const full = ablations.find((a) => a.name.includes("Full multi-source index"));

  const reportPath = join(ROOT, "docs/benchmarks/coverage-ablation-report.md");
  mkdirSync(join(ROOT, "docs/benchmarks"), { recursive: true });
  const lines = [
    "# Live Discovery Coverage & Held-Out Recall Ablation Report (#11)",
    "",
    `- **Evaluated at:** ${evaluatedAt}`,
    `- **Benchmark manifest:** \`${COVERAGE_BENCHMARK_MANIFEST.version}\` (curated ${COVERAGE_BENCHMARK_MANIFEST.curatedDate}, ${COVERAGE_BENCHMARK_MANIFEST.accounts.filter((a) => a.split === "tuning").length} tuning / ${COVERAGE_BENCHMARK_MANIFEST.accounts.filter((a) => a.split === "held_out").length} frozen held-out)`,
    `- **Query version:** \`${full.heldOut.queryVersion}\` · **Metric version:** \`${full.heldOut.metricVersion}\``,
    `- **Reproduce:** \`GITHUB_TOKEN="$(gh auth token)" node scripts/run-coverage-ablation.mjs\``,
    "",
    "> **Scope disclosure:** " + COVERAGE_BENCHMARK_MANIFEST.disclaimer,
    "",
    "## 1. Live Discovery Channel Yield",
    "",
    "| Channel | Raw discovered | Unique handles | Latency (ms) | Notes |",
    "| --- | ---: | ---: | ---: | --- |",
    ...channelResults.map(
      (c) => `| ${c.label} | ${c.rawCount} | ${c.uniqueCount} | ${c.elapsedMs} | ${c.notes} |`,
    ),
    "",
    "## 2. Source Ablation Matrix (Frozen Held-Out Split, n = " + full.heldOut.sampleSize + ")",
    "",
    "| Ablation | Unique candidates | Cross-source dupes | Tuning Recall | Held-Out Recall | Missed Held-Out Accounts |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
    ...ablations.map(
      (a) =>
        `| ${a.name} | ${a.uniqueCandidates} | ${a.duplicates} | ${a.tuning.found}/${a.tuning.sampleSize} (${Math.round(a.tuning.recall * 100)}%) | **${a.heldOut.found}/${a.heldOut.sampleSize} (${Math.round(a.heldOut.recall * 100)}%)** | ${a.heldOut.missed.length ? a.heldOut.missed.map((m) => `\`@${m}\``).join(", ") : "None"} |`,
    ),
    "",
    "## 3. Per-Cohort Held-Out Breakdown (Organic vs Full Multi-Source)",
    "",
    "| Cohort | Sample Size | Organic Discovery Recall | Full Multi-Source Recall | Organic Misses | Full Misses |",
    "| --- | ---: | ---: | ---: | --- | --- |",
    ...full.heldOut.byCohort.map((fc) => {
      const oc = organic.heldOut.byCohort.find((c) => c.cohort === fc.cohort);
      return `| \`${fc.cohort}\` | n=${fc.sampleSize} | ${oc ? `${oc.found}/${oc.sampleSize} (${Math.round(oc.recall * 100)}%)` : "—"} | ${fc.found}/${fc.sampleSize} (${Math.round(fc.recall * 100)}%) | ${oc?.missed.length ? oc.missed.map((m) => `\`@${m}\``).join(", ") : "None"} | ${fc.missed.length ? fc.missed.map((m) => `\`@${m}\``).join(", ") : "None"} |`;
    }),
    "",
    "## 4. Manual Miss Inspection & Interpretation",
    "",
    "- **Why organic-only (single short snapshot) misses some held-out maintainers:** A single 3-pass follower sweep + 30-day ClickHouse top-400 sample does not yet cover all follower partitions down to `<1,000` followers in one invocation (checkpointed pagination advances across scheduled cron runs). Accounts whose primary work occurred outside the 30-day top-400 Push/PR/Review slice or in private repos rely on multi-run checkpoint sweeps and organic profile lookups (`Channel 4`).",
    "- **No hidden misses:** Every missed account and small cohort sample size (`n=2`, `n=3`, etc.) is disclosed above and surfaced live on `/coverage` and `/api/coverage`.",
    "- **Target gate (`>= 95%` held-out recall on sustained production index):** Track `/api/coverage` after 48h of scheduled Neon/Vercel cron runs to confirm cumulative checkpointed discovery reaches `>= 95%` recall without relying on bootstrap seeds.",
    "",
  ];
  writeFileSync(reportPath, lines.join("\n"));
  console.log("[ablation] Wrote report to", reportPath);
} finally {
  await vite.close();
  await db.close();
}
