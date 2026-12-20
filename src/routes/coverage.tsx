import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { CheckCircle2, Clock, Database, Search, ShieldCheck, XCircle } from "lucide-react";
import { z } from "zod";
import { AppHeader } from "@/components/dashboard/site-nav";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { trackEvent } from "@/lib/analytics/client";
import { addBoard } from "@/lib/github/api";
import { SITE_ORIGIN } from "@/lib/site";
import { profileRoute } from "@/lib/github/username";

const getCoverageFn = createServerFn({ method: "GET" }).handler(async () => {
  const { loadCoverageReport } = await import("@/lib/github/board.server");
  return loadCoverageReport();
});

const lookupCoverageFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ username: z.string().trim().min(1).max(80) }).parse(data),
  )
  .handler(async ({ data }) => {
    const { lookupIndexedProfileStatus } = await import(
      "@/lib/github/board.server"
    );
    return lookupIndexedProfileStatus(data.username);
  });

export const Route = createFileRoute("/coverage")({
  loader: () => getCoverageFn(),
  head: () => ({
    meta: [
      { title: "Index Coverage & Freshness · Cadence" },
      {
        name: "description",
        content:
          "Live Cadence index population, freshness distribution, discovery channels, and held-out known-positive recall benchmark.",
      },
    ],
    links: [{ rel: "canonical", href: `${SITE_ORIGIN}/coverage` }],
  }),
  component: CoveragePage,
});

function formatPct(n: number) {
  return `${Math.round(n * 100)}%`;
}

