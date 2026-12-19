#!/usr/bin/env node
/**
 * Static README SVG exporter CLI (#22).
 *
 * Fetches deterministic Cadence SVG artifacts into a target directory so a
 * developer's profile README stays usable offline / during upstream outages:
 *
 *   node scripts/export-readme-assets.mjs <username> [outDir] [origin]
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [username, outDir = ".cadence", origin = "https://git-cadence.grok.me"] =
  process.argv.slice(2);

if (!username || !/^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/.test(username)) {
  console.error("Usage: node scripts/export-readme-assets.mjs <github-username> [outDir] [origin]");
  process.exit(2);
}

const base = origin.replace(/\/$/, "");
const targets = [
  { name: "badge.svg", url: `${base}/api/badge/${username}.svg` },
  { name: "skyline-3d.svg", url: `${base}/api/heatmap/${username}.svg?view=3d` },
  { name: "heatmap-2d.svg", url: `${base}/api/heatmap/${username}.svg?view=2d` },
  { name: "card-3d.svg", url: `${base}/api/card/${username}.svg?view=3d` },
  { name: "card-square.svg", url: `${base}/api/card/${username}.svg?view=3d&format=square` },
];

await mkdir(outDir, { recursive: true });

for (const t of targets) {
  const res = await fetch(t.url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    console.error(`[export] failed ${t.name}: HTTP ${res.status}`);
    process.exit(1);
  }
  const svg = await res.text();
  if (!svg.includes("<svg")) {
    console.error(`[export] invalid SVG payload for ${t.name}`);
    process.exit(1);
  }
  const tmp = join(outDir, `.${t.name}.tmp`);
  const dest = join(outDir, t.name);
  await writeFile(tmp, svg, "utf8");
  await rename(tmp, dest);
  console.log(`[export] wrote ${dest} (${svg.length} bytes)`);
}
