import { useEffect } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  Download,
  GitMerge,
  GitPullRequest,
  MessageSquareCode,
  Tag,
} from "lucide-react";
import { AppHeader } from "./site-nav";
import { Button } from "@/components/ui/button";
import { trackEvent } from "@/lib/analytics/client";
import { downloadText } from "@/lib/github/download";
import { isoWeekInfo } from "@/lib/github/methodology";
import {
  mondayFromIsoWeek,
  weeklyRecapCardSvg,
  type WeeklyRecap,
} from "@/lib/github/weekly-recap";
import { isReservedRoute, profilePath, profileRoute } from "@/lib/github/username";

function shiftWeekKey(weekKey: string, deltaWeeks: number): string | null {
  const mon = mondayFromIsoWeek(weekKey);
  if (!mon) return null;
  const d = new Date(`${mon}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaWeeks * 7);
  return isoWeekInfo(d.toISOString().slice(0, 10)).weekKey;
}

export function WeeklyRecapView({
  recap,
  today,
}: {
  recap: WeeklyRecap;
  today: string;
}) {
  const prevWeek = shiftWeekKey(recap.period.weekKey, -1);
  const nextWeek = shiftWeekKey(recap.period.weekKey, 1);
  const currentWeek = isoWeekInfo(today).weekKey;
  const canGoNext = Boolean(nextWeek && nextWeek <= currentWeek);
  const weekTo = isReservedRoute(recap.username)
    ? "/u/$username/week"
    : "/$username/week";
  const maxDay = Math.max(1, ...recap.period.days.map((d) => d.count));

  useEffect(() => {
    trackEvent(
      "recap_view",
      { surface: "weekly_recap", window: "7d" },
      { dedupeKey: `recap_view:${recap.period.weekKey}`, dedupeMs: 30_000 },
    );
  }, [recap.period.weekKey]);

  return (
    <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-5 px-3.5 py-4 sm:gap-6 sm:px-6 sm:py-8">
      <AppHeader
        subtitle={`Weekly recap · ${recap.period.weekKey}`}
        activeUsername={recap.username}
        compareUsername={recap.username}
      />

      <section className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">
                {recap.displayName} · {recap.period.weekKey}
              </h1>
              <span className="rounded-md bg-secondary px-2 py-0.5 font-mono text-xs text-muted-foreground">
                {recap.period.isIncomplete ? "In progress" : "Complete week"}
              </span>
              <span className="rounded-md bg-heat-2/30 px-2 py-0.5 font-mono text-xs text-accent">
                metric {recap.metricVersion}
              </span>
            </div>
            <p className="font-mono text-xs text-muted-foreground tabular-nums">
              @{recap.username} · {recap.period.startDate} to{" "}
              {recap.period.endDate} UTC ({recap.period.daysObserved}/7 days
              observed) · as of {recap.asOf.slice(0, 16).replace("T", " ")} UTC
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {prevWeek ? (
              <Button asChild size="sm" variant="outline">
                <Link
                  to={weekTo}
                  params={{ username: recap.username }}
                  search={{ w: prevWeek }}
                >
                  <ArrowLeft className="size-3.5" />
                  {prevWeek}
                </Link>
              </Button>
            ) : null}
            {canGoNext && nextWeek ? (
              <Button asChild size="sm" variant="outline">
                <Link
                  to={weekTo}
                  params={{ username: recap.username }}
                  search={{ w: nextWeek }}
                >
                  {nextWeek}
                  <ArrowRight className="size-3.5" />
                </Link>
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              onClick={() =>
                downloadText(
                  `${recap.username}-${recap.period.weekKey}-recap.svg`,
                  "image/svg+xml",
                  weeklyRecapCardSvg(recap),
                )
              }
            >
              <Download className="size-3.5" />
              Share SVG
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link
                to={profileRoute(recap.username)}
                params={{ username: recap.username }}
              >
                Full profile
              </Link>
            </Button>
          </div>
        </div>

        {/* Core weekly metrics + honest prior-week comparison */}
        <div className="mt-5 grid grid-cols-2 gap-4 border-t border-border/60 pt-4 sm:grid-cols-4">
          <div>
            <p className="text-xs text-muted-foreground">Observed contributions</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-accent tabular-nums">
              {recap.period.totalContributions.toLocaleString("en-IN")}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {recap.delta.contributions !== null
                ? `${recap.delta.contributions >= 0 ? "+" : ""}${recap.delta.contributions} vs ${recap.priorPeriod?.weekKey}`
                : "No prior baseline"}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Active / Rest days</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-foreground tabular-nums">
              {recap.period.activeDays}d / {recap.period.restDays}d
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Sustainable rhythm view
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Peak day</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-foreground tabular-nums">
              {recap.period.bestDay
                ? recap.period.bestDay.count.toLocaleString("en-IN")
                : "0"}
            </p>
            <p className="mt-0.5 font-mono text-xs text-muted-foreground">
              {recap.period.bestDay?.date ?? "None"}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Indexed rank context</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-foreground tabular-nums">
              {recap.rankContext?.currentRank
                ? `#${recap.rankContext.currentRank}`
                : "—"}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {recap.rankContext?.rankDelta !== null &&
              recap.rankContext?.rankDelta !== undefined
                ? `${recap.rankContext.rankDelta >= 0 ? "+" : ""}${recap.rankContext.rankDelta} vs prior snapshot`
                : "From daily snapshots"}
            </p>
          </div>
        </div>

        <p className="mt-3 text-xs text-muted-foreground">{recap.delta.note}</p>
      </section>

      {/* Day-by-day UTC bar breakdown */}
      <section className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-display text-lg font-semibold">
            Daily cadence ({recap.period.startDate} – {recap.period.endDate})
          </h2>
          <CalendarDays className="size-4 text-accent" />
        </div>
        <div className="mt-4 grid grid-cols-7 gap-2">
          {recap.period.days.map((day) => {
            const pct =
              day.count > 0 ? Math.max(12, Math.round((day.count / maxDay) * 100)) : 4;
            return (
              <Link
                key={day.date}
                to={profileRoute(recap.username)}
                params={{ username: recap.username }}
                search={{ d: day.date }}
                className="group flex flex-col items-center gap-2 rounded-xl bg-secondary/40 p-2.5 transition-colors hover:bg-secondary"
              >
                <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                  {day.count}
                </span>
                <div className="flex h-24 w-full items-end justify-center">
                  <div
                    className={`w-full max-w-8 rounded-md transition-all ${
                      day.count > 0 ? "bg-accent group-hover:bg-heat-4" : "bg-heat-0"
                    }`}
                    style={{ height: `${pct}%` }}
                  />
                </div>
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {day.date.slice(5)}
                </span>
              </Link>
            );
          })}
        </div>
      </section>

      {/* Source-linked headlines + milestones + collaboration summary */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
          <h2 className="font-display text-lg font-semibold">
            Source-linked headlines
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Deterministic summary derived directly from observed calendar dates
            and public GitHub events. No AI narration or fabricated baselines.
          </p>
          <ul className="mt-4 divide-y divide-border/60 text-sm">
            {recap.headlines.map((h) => {
              const isExternal = h.evidenceUrl.startsWith("http");
              return (
                <li
                  key={h.id}
                  className="flex flex-col gap-1.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <p className="text-foreground">{h.text}</p>
                  {isExternal ? (
                    <a
                      href={h.evidenceUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 font-mono text-xs text-accent hover:underline"
                    >
                      {h.evidenceLabel}
                      <ArrowUpRight className="size-3" />
                    </a>
                  ) : (
                    <a
                      href={h.evidenceUrl}
                      className="inline-flex shrink-0 items-center gap-1 font-mono text-xs text-accent hover:underline"
                    >
                      {h.evidenceLabel}
                      <ArrowUpRight className="size-3" />
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <section className="space-y-4 rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
          <div>
            <h2 className="font-display text-lg font-semibold">
              Sustainable milestones &amp; collaboration
            </h2>
            <ul className="mt-3 space-y-2 text-sm text-muted-foreground">
              {recap.milestones.map((m, idx) => (
                <li key={idx} className="flex items-start gap-2">
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-accent" />
                  <span>{m}</span>
                </li>
              ))}
            </ul>
          </div>

          {recap.portfolioSummary ? (
            <div className="border-t border-border/60 pt-4">
              <p className="text-xs font-medium text-muted-foreground">
                Public collaboration in {recap.period.weekKey}
              </p>
              <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-lg bg-secondary/50 p-2.5">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <GitMerge className="size-3.5 text-accent" />
                    Merged
                  </div>
                  <p className="mt-1 font-mono text-lg font-semibold tabular-nums">
                    {recap.portfolioSummary.prsMerged ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-secondary/50 p-2.5">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <MessageSquareCode className="size-3.5 text-accent" />
                    Reviews
                  </div>
                  <p className="mt-1 font-mono text-lg font-semibold tabular-nums">
                    {recap.portfolioSummary.reviewsSubmitted ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-secondary/50 p-2.5">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <GitPullRequest className="size-3.5 text-accent" />
                    Issues
                  </div>
                  <p className="mt-1 font-mono text-lg font-semibold tabular-nums">
                    {recap.portfolioSummary.issuesParticipated ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-secondary/50 p-2.5">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Tag className="size-3.5 text-accent" />
                    Releases
                  </div>
                  <p className="mt-1 font-mono text-lg font-semibold tabular-nums">
                    {recap.portfolioSummary.releasesPublished ?? "—"}
                  </p>
                </div>
              </div>
              {recap.portfolioSummary.reposTouched.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {recap.portfolioSummary.reposTouched.map((repo) => (
                    <a
                      key={repo}
                      href={`https://github.com/${repo}`}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-md bg-secondary px-2 py-0.5 font-mono text-xs text-foreground hover:text-accent"
                    >
                      {repo}
                    </a>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="border-t border-border/60 pt-3 text-xs text-muted-foreground">
            Want this recap emailed weekly?{" "}
            <Link
              to="/settings"
              search={{ username: recap.username }}
              className="text-accent hover:underline"
            >
              Configure opt-in weekly digest
            </Link>{" "}
            ·{" "}
            <a
              href={`/api/weekly-card/${recap.username}.svg?w=${recap.period.weekKey}`}
              className="font-mono text-accent hover:underline"
            >
              SVG Card API
            </a>{" "}
            ·{" "}
            <a
              href={`${profilePath(recap.username)}/week?w=${recap.period.weekKey}`}
              className="font-mono text-muted-foreground hover:text-foreground"
            >
              Permalink
            </a>
          </div>
        </section>
      </div>
    </div>
  );
}
