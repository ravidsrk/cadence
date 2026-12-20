#!/usr/bin/env node
/**
 * Live staging / production deployment verifier (#5, #8, #11, #22, #24, #27).
 *
 * Usage:
 *   node scripts/verify-deployment.mjs https://git-cadence.grok.me
 *   CRON_SECRET=... node scripts/verify-deployment.mjs https://git-cadence.grok.me --require-postgres
 *
 * Verifies every critical production release contract over HTTP without
 * modifying database state unless `--run-capped-drain` is explicitly passed.
 */
import assert from "node:assert/strict";

const targetArg = process.argv.find((a, idx) => idx >= 2 && !a.startsWith("--"));
const baseUrl = (targetArg || process.env.TARGET_URL || "").replace(/\/$/, "");
const requirePostgres = process.argv.includes("--require-postgres");
const runCappedDrain = process.argv.includes("--run-capped-drain");
const cronSecret = (process.env.CRON_SECRET || "").trim();

if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
  console.error("Usage: node scripts/verify-deployment.mjs <https://target-url> [--require-postgres] [--run-capped-drain]");
  process.exit(1);
}

let passed = 0;
let failed = 0;

function report(ok, label, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`PASS: ${label}${detail ? ` (${detail})` : ""}`);
  } else {
    failed += 1;
    console.error(`FAIL: ${label}${detail ? ` (${detail})` : ""}`);
  }
}

async function checkFetch(path, opts = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
    ...opts,
  });
  return res;
}

try {
  // 1. Core SSR pages return 200 HTML
  for (const path of ["/", "/board", "/compare", "/coverage", "/communities", "/settings", "/docs", "/u/board"]) {
    const res = await checkFetch(path);
    const body = await res.text();
    report(
      res.status === 200 && /<!doctype html>/i.test(body),
      `SSR ${path}`,
      `HTTP ${res.status}`,
    );
  }

  // 2. Versioned Leaderboard API JSON + ETag 304 + CSV (#27)
  const lbRes = await checkFetch("/api/v1/leaderboard?limit=5");
  const lbEtag = lbRes.headers.get("etag");
  const lbJson = lbRes.ok ? await lbRes.json().catch(() => null) : null;
  report(
    lbRes.status === 200 && lbJson?.api_version === "v1" && Array.isArray(lbJson?.entries) && Boolean(lbEtag),
    "GET /api/v1/leaderboard JSON + ETag",
    `HTTP ${lbRes.status} entries=${lbJson?.entries?.length ?? "?"} etag=${lbEtag ? "present" : "missing"}`,
  );

  if (lbEtag) {
    const res304 = await checkFetch("/api/v1/leaderboard?limit=5", {
      headers: { "If-None-Match": lbEtag },
    });
    report(res304.status === 304, "GET /api/v1/leaderboard If-None-Match -> 304", `HTTP ${res304.status}`);
  }

  const csvRes = await checkFetch("/api/v1/leaderboard?format=csv&limit=5");
  const csvBody = await csvRes.text();
  report(
    csvRes.status === 200 && (csvRes.headers.get("content-type") || "").includes("text/csv") && csvBody.includes("rank,username"),
    "GET /api/v1/leaderboard?format=csv",
    `HTTP ${csvRes.status}`,
  );

  // 3. Public coverage & benchmark endpoint (#11)
  const covRes = await checkFetch("/api/coverage");
  const covJson = covRes.ok ? await covRes.json().catch(() => null) : null;
  const heldOutRecall = covJson?.benchmark?.heldOut?.recall;
  const dbSource = covJson?.indexer?.storage?.source ?? covJson?.storage?.source ?? "unknown";
  report(
    covRes.status === 200 && Boolean(covJson?.benchmark?.heldOut),
    "GET /api/coverage",
    `HTTP ${covRes.status} recall=${typeof heldOutRecall === "number" ? `${Math.round(heldOutRecall * 100)}%` : "?"} storage=${dbSource}`,
  );

  if (requirePostgres) {
    report(
      dbSource === "neon",
      "Production durable Postgres storage active (not ephemeral PGLite)",
      `storage=${dbSource}`,
    );
  }

  // 4. Cron & health auth boundaries (#5, #24)
  for (const protectedPath of [
    "/api/cron/index-board?status=1",
    "/api/cron/send-digests?status=1",
    "/api/metrics/health",
  ]) {
    const res = await checkFetch(protectedPath);
    report(
      res.status === 401 || res.status === 503,
      `Unauthenticated ${protectedPath} rejected`,
      `HTTP ${res.status}`,
    );
  }

  // 5. Privacy-aware telemetry DNT enforcement (#24)
  const dntRes = await checkFetch("/api/telemetry", {
    method: "POST",
    headers: { "Content-Type": "application/json", DNT: "1" },
    body: JSON.stringify({ eventName: "board_view", route: "/board" }),
  });
  const dntJson = await dntRes.json().catch(() => null);
  report(
    dntRes.status === 200 && dntJson?.recorded === false,
    "POST /api/telemetry honors DNT: 1",
    `HTTP ${dntRes.status} body=${JSON.stringify(dntJson)}`,
  );

  // 6. Optional authenticated operator checks (when CRON_SECRET is provided)
  if (cronSecret) {
    const authHeaders = { Authorization: `Bearer ${cronSecret}` };
    const statusRes = await checkFetch("/api/cron/index-board?status=1", { headers: authHeaders });
    const statusJson = statusRes.ok ? await statusRes.json().catch(() => null) : null;
    report(
      statusRes.status === 200 && Boolean(statusJson?.queue && statusJson?.storage),
      "Authenticated GET /api/cron/index-board?status=1",
      `HTTP ${statusRes.status} indexed=${statusJson?.indexed ?? "?"} storage=${statusJson?.storage?.source ?? "?"}`,
    );

    const healthRes = await checkFetch("/api/metrics/health", { headers: authHeaders });
    const healthJson = healthRes.ok ? await healthRes.json().catch(() => null) : null;
    report(
      healthRes.status === 200 && Boolean(healthJson?.definitions && healthJson?.consentAndRetention),
      "Authenticated GET /api/metrics/health",
      `HTTP ${healthRes.status} sessions=${healthJson?.sampleSizeSessions ?? "?"} daysObserved=${healthJson?.missingness?.daysWithObservedEvents ?? "?"}`,
    );

    if (runCappedDrain) {
      const drainRes = await checkFetch("/api/cron/index-board?mode=drain&processLimit=8&budgetMs=45000", {
        method: "POST",
        headers: authHeaders,
      });
      const drainJson = drainRes.ok ? await drainRes.json().catch(() => null) : null;
      report(
        drainRes.status === 200 && Boolean(drainJson?.ok),
        "Authenticated capped POST /api/cron/index-board?mode=drain",
        `HTTP ${drainRes.status} indexed=${drainJson?.processed?.indexed ?? "?"}`,
      );
    }
  } else {
    console.log("INFO: CRON_SECRET unset — skipping authenticated operator checks.");
  }

  console.log(`\n[verify-deployment] Summary: ${passed} passed, ${failed} failed.`);
  assert.equal(failed, 0, `${failed} live deployment checks failed`);
} catch (err) {
  if (failed === 0) console.error("[verify-deployment] Error:", err instanceof Error ? err.message : err);
  process.exit(1);
}
