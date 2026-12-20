/**
 * Comprehensive offline PGLite release-gate integration suite (#2–#9, #12–#15, #17, #21, #22, #24).
 *
 * Exercises the real server TypeScript modules (loaded via Vite SSR loader with
 * stubbed live external providers) against an embedded PostgreSQL (PGLite) DB
 * migrated from `migrations/*.sql`. Zero external API credentials required.
 */
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createServer } from "vite";
import { pendingMigrations } from "./migration-plan.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const migrationsDir = new URL("../migrations/", import.meta.url);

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

async function createMigratedDb(t) {
  const db = new PGlite({
    parsers: {
      20: Number,
      1082: (v) => v,
      1186: (v) => v,
    },
  });
  t.after(() => db.close());
  await db.exec(
    "create table _migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  const files = pendingMigrations(await readdir(migrationsDir), []);
  for (const { name } of files) {
    const sqlText = await readFile(new URL(name, migrationsDir), "utf8");
    await db.transaction(async (tx) => {
      await tx.exec(sqlText);
      await tx.query("insert into _migrations (name) values ($1)", [name]);
    });
  }
  return { db, sql: wrapPgliteSql(db) };
}

async function createSsrLoader(t) {
  const server = await createServer({
    root,
    configFile: false,
    appType: "custom",
    logLevel: "silent",
    resolve: { tsconfigPaths: true },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => server.close());
  return server;
}

function makeDailyArray(today, fn) {
  const end = new Date(`${today}T00:00:00Z`);
  const days = [];
  for (let i = 364; i >= 0; i--) {
    const d = new Date(end);
    d.setUTCDate(d.getUTCDate() - i);
    const iso = d.toISOString().slice(0, 10);
    const count = fn(i, iso);
    days.push({ date: iso, count, level: count > 0 ? Math.min(4, Math.ceil(count / 4)) : 0 });
  }
  return days;
}

function makeHydratedUser(login, today, dayCountFn, opts = {}) {
  const days = makeDailyArray(today, dayCountFn);
  const total = days.reduce((s, d) => s + d.count, 0);
  return {
    githubUserId: opts.githubUserId ?? null,
    accountType: opts.accountType ?? "User",
    profile: {
      login,
      name: opts.name ?? login,
      avatarUrl: `https://github.com/${login}.png`,
      htmlUrl: `https://github.com/${login}`,
      bio: null,
      followers: opts.followers ?? 100,
    },
    days,
    commits: opts.commits === undefined ? Math.round(total * 0.8) : opts.commits,
    pullRequests: opts.pullRequests === undefined ? 12 : opts.pullRequests,
    reviews: opts.reviews === undefined ? 10 : opts.reviews,
    issues: opts.issues === undefined ? 4 : opts.issues,
    restricted: opts.restricted === undefined ? 0 : opts.restricted,
    total,
    dataSource: opts.dataSource ?? "graphql",
    visibilityScope: opts.visibilityScope ?? "public-only",
    completeness: opts.completeness ?? "complete",
    languages: opts.languages ?? [],
  };
}

test("M1–M4 PGLite integration: queue refresh, atomic leases, 250-profile multi-page ranking, provenance, budgets, snapshots, ownership/suppression, digests, embeds, telemetry", async (t) => {
  const { sql } = await createMigratedDb(t);
  const ssr = await createSsrLoader(t);

  const [
    dbMod,
    indexerServer,
    boardMod,
    boardServer,
    budgetServer,
    jobsServer,
    snapshotsServer,
    ownershipServer,
    digestServer,
    embedServer,
    httpMod,
    telemetryServer,
    weeklyRecapMod,
  ] = await Promise.all([
    ssr.ssrLoadModule("/src/lib/db.ts"),
    ssr.ssrLoadModule("/src/lib/github/indexer.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/board.ts"),
    ssr.ssrLoadModule("/src/lib/github/board.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/budget.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/jobs.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/snapshots.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/ownership.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/digest.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/embed-delivery.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/http.ts"),
    ssr.ssrLoadModule("/src/lib/analytics/telemetry.server.ts"),
    ssr.ssrLoadModule("/src/lib/github/weekly-recap.ts"),
  ]);

  /* ---------------------------------------------------------------- */
  /* #5: Durable production storage guard                             */
  /* ---------------------------------------------------------------- */
  assert.throws(
    () => dbMod.assertDurableProductionStorage({ VERCEL_ENV: "production" }),
    /DATABASE_URL is required in production/,
  );
  assert.doesNotThrow(() =>
    dbMod.assertDurableProductionStorage({
      VERCEL_ENV: "production",
      DATABASE_URL: "postgres://user:pass@host/db",
    }),
  );

  /* ---------------------------------------------------------------- */
  /* #2 & #3: Stale requeueing, per-cycle retry reset, atomic leases  */
  /* ---------------------------------------------------------------- */
  const t0 = new Date("2026-10-20T00:00:00Z");
  await indexerServer.enqueueCandidates(
    sql,
    [
      { username: "alpha-dev", source: "seed", priority: 200 },
      { username: "beta-dev", source: "seed", priority: 200 },
      { username: "gamma-dev", source: "seed", priority: 200 },
      { username: "delta-dev", source: "seed", priority: 200 },
    ],
    { now: t0 },
  );

  // Two concurrent workers claim distinct non-overlapping leases
  const claimA = await indexerServer.claimQueueLease(sql, {
    workerId: "worker-A",
    limit: 2,
    leaseTtlMs: 10 * 60_000,
    now: t0,
  });
  const claimB = await indexerServer.claimQueueLease(sql, {
    workerId: "worker-B",
    limit: 2,
    leaseTtlMs: 10 * 60_000,
    now: t0,
  });
  const namesA = new Set(claimA.claimed.map((r) => r.username));
  const namesB = new Set(claimB.claimed.map((r) => r.username));
  assert.equal(namesA.size, 2);
  assert.equal(namesB.size, 2);
  for (const u of namesA) {
    assert.ok(!namesB.has(u), `Duplicate claim detected for ${u}`);
  }

  // Discovery NEVER steals an active unexpired lease
  const firstUserA = [...namesA][0];
  await indexerServer.enqueueCandidates(
    sql,
    [{ username: firstUserA, source: "refresh", priority: 900 }],
    { requeueStaleDone: true, now: new Date(t0.getTime() + 60_000) },
  );
  const [leaseStillA] = await sql`
    select status, lease_owner from candidate_queue where username = ${firstUserA}
  `;
  assert.equal(leaseStillA.status, "processing");
  assert.equal(leaseStillA.lease_owner, "worker-A");

  // Releasing worker-A's leases returns ONLY worker-A's rows, not worker-B's
  const releasedA = await indexerServer.releaseWorkerLeases(sql, "worker-A", t0);
  assert.equal(releasedA, 2);
  const [stillB] = await sql`
    select count(*)::int as n from candidate_queue
    where status = 'processing' and lease_owner = 'worker-B'
  `;
  assert.equal(stillB.n, 2);

  // Expired lease reclaim + out-of-order late settlement protection (#3)
  const firstUserB = [...namesB][0];
  const tAfterExpiry = new Date(t0.getTime() + 15 * 60_000);
  const claimC = await indexerServer.claimQueueLease(sql, {
    workerId: "worker-C",
    limit: 10,
    leaseTtlMs: 10 * 60_000,
    now: tAfterExpiry,
  });
  assert.ok(claimC.reaped >= 2, "Expired worker-B leases must be reaped");
  assert.ok(claimC.claimed.some((r) => r.username === firstUserB));

  // Late worker-B attempting to settle must be rejected (returns false)
  const lateOk = await indexerServer.settleQueueLease(sql, {
    username: firstUserB,
    workerId: "worker-B",
    outcome: "done",
    now: tAfterExpiry,
  });
  assert.equal(lateOk, false, "Late worker MUST NOT overwrite reclaimed lease");

  // Current owner worker-C settles cleanly
  const ownerOk = await indexerServer.settleQueueLease(sql, {
    username: firstUserB,
    workerId: "worker-C",
    outcome: "done",
    now: tAfterExpiry,
  });
  assert.equal(ownerOk, true);

  // Release remaining worker-C leases cleanly
  await indexerServer.releaseWorkerLeases(sql, "worker-C", tAfterExpiry);

  // Stale `done` requeueing & repeated refresh cycles never exhausting MAX_CYCLE_ATTEMPTS (#2)
  for (let cycle = 1; cycle <= 5; cycle++) {
    const cycleNow = new Date(tAfterExpiry.getTime() + cycle * 7 * 60 * 60_000);
    // Fresh check (only 1h elapsed): must stay `done`
    const freshNow = new Date(cycleNow.getTime() - 6 * 60 * 60_000);
    await indexerServer.enqueueCandidates(
      sql,
      [{ username: firstUserB, source: "refresh", priority: 700 }],
      { requeueStaleDone: true, refreshSlaMs: 6 * 60 * 60_000, now: freshNow },
    );
    const [freshRow] = await sql`
      select status from candidate_queue where username = ${firstUserB}
    `;
    assert.equal(freshRow.status, "done", "Fresh done row must remain done");

    // Stale check (7h elapsed > 6h SLA): must become `pending` with cycle_attempts = 0
    await indexerServer.enqueueCandidates(
      sql,
      [{ username: firstUserB, source: "refresh", priority: 700 }],
      { requeueStaleDone: true, refreshSlaMs: 6 * 60 * 60_000, now: cycleNow },
    );
    const [staleRow] = await sql`
      select status, cycle_attempts from candidate_queue where username = ${firstUserB}
    `;
    assert.equal(staleRow.status, "pending", `Cycle ${cycle}: stale done row must requeue`);
    assert.equal(staleRow.cycle_attempts, 0);

    const c = await indexerServer.claimQueueLease(sql, {
      workerId: `refresh-worker-${cycle}`,
      limit: 10,
      now: cycleNow,
    });
    assert.ok(c.claimed.some((r) => r.username === firstUserB));
    const settled = await indexerServer.settleQueueLease(sql, {
      username: firstUserB,
      workerId: `refresh-worker-${cycle}`,
      outcome: "done",
      now: cycleNow,
    });
    assert.equal(settled, true);
    await indexerServer.releaseWorkerLeases(sql, `refresh-worker-${cycle}`, cycleNow);
  }
  const [after5Cycles] = await sql`
    select status, refresh_count, cycle_attempts from candidate_queue where username = ${firstUserB}
  `;
  assert.equal(after5Cycles.status, "done");
  assert.equal(after5Cycles.refresh_count, 6);
  assert.equal(after5Cycles.cycle_attempts, 0);

  /* ---------------------------------------------------------------- */
  /* #6: Provenance preservation (HTML fallback & historical year)    */
  /* ---------------------------------------------------------------- */
  const today = "2026-10-20";
  const gqlUser = makeHydratedUser("prov-user", today, (i) => (i % 2 === 0 ? 5 : 2), {
    githubUserId: 777001,
    commits: 640,
    pullRequests: 42,
    reviews: 33,
    issues: 9,
    restricted: 12,
    languages: [{ language: "TypeScript", repoCount: 6, totalStars: 200, confidence: 1 }],
  });
  await indexerServer.upsertIndexedProfile(sql, gqlUser, today, "seed");

  // Degraded HTML fallback arrives with null typed totals — must preserve 640/42/33!
  const htmlFallbackUser = makeHydratedUser("prov-user", today, (i) => (i % 2 === 0 ? 5 : 2), {
    githubUserId: 777001,
    commits: null,
    pullRequests: null,
    reviews: null,
    issues: null,
    restricted: null,
    dataSource: "html-calendar",
    completeness: "calendar-only",
    languages: [],
  });
  await indexerServer.upsertIndexedProfile(sql, htmlFallbackUser, today, "organic");
  const [provRow] = await sql`
    select commits_12m, prs_12m, reviews_12m, primary_languages from board_profiles
    where username = 'prov-user'
  `;
  assert.equal(provRow.commits_12m, 640);
  assert.equal(provRow.prs_12m, 42);
  assert.equal(provRow.reviews_12m, 33);
  assert.deepEqual(provRow.primary_languages, ["typescript"]);

  // Historical calendar (2024) must NOT overwrite rolling-year board_profiles
  const historicalCal = {
    username: "prov-user",
    profile: gqlUser.profile,
    range: { from: "2024-01-01", to: "2024-12-31" },
    days: makeDailyArray("2024-12-31", () => 1),
    stats: { total: 365, today: 1, week: 7, currentStreak: 365, longestStreak: 365, bestDay: { date: "2024-12-31", count: 1 }, activeDays: 365 },
  };
  const savedHist = await boardServer.persistCalendarSnapshot(
    sql,
    "prov-user",
    today,
    historicalCal,
    "organic",
  );
  assert.equal(savedHist, false);

  /* ---------------------------------------------------------------- */
  /* #4, #12, #14: Authoritative 250-profile multi-page ranking       */
  /* ---------------------------------------------------------------- */
  await sql`delete from board_profiles`;
  await sql`delete from profile_daily_activity`;

  const referenceRows = [];
  for (let idx = 0; idx < 250; idx++) {
    const login = `builder-${String(idx).padStart(3, "0")}`;
    let dayFn;
    let langs = [];
    if (idx === 0) {
      // Annual leader: huge volume months ago, quiet in the last 7 days!
      dayFn = (daysAgo) => (daysAgo >= 10 ? 25 : 0);
      langs = [{ language: "TypeScript", repoCount: 5, totalStars: 500, confidence: 1 }];
    } else if (idx === 180) {
      // True 7d winner sitting deep past page 2 of 12m!
      dayFn = (daysAgo) => (daysAgo < 7 ? 120 : daysAgo < 14 ? 5 : 0);
      langs = [{ language: "Python", repoCount: 4, totalStars: 120, confidence: 1 }];
    } else if (idx === 210) {
      // True Rust cohort leader sitting past page 2 of global 12m!
      dayFn = (daysAgo) => (daysAgo < 120 ? 18 : 0);
      langs = [
        { language: "Rust", repoCount: 8, totalStars: 900, confidence: 0.8 },
        { language: "Go", repoCount: 2, totalStars: 100, confidence: 0.2 },
      ];
    } else if (idx === 225) {
      // Single-day (?d=2026-10-15) winner with otherwise modest annual volume!
      dayFn = (_daysAgo, iso) => (iso === "2026-10-15" ? 500 : 1);
      langs = []; // unclassified / unknown cohort!
    } else {
      // Varied population including deliberate score ties
      const base = (idx % 12) + 1;
      dayFn = (daysAgo) => (daysAgo % ((idx % 4) + 2) === 0 ? base : 0);
      if (idx % 5 === 0) langs = [{ language: "Rust", repoCount: 2, totalStars: 10, confidence: 1 }];
      else if (idx % 5 === 1) langs = [{ language: "TypeScript", repoCount: 3, totalStars: 20, confidence: 1 }];
      else if (idx % 5 === 2) langs = [{ language: "Python", repoCount: 2, totalStars: 15, confidence: 1 }];
      else if (idx % 5 === 3) langs = [{ language: "Go", repoCount: 2, totalStars: 15, confidence: 1 }];
      else langs = [];
    }

    const hydrated = makeHydratedUser(login, today, dayFn, {
      githubUserId: 100_000 + idx,
      languages: langs,
    });
    await indexerServer.upsertIndexedProfile(sql, hydrated, today, "seed");
    const cal = {
      username: login,
      profile: hydrated.profile,
      range: { from: hydrated.days[0].date, to: today },
      days: hydrated.days,
      stats: { total: hydrated.total, today: 0, week: 0, currentStreak: 0, longestStreak: 0, bestDay: null, activeDays: 0 },
    };
    const entry = boardMod.boardEntryFromCalendar(login, cal);
    const m12 = boardMod.computeWindowStats(entry, "12m", today);
    referenceRows.push({
      username: login,
      langs: langs.map((l) => l.language.toLowerCase()),
      score12m: m12.score.total,
      byDate: entry.byDate,
      windows: {
        "7d": boardMod.computeWindowStats(entry, "7d", today),
        "30d": boardMod.computeWindowStats(entry, "30d", today),
        "90d": boardMod.computeWindowStats(entry, "90d", today),
        "12m": m12,
      },
    });
  }

  // Helper to collect ALL pages via keyset cursor pagination
  async function collectAllPages(opts) {
    const collected = [];
    let cursor = undefined;
    let firstPageBytes = 0;
    let pageNum = 0;
    while (true) {
      const page = await boardServer.loadBoard(
        { ...opts, limit: 50, cursor, today, includeIndexerStatus: false },
        sql,
      );
      if (pageNum === 0) {
        firstPageBytes = gzipSync(JSON.stringify(page)).length;
      }
      collected.push(...page.entries);
      pageNum += 1;
      if (!page.hasMore) break;
      assert.ok(page.nextCursor, "hasMore=true must emit a keyset cursor");
      cursor = page.nextCursor;
      assert.ok(pageNum <= 10, "Pagination loop guard");
    }
    return { collected, firstPageBytes };
  }

  function referenceOrder(rows, window, sort, date) {
    const valOf = (r) => {
      if (date) return r.byDate[date] ?? 0;
      const w = r.windows[window];
      if (sort === "score") return w.score.total;
      if (sort === "volume") return w.total;
      if (sort === "peak") return w.bestDay?.count ?? 0;
      if (sort === "streak") return w.streak;
      if (sort === "consistency" || sort === "active") return w.activeDays;
      if (sort === "momentum") return w.momentumDelta;
      return w.score.total;
    };
    return [...rows]
      .sort((a, b) => {
        const va = valOf(a);
        const vb = valOf(b);
        if (va === null && vb !== null) return 1;
        if (va !== null && vb === null) return -1;
        if (va !== null && vb !== null && vb !== va) return vb - va;
        if (b.score12m !== a.score12m) return b.score12m - a.score12m;
        return a.username.localeCompare(b.username);
      })
      .map((r) => r.username);
  }

  // Verify EVERY window x EVERY sort across all 5 cursor-paginated pages!
  for (const w of ["7d", "30d", "90d", "12m"]) {
    for (const s of ["score", "volume", "peak", "streak", "consistency", "active", "momentum"]) {
      const { collected, firstPageBytes } = await collectAllPages({ window: w, sort: s });
      assert.equal(collected.length, 250, `Expected all 250 rows for ${w}/${s}`);
      assert.ok(
        firstPageBytes < 100_000,
        `Compressed first page for ${w}/${s} exceeded 100KB (${firstPageBytes} bytes)`,
      );
      const actualLogins = collected.map((e) => e.username);
      const expectedLogins = referenceOrder(referenceRows, w, s);
      assert.deepEqual(
        actualLogins,
        expectedLogins,
        `SQL cursor pagination disagreed with full-dataset reference for ${w}/${s}`,
      );
      // Ranks must be strictly sequential 1..250
      assert.equal(collected[0].rank, 1);
      assert.equal(collected[249].rank, 250);
    }
  }

  // Explicitly verify 7d volume winner is builder-180 (outranking annual leader builder-000!)
  const page7d = await boardServer.loadBoard(
    { window: "7d", sort: "volume", limit: 10, today, includeIndexerStatus: false },
    sql,
  );
  assert.equal(page7d.entries[0].username, "builder-180");

  // Explicitly verify selected-day mode (?d=2026-10-15) ranks builder-225 #1 across all 250 profiles!
  const { collected: dayCollected } = await collectAllPages({ date: "2026-10-15" });
  assert.equal(dayCollected[0].username, "builder-225");
  assert.equal(dayCollected[0].selectedDayCount, 500);
  assert.deepEqual(
    dayCollected.map((e) => e.username),
    referenceOrder(referenceRows, "12m", "day", "2026-10-15"),
  );

  // Explicitly verify server-ranked Rust cohort finds builder-210 as #1 (#14)
  const rustExpected = referenceOrder(
    referenceRows.filter((r) => r.langs.includes("rust")),
    "12m",
    "volume",
  );
  const { collected: rustCollected } = await collectAllPages({
    window: "12m",
    sort: "volume",
    cohort: "rust",
  });
  assert.equal(rustCollected[0].username, "builder-210");
  assert.deepEqual(
    rustCollected.map((e) => e.username),
    rustExpected,
  );

  // Explicitly verify `unknown` cohort returns builders without observed languages
  const unknownExpected = referenceOrder(
    referenceRows.filter((r) => r.langs.length === 0),
    "12m",
    "score",
  );
  const { collected: unknownCollected } = await collectAllPages({
    window: "12m",
    sort: "score",
    cohort: "unknown",
  });
  assert.deepEqual(
    unknownCollected.map((e) => e.username),
    unknownExpected,
  );

  /* ---------------------------------------------------------------- */
  /* #13: Idempotent daily snapshots & reproducible rank movement     */
  /* ---------------------------------------------------------------- */
  const snapDay1 = await snapshotsServer.captureDailySnapshots(sql, "2026-10-19");
  assert.equal(snapDay1.ok, true);
  assert.equal(snapDay1.profilesSnapshotted, 250);
  // Idempotent second write for same day produces identical counts
  const snapDay1Again = await snapshotsServer.captureDailySnapshots(sql, "2026-10-19");
  assert.equal(snapDay1Again.profilesSnapshotted, 250);

  // Add a newcomer & boost builder-210 for Day 2
  const newcomer = makeHydratedUser("fresh-newcomer", today, () => 20, {
    githubUserId: 999900,
    languages: [{ language: "Rust", repoCount: 3, totalStars: 50, confidence: 1 }],
  });
  await indexerServer.upsertIndexedProfile(sql, newcomer, today, "organic");
  await snapshotsServer.captureDailySnapshots(sql, "2026-10-20");

  // Replaying Day 1 snapshot still reproduces exact Day 1 population (250, no newcomer!)
  const replay1 = await snapshotsServer.replayLeaderboardSnapshot(sql, {
    snapshotDate: "2026-10-19",
    windowKey: "12m",
    limit: 5,
  });
  assert.equal(replay1.found, true);
  assert.equal(replay1.populationCount, 250);

  // Live board on 2026-10-20 detects fresh-newcomer as `new_entry`
  const boardWithDeltas = await boardServer.loadBoard(
    { window: "12m", sort: "score", q: "fresh-newcomer", today, includeIndexerStatus: false },
    sql,
  );
  assert.equal(boardWithDeltas.entries.length, 1);
  assert.equal(boardWithDeltas.entries[0].rankDelta?.status, "new_entry");

  /* ---------------------------------------------------------------- */
  /* #7: Rate-limit pause & daily spend cap enforcement               */
  /* ---------------------------------------------------------------- */
  await budgetServer.recordProviderUsage(sql, {
    usageDate: today,
    provider: "treg",
    requests: 10,
    costMicro: 600_000, // $0.60 > default $0.50 daily cap
  });
  const tregCheck = await budgetServer.canCallProviderForBackground(sql, "treg", today);
  assert.equal(tregCheck.allowed, false);
  assert.equal(tregCheck.reason, "daily-treg-spend-cap-reached");

  await budgetServer.updateRateLimitState(sql, {
    provider: "github-graphql",
    remaining: 200, // below default 500 foreground reserve
    resetAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  });
  const gqlCheck = await budgetServer.canCallProviderForBackground(sql, "github-graphql", today);
  assert.equal(gqlCheck.allowed, false);
  assert.match(gqlCheck.reason, /foreground-reserve-reached/);

  /* ---------------------------------------------------------------- */
  /* #9: Bounded public job coalescing, cooldown & client rate limits */
  /* ---------------------------------------------------------------- */
  const j1 = await jobsServer.enqueueBoundedUserJob(sql, {
    rawUsername: "new-public-handle",
    kind: "manual-add",
    source: "manual",
    clientHash: "client-hash-1",
    clientLimit: 3,
    now: t0,
  });
  assert.equal(j1.status, "queued");
  assert.equal(j1.coalesced, false);

  // Duplicate request coalesces into the SAME active job
  const j2 = await jobsServer.enqueueBoundedUserJob(sql, {
    rawUsername: "new-public-handle",
    kind: "manual-add",
    source: "manual",
    clientHash: "client-hash-1",
    clientLimit: 3,
    now: t0,
  });
  assert.equal(j2.status, "queued");
  assert.equal(j2.coalesced, true);
  assert.equal(j2.jobId, j1.jobId);

  // Exceeding client quota returns rate_limited with retryAfterSec
  await jobsServer.enqueueBoundedUserJob(sql, {
    rawUsername: "other-handle-1",
    kind: "manual-add",
    source: "manual",
    clientHash: "client-hash-1",
    clientLimit: 3,
    now: t0,
  });
  const j4 = await jobsServer.enqueueBoundedUserJob(sql, {
    rawUsername: "other-handle-2",
    kind: "manual-add",
    source: "manual",
    clientHash: "client-hash-1",
    clientLimit: 3,
    now: t0,
  });
  assert.equal(j4.status, "rate_limited");
  assert.ok(j4.retryAfterSec >= 1);

  /* ---------------------------------------------------------------- */
  /* #17 & #22: Ownership verification, persistent suppression &      */
  /*            embed last-good outage fallback + ETag/304            */
  /* ---------------------------------------------------------------- */
  const fakeIdentity = {
    githubUserId: 100_000,
    login: "builder-000",
    bio: "",
    type: "User",
  };
  const challenge = await ownershipServer.createOwnershipChallenge("builder-000", {
    sql,
    identityFetcher: async () => fakeIdentity,
    now: t0,
  });
  assert.equal(challenge.ok, true);

  // Place challenge code into bio and verify
  const verified = await ownershipServer.completeOwnershipChallenge(
    { username: "builder-000", challengeCode: challenge.challengeCode },
    {
      sql,
      identityFetcher: async () => ({ ...fakeIdentity, bio: `hello ${challenge.challengeCode}` }),
      now: t0,
    },
  );
  assert.equal(verified.ok, true);

  // Ownership mismatch rejected (cannot suppress another user!)
  const mismatch = await ownershipServer.setProfileSuppression(
    {
      proofToken: verified.proofToken,
      targetUsername: "builder-001",
      suppressed: true,
    },
    { sql, now: t0 },
  );
  assert.equal(mismatch.ok, false);

  // Suppress own account
  const supRes = await ownershipServer.setProfileSuppression(
    {
      proofToken: verified.proofToken,
      targetUsername: "builder-000",
      suppressed: true,
      reason: "privacy-opt-out",
    },
    { sql, now: t0 },
  );
  assert.equal(supRes.ok, true);

  // Verify suppression across board, lookup, rediscovery, rename, and embeds!
  const lookupSup = await boardServer.lookupIndexedProfileStatus("builder-000", sql);
  assert.equal(lookupSup.status, "suppressed");

  // Even if account is renamed to `builder-000-renamed` with SAME githubUserId 100_000, upsert MUST honor suppression!
  const renamedAttempt = await indexerServer.upsertIndexedProfile(
    sql,
    makeHydratedUser("builder-000-renamed", today, () => 5, { githubUserId: 100_000 }),
    today,
    "clickhouse",
  );
  assert.equal(renamedAttempt.suppressed, true);
  assert.equal(renamedAttempt.indexed, false);

  // Embed endpoint refuses suppressed profile with HTTP 410
  const supEmbed = await embedServer.loadCalendarForEmbed(
    { username: "builder-000", today },
    { sql, liveFetcher: async () => ({ error: "should not call", code: "unavailable" }) },
  );
  assert.equal(supEmbed.ok, false);
  assert.equal(supEmbed.status, 410);

  // Non-suppressed profile falls back to last-good DB calendar with `stale: true` during GitHub outage (#22)
  const fallbackEmbed = await embedServer.loadCalendarForEmbed(
    { username: "builder-001", today },
    { sql, liveFetcher: async () => ({ error: "GitHub outage", code: "unavailable" }) },
  );
  assert.equal(fallbackEmbed.ok, true);
  assert.equal(fallbackEmbed.stale, true);

  // ETag + If-None-Match -> 304 Not Modified (#22)
  const firstSvgRes = httpMod.svgResponse("<svg>ok</svg>", 300, 200);
  const etag = firstSvgRes.headers.get("etag");
  assert.ok(etag);
  const cachedSvgRes = httpMod.svgResponse("<svg>ok</svg>", 300, 200, {
    request: new Request("https://git-cadence.grok.me/api/badge/test.svg", {
      headers: { "If-None-Match": etag },
    }),
  });
  assert.equal(cachedSvgRes.status, 304);

  /* ---------------------------------------------------------------- */
  /* #21: Opt-in weekly digest idempotence & immediate unsubscribe    */
  /* ---------------------------------------------------------------- */
  const sub = await digestServer.createDigestSubscription(
    { username: "builder-001", email: "dev@example.com" },
    sql,
  );
  assert.equal(sub.ok, true);
  const sampleCal = {
    username: "builder-001",
    profile: { login: "builder-001", name: "Builder 1", avatarUrl: "x", htmlUrl: "y", bio: null },
    range: { from: "2026-10-01", to: "2026-10-20" },
    days: makeDailyArray("2026-10-20", () => 3).slice(-20),
    stats: { total: 60, today: 3, week: 21, currentStreak: 20, longestStreak: 20, bestDay: { date: "2026-10-20", count: 3 }, activeDays: 20 },
  };
  const recap = weeklyRecapMod.buildWeeklyRecap({ calendar: sampleCal, today, weekKey: "2026-W42" });

  let sendCalls = 0;
  const fakeAdapter = {
    name: "fake-test",
    async send() {
      sendCalls += 1;
      return { ok: true };
    },
  };

  // Unverified subscription MUST NOT send
  const unverifiedSend = await digestServer.deliverDigestIdempotent(sql, {
    subscriptionId: sub.subscriptionId,
    recap,
    adapter: fakeAdapter,
  });
  assert.equal(unverifiedSend.status, "not_eligible");
  assert.equal(sendCalls, 0);

  // Verify -> Resend adapter receives decrypted email + RFC 8058 List-Unsubscribe, duplicate skips!
  let capturedResendReq = null;
  const mockResend = digestServer.createResendDigestAdapter({
    apiKey: "re_test_mock_key",
    fromEmail: "Cadence <digests@example.com>",
    fetchImpl: async (url, init) => {
      sendCalls += 1;
      capturedResendReq = { url, body: JSON.parse(String(init.body)), auth: init.headers.Authorization };
      return new Response(JSON.stringify({ id: "msg_123" }), { status: 200 });
    },
  });

  const vRes = await digestServer.verifyDigestSubscription(sub.verificationToken, sql);
  assert.equal(vRes.ok, true);
  const firstSend = await digestServer.deliverDigestIdempotent(sql, {
    subscriptionId: sub.subscriptionId,
    recap,
    adapter: mockResend,
  });
  assert.equal(firstSend.status, "sent");
  assert.equal(sendCalls, 1);
  assert.equal(capturedResendReq.body.to[0], "dev@example.com");
  assert.ok(capturedResendReq.body.headers["List-Unsubscribe"]);

  const dupSend = await digestServer.deliverDigestIdempotent(sql, {
    subscriptionId: sub.subscriptionId,
    recap,
    adapter: mockResend,
  });
  assert.equal(dupSend.status, "duplicate_skipped");
  assert.equal(sendCalls, 1);

  // Batch runner also respects idempotence for the same week
  const batchDup = await digestServer.runWeeklyDigestBatch(sql, {
    today,
    weekKey: "2026-W42",
    adapter: mockResend,
    calendarLoader: async () => sampleCal,
  });
  assert.equal(batchDup.duplicateSkipped, 1);
  assert.equal(batchDup.sent, 0);

  // Unsubscribe takes effect immediately & clears encrypted destination email
  const unsub = await digestServer.unsubscribeDigestByToken(sub.unsubscribeToken, sql);
  assert.equal(unsub.ok, true);
  const wipedRows = await sql`select destination_email_enc from digest_subscriptions where id = ${sub.subscriptionId}`;
  assert.equal(wipedRows[0].destination_email_enc, null);
  const nextWeekRecap = weeklyRecapMod.buildWeeklyRecap({ calendar: sampleCal, today, weekKey: "2026-W43" });
  const afterUnsub = await digestServer.deliverDigestIdempotent(sql, {
    subscriptionId: sub.subscriptionId,
    recap: nextWeekRecap,
    adapter: mockResend,
  });
  assert.equal(afterUnsub.status, "not_eligible");
  assert.equal(sendCalls, 1);

  const pilotStatus = await digestServer.getDigestPilotStatus(sql);
  assert.equal(pilotStatus.subscriptionsUnsubscribed, 1);
  assert.equal(pilotStatus.deliveriesSent, 1);

  /* ---------------------------------------------------------------- */
  /* #24 & #25: Privacy-aware funnel, cohorts, voluntary feedback,    */
  /*            PII scrubbing, & retention pruning                    */
  /* ---------------------------------------------------------------- */
  const now1 = new Date();
  const yesterday = new Date(now1.getTime() - 24 * 60 * 60_000);
  const sess1 = telemetryServer.sessionHashFromRequestHeaders(
    { "x-real-ip": "198.51.100.10", "user-agent": "Mozilla/5.0 Test" },
    yesterday,
  );
  const sess1NextDay = telemetryServer.sessionHashFromRequestHeaders(
    { "x-real-ip": "198.51.100.10", "user-agent": "Mozilla/5.0 Test" },
    now1,
  );
  // Same 30-day cohort bucket preserves returning-session measurement across days
  if (yesterday.toISOString().slice(0, 7) === now1.toISOString().slice(0, 7)) {
    assert.equal(sess1, sess1NextDay);
  }
  await telemetryServer.recordTelemetryEvent(
    {
      eventName: "profile_view",
      sessionHash: "sess-1",
      route: "/ravidsrk",
      metadata: { acquisitionCohort: "github" },
      now: yesterday,
    },
    sql,
  );
  await telemetryServer.recordTelemetryEvent(
    {
      eventName: "day_inspect",
      sessionHash: "sess-1",
      route: "/ravidsrk",
      metadata: { acquisitionCohort: "github" },
      now: yesterday,
    },
    sql,
  );
  await telemetryServer.recordTelemetryEvent(
    {
      eventName: "export_success",
      sessionHash: "sess-1",
      route: "/ravidsrk",
      metadata: { format: "svg", acquisitionCohort: "github", email: "drop@me.com" },
      now: now1,
    },
    sql,
  );
  await telemetryServer.recordTelemetryEvent(
    { eventName: "profile_view", sessionHash: "sess-2", route: "/antfu", now: now1 },
    sql,
  );

  const fb = await telemetryServer.submitMaintainerFeedback(
    {
      roleBand: "multi-repo-maintainer",
      helpful: true,
      preferredSurface: "weekly_recap",
      themes: ["review_recognition", "card_reliability"],
      interviewConsent: true,
      note: "Love static embeds; contact me@example.com or ghp_secret12345678",
    },
    sql,
  );
  assert.equal(fb.ok, true);
  const fbRows = await sql`select note from maintainer_feedback where id = ${fb.id}`;
  assert.ok(!fbRows[0].note.includes("me@example.com"), "Email must be scrubbed from feedback notes");
  assert.ok(!fbRows[0].note.includes("ghp_secret12345678"), "Tokens must be scrubbed from feedback notes");

  const funnel = await telemetryServer.computeFunnelBaseline({
    windowDays: 14,
    sql,
    includeIndexHealth: false,
  });
  assert.equal(funnel.sampleSizeSessions, 2);
  assert.equal(funnel.activatedSessions, 1);
  assert.equal(funnel.returningSessions, 1);
  assert.equal(funnel.exportSuccessCount, 1);
  assert.equal(funnel.acquisitionCohorts.github, 1);
  assert.equal(funnel.missingness.sessionsWithoutAcquisitionCohort, 1);
  assert.equal(funnel.consentAndRetention.honorsDnt, true);
  assert.equal(funnel.consentAndRetention.piiCollected, false);
  assert.equal(funnel.voluntaryFeedback.totalSubmissions, 1);
  assert.equal(funnel.voluntaryFeedback.optedInInterviewCount, 1);
  assert.equal(funnel.voluntaryFeedback.themes.review_recognition, 1);
});