function CoveragePage() {
  const report = Route.useLoaderData();
  const [query, setQuery] = useState("");
  const [lookupResult, setLookupResult] = useState<Awaited<
    ReturnType<typeof lookupCoverageFn>
  > | null>(null);
  const [lookupPending, setLookupPending] = useState(false);
  const [submitMessage, setSubmitMessage] = useState<string | null>(null);

  useEffect(() => {
    trackEvent("coverage_view", { surface: "coverage" }, { dedupeKey: "coverage_view", dedupeMs: 30_000 });
  }, []);

  async function onLookup(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setLookupPending(true);
    setSubmitMessage(null);
    try {
      const res = await lookupCoverageFn({ data: { username: query } });
      setLookupResult(res);
    } finally {
      setLookupPending(false);
    }
  }

  async function onSubmitUnindexed(username: string) {
    setSubmitMessage(null);
    const res = await addBoard({ data: { username } });
    if (res.ok) {
      setSubmitMessage(
        `Queued @${username} for bounded indexing. Check back after the next worker drain.`,
      );
    } else {
      setSubmitMessage(res.error);
    }
  }

  const heldOut = report.benchmark.heldOut;

  return (
    <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-5 px-3.5 py-4 sm:gap-6 sm:px-6 sm:py-8">
      <AppHeader subtitle="Index coverage" />

      <section className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-2xl space-y-2">
            <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">
              Coverage, freshness &amp; recall benchmark
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {report.populationDisclosure}
            </p>
          </div>
          <div className="flex flex-wrap gap-2 font-mono text-xs text-muted-foreground tabular-nums">
            <span className="rounded-md bg-secondary px-2.5 py-1">
              metric {report.metricVersion}
            </span>
            <span className="rounded-md bg-secondary px-2.5 py-1">
              query {report.queryVersion}
            </span>
            <span className="rounded-md bg-secondary px-2.5 py-1">
              {report.cohortVersion}
            </span>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-2 gap-4 border-t border-border/60 pt-4 sm:grid-cols-4">
          <div>
            <p className="text-xs text-muted-foreground">Eligible indexed</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-accent tabular-nums">
              {report.population.eligibleIndexed.toLocaleString("en-IN")}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              No global 10k cap
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Held-out recall</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-foreground tabular-nums">
              {formatPct(heldOut.recall)}
            </p>
            <p className="mt-0.5 font-mono text-xs text-muted-foreground tabular-nums">
              {heldOut.found}/{heldOut.sampleSize} known positives (target 95%)
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Freshness (p50 / p95)</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-foreground tabular-nums">
              {report.freshness.p50AgeHours !== null
                ? `${report.freshness.p50AgeHours}h`
                : "—"}{" "}
              /{" "}
              {report.freshness.p95AgeHours !== null
                ? `${report.freshness.p95AgeHours}h`
                : "—"}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              &gt;6h stale: {formatPct(report.freshness.staleOver6hShare)}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Eligibility controls</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-foreground tabular-nums">
              {report.population.excludedAutomation} / {report.population.suppressed}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              excluded bots · owner suppressed
            </p>
          </div>
        </div>
      </section>

      {/* Account index-status lookup (never fabricates rank 0 for unknown accounts) */}
      <section className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h2 className="font-display text-lg font-semibold">
              Check account index status
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Verify whether a GitHub handle is indexed, suppressed, excluded, or
              unindexed—and submit unindexed accounts to the bounded queue.
            </p>
          </div>
          <form onSubmit={onLookup} className="flex w-full max-w-md gap-2">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Check GitHub username…"
              className="font-mono"
            />
            <Button type="submit" disabled={lookupPending} className="shrink-0">
              <Search className="size-4" />
              {lookupPending ? "Checking…" : "Check"}
            </Button>
          </form>
        </div>

        {lookupResult ? (
          <div className="mt-4 rounded-xl bg-secondary/50 p-4 text-sm">
            {lookupResult.status === "indexed" ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="size-4 text-accent" />
                    <Link
                      to={profileRoute(lookupResult.username)}
                      params={{ username: lookupResult.username }}
                      className="font-mono font-semibold text-foreground hover:text-accent hover:underline"
                    >
                      @{lookupResult.username}
                    </Link>
                    <span className="rounded-md bg-heat-2/30 px-2 py-0.5 font-mono text-xs text-accent tabular-nums">
                      Rank #{lookupResult.rank12m} / {lookupResult.populationTotal}
                    </span>
                  </div>
                  <p className="font-mono text-xs text-muted-foreground tabular-nums">
                    Score {lookupResult.score12m} ({lookupResult.metricVersion}) ·{" "}
                    {lookupResult.total12m.toLocaleString("en-IN")} contributions ·
                    source {lookupResult.dataSource ?? "unknown"} (
                    {lookupResult.completeness ?? "unknown"})
                    {lookupResult.observedAt
                      ? ` · observed ${lookupResult.observedAt.slice(0, 16).replace("T", " ")} UTC`
                      : ""}
                  </p>
                </div>
                <Link
                  to="/settings"
                  search={{ username: lookupResult.username }}
                  className="text-xs font-medium text-accent hover:underline"
                >
                  Owner verification &amp; corrections
                </Link>
              </div>
            ) : lookupResult.status === "unindexed" ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-muted-foreground">
                  <Clock className="size-4 text-accent" />
                  <span>{lookupResult.message}</span>
                </div>
                <Button
                  size="sm"
                  onClick={() => void onSubmitUnindexed(lookupResult.username)}
                >
                  Enqueue @{lookupResult.username}
                </Button>
              </div>
            ) : lookupResult.status === "suppressed" ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <ShieldCheck className="size-4 text-accent" />
                <span>{lookupResult.message}</span>
              </div>
            ) : lookupResult.status === "excluded" ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <XCircle className="size-4 text-muted-foreground" />
                <span>
                  @{lookupResult.username} is marked{" "}
                  <span className="font-mono text-foreground">
                    {lookupResult.eligibilityState}
                  </span>{" "}
                  ({lookupResult.reasons.join(", ") || "reviewed"}). Owners can
                  appeal at{" "}
                  <Link
                    to="/settings"
                    search={{ username: lookupResult.username }}
                    className="text-accent hover:underline"
                  >
                    /settings
                  </Link>
                  .
                </span>
              </div>
            ) : (
              <p className="text-muted-foreground">{lookupResult.message}</p>
            )}
            {submitMessage ? (
              <p className="mt-2 text-xs text-accent">{submitMessage}</p>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* Held-out cohort breakdown & every disclosed miss */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-lg font-semibold">
              Held-out benchmark by cohort
            </h2>
            <span className="font-mono text-xs text-muted-foreground">
              {heldOut.benchmarkVersion}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {heldOut.disclaimer}
          </p>
          <div className="mt-4 divide-y divide-border/60 text-sm">
            {heldOut.byCohort.map((c) => (
              <div
                key={c.cohort}
                className="flex items-center justify-between gap-3 py-2.5"
              >
                <div>
                  <p className="font-medium text-foreground">{c.cohort}</p>
                  {c.missed.length > 0 ? (
                    <p className="font-mono text-xs text-muted-foreground">
                      Missed: {c.missed.map((u) => `@${u}`).join(", ")}
                    </p>
                  ) : null}
                </div>
                <div className="text-right font-mono tabular-nums">
                  <span className="font-semibold text-accent">
                    {formatPct(c.recall)}
                  </span>
                  <span className="ml-2 text-xs text-muted-foreground">
                    n={c.sampleSize}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-lg font-semibold">
              Discovery channels &amp; storage health
            </h2>
            <span className="inline-flex items-center gap-1.5 rounded-md bg-secondary px-2 py-0.5 font-mono text-xs text-muted-foreground">
              <Database className="size-3 text-accent" />
              {report.indexer.storage.source} (
              {report.indexer.storage.durable ? "durable" : "preview"})
            </span>
          </div>

          <div className="mt-4 space-y-4">
            <div className="divide-y divide-border/60 text-sm">
              {report.channels.length === 0 ? (
                <p className="py-3 text-muted-foreground">
                  No profiles hydrated yet.
                </p>
              ) : (
                report.channels.map((ch) => (
                  <div
                    key={ch.source}
                    className="flex items-center justify-between py-2"
                  >
                    <span className="font-mono text-xs text-foreground">
                      {ch.source}
                    </span>
                    <span className="font-mono text-xs font-semibold text-accent tabular-nums">
                      {ch.count.toLocaleString("en-IN")}
                    </span>
                  </div>
                ))
              )}
            </div>

            {report.indexer.capacity ? (
              <div className="rounded-xl bg-secondary/50 p-3.5 text-xs">
                <p className="font-medium text-foreground">
                  Capacity estimate ({report.indexer.capacity.basis})
                </p>
                <p className="mt-1 font-mono text-muted-foreground tabular-nums">
                  ~{report.indexer.capacity.estimatedProfilesPerRun} profiles/run · ~
                  {report.indexer.capacity.estimatedProfilesPerDay.toLocaleString("en-IN")}{" "}
                  profiles/day · avg batch latency{" "}
                  {report.indexer.capacity.observedAvgLatencyMs}ms
                </p>
              </div>
            ) : null}

            <div className="flex flex-wrap gap-3 pt-1 text-xs">
              <a
                href="/api/v1/leaderboard?limit=50"
                className="font-mono text-accent hover:underline"
              >
                /api/v1/leaderboard
              </a>
              <a
                href="/api/v1/leaderboard?limit=50&format=csv"
                className="font-mono text-accent hover:underline"
              >
                /api/v1/leaderboard?format=csv
              </a>
              <a
                href="/api/coverage"
                className="font-mono text-accent hover:underline"
              >
                /api/coverage
              </a>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
