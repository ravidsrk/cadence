import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRight,
  Bookmark,
  BookmarkCheck,
  CalendarRange,
  GitMerge,
  GitPullRequest,
  History,
  MessageSquareCode,
  ShieldCheck,
  Tag,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  getContributionPortfolioFn,
  getProfileHistoryFn,
} from "@/lib/github/api";
import { computeWeeklyRhythm } from "@/lib/github/methodology";
import type { ContributionPortfolio } from "@/lib/github/portfolio";
import type {
  DailyProfileSnapshotPoint,
  SnapshotRankPoint,
} from "@/lib/github/snapshots";
import type { CalendarPayload } from "@/lib/github/types";
import { isReservedRoute } from "@/lib/github/username";
import {
  addWatchlistUser,
  isUserWatched,
  readWatchlist,
  removeWatchlistUser,
  type WatchlistEntry,
} from "@/lib/github/watchlist";
import { cn } from "@/lib/utils";

export function PortfolioAndRhythmSection({
  calendar,
  today,
}: {
  calendar: CalendarPayload;
  today: string;
}) {
  const login = calendar.profile.login;
  const weekRoute = isReservedRoute(login)
    ? "/u/$username/week"
    : "/$username/week";

  const [targetDaysPerWeek, setTargetDaysPerWeek] = useState(3);
  const [portfolio, setPortfolio] = useState<ContributionPortfolio | null>(null);
  const [portfolioLoading, setPortfolioLoading] = useState(false);
  const [portfolioError, setPortfolioError] = useState<string | null>(null);
  const [history, setHistory] = useState<{
    daily: DailyProfileSnapshotPoint[];
    ranks: SnapshotRankPoint[];
  } | null>(null);
  const [watchlist, setWatchlist] = useState<WatchlistEntry[]>([]);

  useEffect(() => {
    setWatchlist(readWatchlist());
    setPortfolio(null);
    setPortfolioError(null);
    void getProfileHistoryFn({ data: { username: login } })
      .then((res) => setHistory(res))
      .catch(() => setHistory(null));
  }, [login]);

  const weeklyRhythm = useMemo(
    () => computeWeeklyRhythm(calendar.days, { targetDaysPerWeek }),
    [calendar.days, targetDaysPerWeek],
  );

  const watched = isUserWatched(login, watchlist);

  async function loadPortfolio() {
    if (portfolioLoading) return;
    setPortfolioLoading(true);
    setPortfolioError(null);
    try {
      const res = await getContributionPortfolioFn({
        data: { username: login, today, windowDays: 30 },
      });
      setPortfolio(res);
    } catch {
      setPortfolioError("Could not load public collaboration portfolio.");
    } finally {
      setPortfolioLoading(false);
    }
  }

  function toggleWatch() {
    if (watched) {
      setWatchlist(removeWatchlistUser(login));
    } else {
      const res = addWatchlistUser(login, {
        lastObserved: {
          total12m: calendar.stats.total,
          score12m: 0,
          streak: calendar.stats.currentStreak,
          observedAt: calendar.provenance?.observedAt ?? new Date().toISOString(),
        },
      });
      setWatchlist(res.entries);
    }
  }

  return (
    <section
      data-section="portfolio-and-rhythm"
      className="space-y-4 sm:space-y-5"
    >
      {/* Quick Action Bar: Weekly Recap, Private Watchlist, Ownership Verification */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-card p-4 shadow-[var(--shadow-border)]">
        <div className="space-y-0.5">
          <p className="text-sm font-semibold text-foreground">
            Weekly review &amp; peer tools
          </p>
          <p className="text-xs text-muted-foreground">
            Inspect source-linked weekly changes, save privately to this browser,
            or verify profile ownership.
            {calendar.provenance ? (
              <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                · {calendar.provenance.dataSource} ({calendar.provenance.completeness},{" "}
                {calendar.provenance.metricVersion})
              </span>
            ) : null}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild size="sm" variant="outline">
            <Link to={weekRoute} params={{ username: login }}>
              <CalendarRange className="size-3.5 text-accent" />
              Weekly recap
            </Link>
          </Button>
          <Button
            type="button"
            size="sm"
            variant={watched ? "default" : "outline"}
            onClick={toggleWatch}
          >
            {watched ? (
              <BookmarkCheck className="size-3.5" />
            ) : (
              <Bookmark className="size-3.5 text-accent" />
            )}
            {watched ? "In private watchlist" : "Save to watchlist"}
          </Button>
          <Button asChild size="sm" variant="ghost">
            <Link to="/settings" search={{ username: login }}>
              <ShieldCheck className="size-3.5 text-muted-foreground" />
              Own this profile?
            </Link>
          </Button>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Sustainable Weekly Rhythm View (#16) */}
        <div className="rounded-2xl bg-card p-4 shadow-[var(--shadow-border)] sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="font-display text-lg font-semibold">
                Weekly sustainable rhythm
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Evaluates ISO weeks meeting your active-day target so weekends
                and rest days never break your streak.
              </p>
            </div>
            <div className="inline-flex items-center gap-1 rounded-lg bg-secondary p-1 font-mono text-[11px]">
              {[1, 3, 5].map((daysTarget) => (
                <button
                  key={daysTarget}
                  type="button"
                  onClick={() => setTargetDaysPerWeek(daysTarget)}
                  className={cn(
                    "rounded-md px-2 py-0.5 transition-colors",
                    targetDaysPerWeek === daysTarget
                      ? "bg-card font-semibold text-accent"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {daysTarget}d/wk
                </button>
              ))}
            </div>
          </div>

          <div className="mt-4 grid grid-cols-3 gap-3 border-t border-border/60 pt-3.5">
            <div>
              <p className="text-xs text-muted-foreground">Week streak</p>
              <p className="mt-1 font-mono text-xl font-semibold text-accent tabular-nums">
                {weeklyRhythm.currentWeekStreak}w
              </p>
              <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
                best {weeklyRhythm.longestWeekStreak}w
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Target met</p>
              <p className="mt-1 font-mono text-xl font-semibold text-foreground tabular-nums">
                {Math.round(weeklyRhythm.targetMetRatio * 100)}%
              </p>
              <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {weeklyRhythm.targetMetWeeks}/{weeklyRhythm.totalWeeks} wks
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Avg active / wk</p>
              <p className="mt-1 font-mono text-xl font-semibold text-foreground tabular-nums">
                {weeklyRhythm.averageActiveDaysPerWeek}d
              </p>
              <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {Math.round(weeklyRhythm.weekendContributionShare * 100)}% weekend
              </p>
            </div>
          </div>

          {/* Compact 26-week visual bar strip */}
          <div className="mt-4 flex items-end gap-1" aria-label="Last 26 weeks activity">
            {weeklyRhythm.weeks.slice(-26).map((w) => (
              <div
                key={w.weekKey}
                title={`${w.weekKey}: ${w.activeDays} active days · ${w.totalContributions} contributions`}
                className={cn(
                  "h-7 flex-1 rounded-xs transition-colors",
                  w.meetsTarget
                    ? "bg-accent"
                    : w.activeDays > 0
                      ? "bg-heat-2"
                      : "bg-heat-0",
                )}
              />
            ))}
          </div>

          {/* Snapshot rank history when available (#13) */}
          {history && history.ranks.length > 0 ? (
            <div className="mt-4 border-t border-border/60 pt-3">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
                  <History className="size-3.5 text-accent" />
                  Recorded rank snapshots
                </span>
                <span className="font-mono text-foreground tabular-nums">
                  Latest #{history.ranks[history.ranks.length - 1]!.rank} /{" "}
                  {history.ranks[history.ranks.length - 1]!.populationCount} (
                  {history.ranks[history.ranks.length - 1]!.snapshotDate})
                </span>
              </div>
            </div>
          ) : null}
        </div>

        {/* On-Demand Public Contribution Portfolio (#18) */}
        <div className="rounded-2xl bg-card p-4 shadow-[var(--shadow-border)] sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="font-display text-lg font-semibold">
                Contribution portfolio (30d public)
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Separates PRs opened, PRs merged, code reviews, issues, and
                public releases with direct source links.
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={portfolioLoading}
              onClick={() => void loadPortfolio()}
            >
              {portfolioLoading
                ? "Loading…"
                : portfolio
                  ? "Refresh 30d"
                  : "Load portfolio"}
            </Button>
          </div>

          {portfolioError ? (
            <p className="mt-3 text-xs text-muted-foreground">{portfolioError}</p>
          ) : !portfolio ? (
            <p className="mt-4 rounded-xl bg-secondary/45 p-3.5 text-xs text-muted-foreground">
              Loaded on demand to protect GitHub API budgets. Click{" "}
              <strong className="text-foreground">Load portfolio</strong> to
              inspect @{login}&apos;s public code reviews, merged PRs, issues,
              and releases from the past 30 days.
            </p>
          ) : (
            <div className="mt-4 space-y-3 border-t border-border/60 pt-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="rounded-md bg-heat-2/30 px-2 py-0.5 font-medium text-accent">
                  Observed role: {portfolio.roleSummary.primaryRole}
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {portfolio.completeness} · {portfolio.from} – {portfolio.to}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-lg bg-secondary/50 p-2">
                  <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    <GitMerge className="size-3 text-accent" />
                    PRs merged
                  </div>
                  <p className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                    {portfolio.counts.prsMerged ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-secondary/50 p-2">
                  <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    <MessageSquareCode className="size-3 text-accent" />
                    Reviews
                  </div>
                  <p className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                    {portfolio.counts.reviewsSubmitted ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-secondary/50 p-2">
                  <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    <GitPullRequest className="size-3 text-accent" />
                    PRs opened
                  </div>
                  <p className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                    {portfolio.counts.prsOpened ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-secondary/50 p-2">
                  <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    <Tag className="size-3 text-accent" />
                    Issues / Rel
                  </div>
                  <p className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                    {portfolio.counts.issuesParticipated ?? "—"} /{" "}
                    {portfolio.counts.releasesPublished ?? "—"}
                  </p>
                </div>
              </div>

              {portfolio.items.length > 0 ? (
                <ul className="max-h-48 divide-y divide-border/50 overflow-y-auto text-xs">
                  {portfolio.items.slice(0, 8).map((item) => (
                    <li
                      key={item.id}
                      className="flex items-center justify-between gap-2 py-1.5"
                    >
                      <div className="min-w-0">
                        <span className="mr-1.5 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-accent">
                          {item.kind.replace("_", " ")}
                        </span>
                        <a
                          href={item.htmlUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="truncate text-foreground hover:text-accent hover:underline"
                        >
                          {item.title}
                        </a>
                        <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">
                          {item.repo}
                        </span>
                      </div>
                      <a
                        href={item.htmlUrl}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`Open ${item.title} on GitHub`}
                        className="shrink-0 text-muted-foreground hover:text-accent"
                      >
                        <ArrowUpRight className="size-3.5" />
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}

              {portfolio.notes.length > 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  {portfolio.notes.join(" ")}
                </p>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
