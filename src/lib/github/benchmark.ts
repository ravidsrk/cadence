/**
 * Held-out known-positive recall benchmark & coverage measurement (#11).
 *
 * Ranks apply to indexed accounts at a defined observation time — never an
 * unqualified claim over all of GitHub. Every cohort sample size and every
 * missed known-positive account is disclosed transparently.
 */
import { DISCOVERY_QUERY_VERSION } from "./indexer.ts";
import { METRIC_VERSION } from "./provenance.ts";

export type BenchmarkSplit = "tuning" | "held_out";

export type BenchmarkCohort =
  | "high-follower"
  | "low-follower-specialist"
  | "single-repo-maintainer"
  | "reviewer-maintainer"
  | "typescript"
  | "python"
  | "rust"
  | "go"
  | "systems-c";

export type BenchmarkAccount = {
  username: string;
  split: BenchmarkSplit;
  cohorts: BenchmarkCohort[];
  notes: string;
};

export type CoverageBenchmarkManifest = {
  version: string;
  curatedDate: string;
  targetRecall: number;
  disclaimer: string;
  accounts: BenchmarkAccount[];
};

export const COVERAGE_BENCHMARK_MANIFEST: CoverageBenchmarkManifest = {
  version: "benchmark-2026-10-v1",
  curatedDate: "2026-10-20",
  targetRecall: 0.95,
  disclaimer:
    "Known-positive recall over a curated, stratified benchmark across high/low followers, languages, and single/multi-repo maintainers. This is NOT an estimate of all-GitHub recall.",
  accounts: [
    // Tuning split (used while adjusting discovery lanes)
    { username: "torvalds", split: "tuning", cohorts: ["high-follower", "systems-c", "single-repo-maintainer"], notes: "Linux kernel maintainer" },
    { username: "sindresorhus", split: "tuning", cohorts: ["high-follower", "typescript"], notes: "Prolific TS/Node OSS maintainer" },
    { username: "antfu", split: "tuning", cohorts: ["high-follower", "typescript"], notes: "Vite/Vue ecosystem maintainer" },
    { username: "burntsushi", split: "tuning", cohorts: ["high-follower", "rust", "reviewer-maintainer"], notes: "ripgrep/regex Rust maintainer" },
    { username: "tiangolo", split: "tuning", cohorts: ["high-follower", "python"], notes: "FastAPI maintainer" },
    { username: "mitchellh", split: "tuning", cohorts: ["high-follower", "go", "systems-c"], notes: "Ghostty/HashiCorp systems builder" },
    // Held-out evaluation split (frozen for honest recall measurement)
    { username: "dtolnay", split: "held_out", cohorts: ["high-follower", "rust", "reviewer-maintainer"], notes: "serde/syn Rust core ecosystem" },
    { username: "evanw", split: "held_out", cohorts: ["high-follower", "go", "typescript", "single-repo-maintainer"], notes: "esbuild creator" },
    { username: "rich-harris", split: "held_out", cohorts: ["high-follower", "typescript"], notes: "Svelte/Rollup creator" },
    { username: "yyx990803", split: "held_out", cohorts: ["high-follower", "typescript", "reviewer-maintainer"], notes: "Vue/Vite creator" },
    { username: "gaearon", split: "held_out", cohorts: ["high-follower", "typescript"], notes: "React ecosystem contributor" },
    { username: "tannerlinsley", split: "held_out", cohorts: ["high-follower", "typescript"], notes: "TanStack creator" },
    { username: "shadcn", split: "held_out", cohorts: ["high-follower", "typescript"], notes: "shadcn/ui creator" },
    { username: "rauchg", split: "held_out", cohorts: ["high-follower", "typescript"], notes: "Next.js/Vercel contributor" },
    { username: "karpathy", split: "held_out", cohorts: ["high-follower", "python", "single-repo-maintainer"], notes: "ML/Python single-repo projects" },
    { username: "ravidsrk", split: "held_out", cohorts: ["low-follower-specialist", "typescript"], notes: "Cadence builder / lower-follower specialist" },
    { username: "charliermarsh", split: "held_out", cohorts: ["rust", "python", "reviewer-maintainer"], notes: "Ruff/uv maintainer" },
    { username: "jonhoo", split: "held_out", cohorts: ["rust", "reviewer-maintainer"], notes: "Rust systems educator & maintainer" },
    { username: "hynek", split: "held_out", cohorts: ["low-follower-specialist", "python", "reviewer-maintainer"], notes: "attrs/structlog Python maintainer" },
    { username: "dominikh", split: "held_out", cohorts: ["low-follower-specialist", "go", "single-repo-maintainer"], notes: "staticcheck Go specialist" },
  ],
};

