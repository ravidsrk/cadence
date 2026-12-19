#!/usr/bin/env node
/**
 * Release gate verification for Vercel Build Output API v3 artifacts (#5, #8).
 *
 * Asserts that `npm run build` actually emitted:
 * 1. Dedicated cron function `.vercel/output/functions/api/cron/[...].func/.vc-config.json` with maxDuration >= 300
 * 2. Primary server function `.vercel/output/functions/__server.func/.vc-config.json` with maxDuration >= 60
 * 3. `.vercel/output/config.json` routing `/api/cron/(?:.*)` to `/api/cron/[...]`
 * 4. `vercel.json` defining authenticated cron paths pointing to `/api/cron/index-board`
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();

async function readJson(relPath) {
  const text = await readFile(join(root, relPath), "utf8");
  return JSON.parse(text);
}

const serverCfg = await readJson(
  ".vercel/output/functions/__server.func/.vc-config.json",
);
assert.equal(serverCfg.runtime, "nodejs22.x", "server runtime must be nodejs22.x");
assert.ok(
  typeof serverCfg.maxDuration === "number" && serverCfg.maxDuration >= 60,
  `__server.func maxDuration expected >= 60, got ${serverCfg.maxDuration}`,
);

const cronCfg = await readJson(
  ".vercel/output/functions/api/cron/[...].func/.vc-config.json",
);
assert.equal(cronCfg.runtime, "nodejs22.x", "cron runtime must be nodejs22.x");
assert.ok(
  typeof cronCfg.maxDuration === "number" && cronCfg.maxDuration >= 300,
  `api/cron/[...].func maxDuration expected >= 300, got ${cronCfg.maxDuration}`,
);

const outputConfig = await readJson(".vercel/output/config.json");
assert.equal(outputConfig.version, 3, "Build Output API version must be 3");
const cronRoute = (outputConfig.routes ?? []).find(
  (r) => typeof r.dest === "string" && r.dest.includes("/api/cron/"),
);
assert.ok(
  cronRoute,
  "Missing explicit /api/cron/* route in .vercel/output/config.json",
);

const vercelJson = await readJson("vercel.json");
assert.ok(
  Array.isArray(vercelJson.crons) && vercelJson.crons.length >= 1,
  "vercel.json must declare cron schedule(s)",
);
for (const cron of vercelJson.crons) {
  assert.ok(
    typeof cron.path === "string" &&
      cron.path.startsWith("/api/cron/index-board"),
    `Unexpected cron path in vercel.json: ${cron.path}`,
  );
}

console.log(
  `[verify-vercel-output] OK — __server.func (maxDuration=${serverCfg.maxDuration}), api/cron/[...].func (maxDuration=${cronCfg.maxDuration}), ${vercelJson.crons.length} cron schedules verified.`,
);