export type CohortRecallResult = {
  cohort: BenchmarkCohort;
  sampleSize: number;
  found: number;
  recall: number;
  missed: string[];
};

export type RecallEvaluation = {
  benchmarkVersion: string;
  evaluatedAt: string;
  queryVersion: string;
  metricVersion: string;
  split: BenchmarkSplit;
  sampleSize: number;
  found: number;
  recall: number;
  targetRecall: number;
  meetsTarget: boolean;
  missed: string[];
  byCohort: CohortRecallResult[];
  sourceYield: Record<string, number>;
  disclaimer: string;
};

/**
 * Evaluate known-positive recall on a frozen split without hiding misses or
 * small cohort sample sizes (#11).
 */
export function evaluateRecallBenchmark(input: {
  indexedByUsername: Map<string, { source: string | null }>;
  split?: BenchmarkSplit;
  manifest?: CoverageBenchmarkManifest;
  evaluatedAt?: string;
}): RecallEvaluation {
  const manifest = input.manifest ?? COVERAGE_BENCHMARK_MANIFEST;
  const split = input.split ?? "held_out";
  const subset = manifest.accounts.filter((a) => a.split === split);
  const foundAccounts: BenchmarkAccount[] = [];
  const missed: string[] = [];
  const sourceYield: Record<string, number> = {};

  for (const acc of subset) {
    const key = acc.username.toLowerCase();
    const hit = input.indexedByUsername.get(key);
    if (hit) {
      foundAccounts.push(acc);
      const src = hit.source ?? "unknown";
      sourceYield[src] = (sourceYield[src] ?? 0) + 1;
    } else {
      missed.push(acc.username);
    }
  }

  const cohortMap = new Map<
    BenchmarkCohort,
    { sampleSize: number; found: number; missed: string[] }
  >();
  for (const acc of subset) {
    const isFound = input.indexedByUsername.has(acc.username.toLowerCase());
    for (const c of acc.cohorts) {
      const entry = cohortMap.get(c) ?? { sampleSize: 0, found: 0, missed: [] };
      entry.sampleSize += 1;
      if (isFound) entry.found += 1;
      else entry.missed.push(acc.username);
      cohortMap.set(c, entry);
    }
  }

  const byCohort: CohortRecallResult[] = [...cohortMap.entries()]
    .map(([cohort, stats]) => ({
      cohort,
      sampleSize: stats.sampleSize,
      found: stats.found,
      recall:
        stats.sampleSize > 0
          ? Number((stats.found / stats.sampleSize).toFixed(4))
          : 0,
      missed: stats.missed,
    }))
    .sort((a, b) => a.cohort.localeCompare(b.cohort));

  const recall =
    subset.length > 0
      ? Number((foundAccounts.length / subset.length).toFixed(4))
      : 0;

  return {
    benchmarkVersion: manifest.version,
    evaluatedAt: input.evaluatedAt ?? new Date().toISOString(),
    queryVersion: DISCOVERY_QUERY_VERSION,
    metricVersion: METRIC_VERSION,
    split,
    sampleSize: subset.length,
    found: foundAccounts.length,
    recall,
    targetRecall: manifest.targetRecall,
    meetsTarget: recall >= manifest.targetRecall,
    missed,
    byCohort,
    sourceYield,
    disclaimer: manifest.disclaimer,
  };
}
