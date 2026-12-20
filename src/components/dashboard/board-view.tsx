import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { format, parseISO } from "date-fns";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  CalendarDays,
  Compass,
  Download,
  Flame,
  GitFork,
  Info,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Star,
  Swords,
  TrendingDown,
  TrendingUp,
  Trophy,
  Users,
  X,
} from "lucide-react";
import { trackEvent } from "@/lib/analytics/client";
import {
  addBoard,
  discoverTrending,
  discoverTrendingRepos,
  getBoard,
  getBuilderPortfolio,
} from "@/lib/github/api";
import type { IndexerStatus } from "@/lib/github/indexer.server";
import {
  BOARD_COHORTS,
  boardSearchFromState,
  classifyTier,
  parseBoardCohort,
  parseBoardSort,
  parseBoardWindow,
  type BoardEntry,
  type BoardSort,
  type BoardWindow,
  type BuilderArchetypeId,
  type ScoreBreakdown,
} from "@/lib/github/board";
import type { RankMovement } from "@/lib/github/snapshots";
import type {
  BuilderPortfolioResult,
  TrendingDeveloperItem,
  TrendingRepositoryItem,
} from "@/lib/github/treg.server";
import { profileRoute } from "@/lib/github/username";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { AppHeader } from "./site-nav";
import { Podium3DStage, Tilt3DCard } from "./skyline-3d";
import { MiniHeatStrip } from "./visual-metrics";
import { cn } from "@/lib/utils";

function formatCount(n: number) {
  return n.toLocaleString("en-IN");
}

const WINDOWS: { id: BoardWindow; label: string; sub: string }[] = [
  { id: "7d", label: "7D", sub: "Last 7 days" },
  { id: "30d", label: "30D", sub: "Last 30 days" },
  { id: "90d", label: "90D", sub: "Last 90 days" },
  { id: "12m", label: "12M", sub: "Full year" },
];

const SORTS: { id: BoardSort; label: string; shortLabel?: string }[] = [
  { id: "score", label: "Cadence Score", shortLabel: "Score" },
  { id: "momentum", label: "Momentum", shortLabel: "Momentum" },
  { id: "streak", label: "Streak" },
  { id: "consistency", label: "Consistency" },
  { id: "volume", label: "Volume" },
  { id: "peak", label: "Peak day", shortLabel: "Peak" },
  { id: "active", label: "Active days", shortLabel: "Active" },
];

const ARCHETYPE_META: Record<
  BuilderArchetypeId,
  { badge: string; tone: string }
> = {
  relentless: {
    badge: "Relentless",
    tone: "bg-heat-4/20 text-accent ring-1 ring-heat-4/40",
  },
  surging: {
    badge: "Surging",
    tone: "bg-heat-3/20 text-accent ring-1 ring-heat-3/40",
  },
  marathoner: {
    badge: "Marathon",
    tone: "bg-heat-2/35 text-foreground ring-1 ring-heat-2/50",
  },
  "high-output": {
    badge: "Heavy",
    tone: "bg-secondary text-foreground ring-1 ring-border",
  },
  "peak-striker": {
    badge: "Striker",
    tone: "bg-secondary text-muted-foreground ring-1 ring-border",
  },
  steady: {
    badge: "Steady",
    tone: "bg-secondary/70 text-muted-foreground ring-1 ring-border/60",
  },
};

export function BoardView({
  entries: initialEntries,
  asOf,
  metricVersion = "v1",
  cohortVersion = "cohorts-v2",
  populationTotal = 0,
  total = 0,
  hasMore: initialHasMore = false,
  nextCursor: initialNextCursor = null,
  cohortCounts = {},
  indexer = null,
  sort: sortFromUrl,
  window: windowFromUrl,
  cohort: cohortFromUrl,
  archetype: archetypeFromUrl,
  searchQuery: searchFromUrl,
  date,
  today,
}: {
  entries: BoardEntry[];
  asOf?: string;
  metricVersion?: string;
  cohortVersion?: string;
  populationTotal?: number;
  total?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
  cohortCounts?: Record<string, number>;
  indexer?: IndexerStatus | null;
  sort?: BoardSort;
  window?: BoardWindow;
  cohort?: string;
  archetype?: BuilderArchetypeId;
  searchQuery?: string;
  date?: string;
  today: string;
}) {
  const [entries, setEntries] = useState(initialEntries);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [nextCursor, setNextCursor] = useState<string | null>(initialNextCursor);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    trackEvent(
      "board_view",
      {
        surface: "board",
        window: windowFromUrl ?? "12m",
        ...(cohortFromUrl ? { cohort: cohortFromUrl } : {}),
      },
      { dedupeKey: `board_view:${windowFromUrl ?? "12m"}:${cohortFromUrl ?? "all"}`, dedupeMs: 30_000 },
    );
  }, [cohortFromUrl, windowFromUrl]);

  useEffect(() => {
    setEntries(initialEntries);
    setHasMore(initialHasMore);
    setNextCursor(initialNextCursor);
  }, [initialEntries, initialHasMore, initialNextCursor]);

  const navigate = useNavigate();
  const router = useRouter();
  const sort = date ? "day" : parseBoardSort(sortFromUrl);
  const activeWindow = parseBoardWindow(windowFromUrl);
  const activeCohort = parseBoardCohort(cohortFromUrl);
  const activeArchetype = archetypeFromUrl ?? "all";

  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [datePopoverOpen, setDatePopoverOpen] = useState(false);
  const [searchDraft, setSearchDraft] = useState(searchFromUrl ?? "");
  const [showFormula, setShowFormula] = useState(false);
  const [showTrending, setShowTrending] = useState(false);
  const [trendingMode, setTrendingMode] = useState<
    "developers" | "repositories"
  >("developers");
  const [trendingLang, setTrendingLang] = useState("");
  const [trendingLoading, setTrendingLoading] = useState(false);
  const [trendingSource, setTrendingSource] = useState<string | null>(null);
  const [trendingItems, setTrendingItems] = useState<TrendingDeveloperItem[]>(
    [],
  );
  const [trendingRepos, setTrendingRepos] = useState<TrendingRepositoryItem[]>(
    [],
  );
  const [expandedUser, setExpandedUser] = useState<string | null>(null);
  const [portfolios, setPortfolios] = useState<
    Record<string, BuilderPortfolioResult>
  >({});
  const [portfolioLoading, setPortfolioLoading] = useState<string | null>(null);
  const [comparePair, setComparePair] = useState<string[]>([]);
  const selected = date ? parseISO(date) : undefined;

  useEffect(() => {
    setSearchDraft(searchFromUrl ?? "");
  }, [searchFromUrl]);

  // Preserve exact authoritative server order (#4) — never re-sort loaded rows in the browser
  const validEntries = useMemo(
    () => entries.filter((r) => !r.error),
    [entries],
  );

  async function loadTrending(
    lang: string,
    syncToBoard = false,
    modeOverride?: "developers" | "repositories",
  ) {
    const mode = modeOverride ?? trendingMode;
    setTrendingLoading(true);
    setTrendingLang(lang);
    try {
      if (mode === "repositories") {
        const res = await discoverTrendingRepos({
          data: {
            language: lang || undefined,
            since: "daily",
            syncToBoard,
          },
        });
        setTrendingRepos(res.repositories);
        setTrendingSource(res.source);
        if (syncToBoard && res.enqueued > 0) {
          setMessage(
            `Queued ${res.enqueued} trending repo maintainers for background indexing.`,
          );
        }
      } else {
        const res = await discoverTrending({
          data: {
            language: lang || undefined,
            since: "daily",
            syncToBoard,
          },
        });
        setTrendingItems(res.developers);
        setTrendingSource(res.source);
        if (syncToBoard && res.enqueued > 0) {
          setMessage(
            `Queued ${res.enqueued} trending builders for background indexing.`,
          );
        }
      }
    } catch {
      // ignore
    } finally {
      setTrendingLoading(false);
    }
  }

  async function toggleExpandUser(login: string) {
    const next = expandedUser === login ? null : login;
    setExpandedUser(next);
    if (next && !portfolios[next.toLowerCase()]) {
      setPortfolioLoading(next.toLowerCase());
      try {
        const res = await getBuilderPortfolio({ data: { username: next } });
        setPortfolios((prev) => ({ ...prev, [next.toLowerCase()]: res }));
      } catch {
        // ignore
      } finally {
        setPortfolioLoading(null);
      }
    }
  }

  async function loadMore() {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const page = await getBoard({
        data: {
          sort: date ? "day" : sort,
          window: activeWindow,
          date,
          cohort: activeCohort || undefined,
          archetype: activeArchetype === "all" ? undefined : activeArchetype,
          q: searchFromUrl || undefined,
          cursor: nextCursor ?? undefined,
          offset: nextCursor ? undefined : entries.length,
        },
      });
      setEntries((prev) => {
        const seen = new Set(prev.map((e) => e.username.toLowerCase()));
        return [
          ...prev,
          ...page.entries.filter((e) => !seen.has(e.username.toLowerCase())),
        ];
      });
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
    } catch {
      setMessage("Could not load more builders. Try again.");
    } finally {
      setLoadingMore(false);
    }
  }

  function toggleCompareUser(login: string) {
    setComparePair((prev) => {
      if (prev.includes(login)) return prev.filter((u) => u !== login);
      if (prev.length >= 2) return [prev[1]!, login];
      return [...prev, login];
    });
  }

  const boardPulse = useMemo(() => {
    if (validEntries.length === 0) {
      return {
        totalCommits: 0,
        activeStreaks: 0,
        topSurger: null as BoardEntry | null,
      };
    }
    const totalCommits = validEntries.reduce((s, r) => s + r.total, 0);
    const activeStreaks = validEntries.filter((r) => r.streak > 0).length;
    let topSurger: BoardEntry | null = null;
    for (const r of validEntries) {
      if (
        r.momentumDelta !== null &&
        r.momentumDelta > 0 &&
        (!topSurger || (r.momentumDelta ?? 0) > (topSurger.momentumDelta ?? 0))
      ) {
        topSurger = r;
      }
    }
    return { totalCommits, activeStreaks, topSurger };
  }, [validEntries]);

  function metricScore(row: BoardEntry): number {
    if (date) return row.selectedDayCount ?? row.byDate[date] ?? 0;
    if (sort === "score") return row.score.total;
    if (sort === "momentum") return Math.max(0, (row.momentumDelta ?? 0) + 100);
    if (sort === "peak") return row.bestDay?.count ?? 0;
    if (sort === "streak") return row.streak;
    if (sort === "volume") return row.total;
    if (sort === "active") return row.activeDays;
    if (sort === "consistency") return Math.round(row.consistency * 100);
    return row.score.total;
  }

  function metricPrimaryLabel(row: BoardEntry): {
    value: string;
    sub: string;
  } {
    if (date) {
      return {
        value: formatCount(row.selectedDayCount ?? row.byDate[date] ?? 0),
        sub: format(parseISO(date), "d MMM"),
      };
    }
    if (sort === "score") {
      return {
        value: `${row.score.total}`,
        sub: `Cadence pts · ${Math.round(row.consistency * 100)}% active`,
      };
    }
    if (sort === "momentum") {
      const m = row.momentumDelta;
      return {
        value: m !== null ? `${m >= 0 ? "+" : ""}${m}%` : "—",
        sub: `${formatCount(row.total)} in ${activeWindow}`,
      };
    }
    if (sort === "streak") {
      return { value: `${row.streak}d`, sub: `Best ${row.longest}d` };
    }
    if (sort === "volume") {
      return { value: formatCount(row.total), sub: `${row.activeDays}d active` };
    }
    if (sort === "active") {
      return {
        value: `${row.activeDays}d`,
        sub: `${Math.round(row.consistency * 100)}% consistency`,
      };
    }
    if (sort === "consistency") {
      return {
        value: `${Math.round(row.consistency * 100)}%`,
        sub: `${row.activeDays} active days`,
      };
    }
    return {
      value: row.bestDay ? formatCount(row.bestDay.count) : "—",
      sub: row.bestDay
        ? format(parseISO(row.bestDay.date), "d MMM yyyy")
        : "Peak day",
    };
  }

  const podium = validEntries.slice(0, 3);
  const leaderLogin = podium[0]?.profile?.login ?? podium[0]?.username;
  const maxScore = Math.max(1, ...validEntries.map((r) => metricScore(r)));
  const heatStripDays =
    activeWindow === "7d" ? 7 : activeWindow === "30d" ? 18 : 20;

  function go(next: {
    sort?: BoardSort;
    date?: string | null;
    window?: BoardWindow;
    cohort?: string;
    archetype?: BuilderArchetypeId | "all";
    q?: string;
  }) {
    const nextSort = next.sort ?? (date ? "score" : sort);
    const nextDate = next.date === null ? undefined : (next.date ?? date);
    const nextWindow = next.window ?? activeWindow;
    const nextCohort = next.cohort !== undefined ? next.cohort : activeCohort;
    const nextArchetype =
      next.archetype !== undefined ? next.archetype : activeArchetype;
    const nextQ = next.q !== undefined ? next.q : searchFromUrl;
    void navigate({
      to: "/board",
      search: boardSearchFromState({
        sort: nextDate ? "day" : nextSort,
        date: nextDate,
        window: nextWindow,
        cohort: nextCohort,
        archetype: nextArchetype,
        q: nextQ,
      }),
    });
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setMessage(null);
    try {
      const result = await addBoard({ data: { username: draft } });
      if (!result.ok) {
        setMessage(result.error);
        return;
      }
      setDraft("");
      if (result.jobStatus.status === "already_fresh") {
        setMessage("Profile is already fresh on the board.");
      } else if (result.jobStatus.status === "queued" && result.jobStatus.coalesced) {
        setMessage("Already queued for background indexing.");
      } else {
        setMessage(
          result.already
            ? "Queued bounded refresh for builder."
            : "Added to board and queued for full GraphQL enrichment.",
        );
      }
      await router.invalidate();
    } catch {
      setMessage("Could not add that profile.");
    } finally {
      setPending(false);
    }
  }

  function onSearchSubmit(event: FormEvent) {
    event.preventDefault();
    go({ q: searchDraft.trim() });
  }

  const activeCohortDef = BOARD_COHORTS.find((c) => c.id === activeCohort);
  const csvExportHref = `/api/v1/leaderboard?format=csv&window=${activeWindow}&sort=${sort}${activeCohort ? `&cohort=${encodeURIComponent(activeCohort)}` : ""}${date ? `&date=${date}` : ""}`;

  return (
    <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-4 overflow-x-hidden px-3.5 py-4 sm:gap-6 sm:px-6 sm:py-8">
      <header className="flex flex-col gap-3.5 sm:gap-5">
        <AppHeader subtitle="Shipping index" />

        {/* Hero Header + Add to Board + Window Pulse */}
        <div className="flex flex-col gap-4 rounded-2xl bg-card p-4 shadow-[var(--shadow-border)] sm:p-6">
          <div className="flex flex-col gap-3.5 lg:flex-row lg:items-center lg:justify-between">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="font-display text-xl font-bold tracking-tight sm:text-3xl">
                  Shipping leaderboard
                </h1>
                <span className="rounded-md bg-heat-2/35 px-2.5 py-0.5 font-mono text-xs font-medium text-accent tabular-nums">
                  {formatCount(populationTotal || total || validEntries.length)} indexed
                </span>
                <button
                  type="button"
                  onClick={() => setShowFormula((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <Info className="size-3 text-accent" />
                  <span>Score {metricVersion}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = !showTrending;
                    setShowTrending(next);
                    if (next && trendingItems.length === 0) {
                      void loadTrending(trendingLang, false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-md bg-accent/15 px-2.5 py-0.5 text-xs font-semibold text-accent transition-colors hover:bg-accent/25"
                >
                  <Compass className="size-3" />
                  <span>Discover Trending</span>
                </button>
                <Link
                  to="/coverage"
                  className="inline-flex items-center gap-1 rounded-md bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <ShieldCheck className="size-3 text-accent" />
                  <span>Coverage</span>
                </Link>
                <Link
                  to="/communities"
                  className="inline-flex items-center gap-1 rounded-md bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <Users className="size-3 text-accent" />
                  <span>Communities</span>
                </Link>
                <a
                  href={csvExportHref}
                  className="inline-flex items-center gap-1 rounded-md bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <Download className="size-3 text-accent" />
                  <span>CSV</span>
                </a>
              </div>
              <p className="text-xs text-muted-foreground sm:text-sm">
                Server-ranked across the indexed population by observed GitHub
                contribution rhythm. Ranks apply to indexed accounts as of{" "}
                <span className="font-mono text-foreground">
                  {asOf ? asOf.slice(0, 16).replace("T", " ") + " UTC" : today}
                </span>
                .
              </p>
            </div>

            <div className="w-full max-w-md">
              <form onSubmit={onSubmit} className="flex items-start gap-2">
                <div className="relative min-w-0 flex-1">
                  <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center font-mono text-xs text-muted-foreground select-none">
                    github.com/
                  </span>
                  <Input
                    value={draft}
                    onChange={(e) => {
                      setDraft(e.target.value);
                      setMessage(null);
                    }}
                    placeholder="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="pl-[6.4rem] font-mono"
                  />
                </div>
                <Button type="submit" disabled={pending} className="shrink-0">
                  <Plus />
                  <span className="sm:hidden">{pending ? "…" : "Add"}</span>
                  <span className="hidden sm:inline">
                    {pending ? "Adding…" : "Add builder"}
                  </span>
                </Button>
              </form>
              {message ? (
                <p className="mt-1.5 text-xs text-accent">{message}</p>
              ) : null}
            </div>
          </div>

          {/* Board Pulse Strip */}
          <div className="grid grid-cols-2 gap-3 border-t border-border/60 pt-3.5 sm:grid-cols-4 sm:divide-x sm:divide-border/60 sm:gap-0">
            <div className="sm:pr-4">
              <p className="text-xs font-medium text-muted-foreground">
                Active population
              </p>
              <p className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums sm:text-base">
                {formatCount(total)}{" "}
                <span className="font-sans text-xs font-normal text-muted-foreground">
                  matching ({activeCohort || "all"})
                </span>
              </p>
            </div>
            <div className="sm:px-4">
              <p className="text-xs font-medium text-muted-foreground">
                Loaded page output ({date ? "Day" : activeWindow.toUpperCase()})
              </p>
              <p className="mt-0.5 font-mono text-sm font-semibold text-accent tabular-nums sm:text-base">
                {formatCount(boardPulse.totalCommits)}{" "}
                <span className="font-sans text-xs font-normal text-muted-foreground">
                  contributions
                </span>
              </p>
            </div>
            <div className="sm:px-4">
              <p className="text-xs font-medium text-muted-foreground">
                Live streaks (page)
              </p>
              <p className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums sm:text-base">
                {boardPulse.activeStreaks}/{validEntries.length}{" "}
                <span className="font-sans text-xs font-normal text-muted-foreground">
                  active now
                </span>
              </p>
            </div>
            <div className="sm:pl-4">
              <p className="text-xs font-medium text-muted-foreground">
                Top surge (page)
              </p>
              {boardPulse.topSurger ? (
                <Link
                  to={profileRoute(
                    boardPulse.topSurger.profile?.login ??
                      boardPulse.topSurger.username,
                  )}
                  params={{
                    username:
                      boardPulse.topSurger.profile?.login ??
                      boardPulse.topSurger.username,
                  }}
                  className="mt-0.5 inline-flex items-center gap-1 font-mono text-sm font-semibold text-accent hover:underline sm:text-base"
                >
                  @{boardPulse.topSurger.profile?.login ??
                    boardPulse.topSurger.username}
                  <span className="text-xs tabular-nums">
                    (+{boardPulse.topSurger.momentumDelta}%)
                  </span>
                </Link>
              ) : (
                <p className="mt-0.5 text-sm text-muted-foreground">
                  Steady pace
                </p>
              )}
            </div>
          </div>

          {/* Expandable Cadence Score Formula Card */}
          {showFormula ? (
            <div className="rounded-xl border border-border/80 bg-secondary/35 p-3.5 text-xs">
              <div className="flex items-center justify-between gap-2 pb-2.5">
                <p className="font-display text-sm font-semibold text-foreground">
                  Composite Cadence Score {metricVersion} (0–100 pts)
                </p>
                <button
                  type="button"
                  onClick={() => setShowFormula(false)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-4">
                <div className="rounded-lg bg-card p-3 shadow-[var(--shadow-border)]">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-accent">
                      1. Consistency
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      35 pts
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Active days divided by total days in the selected{" "}
                    {activeWindow} window.
                  </p>
                </div>
                <div className="rounded-lg bg-card p-3 shadow-[var(--shadow-border)]">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-heat-3">
                      2. Streak durability
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      25 pts
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Blends active streak (55%) with longest sustained run (45%)
                    in window.
                  </p>
                </div>
                <div className="rounded-lg bg-card p-3 shadow-[var(--shadow-border)]">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-heat-2">
                      3. Log output
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      25 pts
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Log-scaled daily contribution rate with diminishing returns.
                  </p>
                </div>
                <div className="rounded-lg bg-card p-3 shadow-[var(--shadow-border)]">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-muted-foreground">
                      4. Anti-spike rhythm
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      15 pts
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Penalizes single-day bulk dumps. Observed rhythm only—not a
                    productivity or quality judgment.
                  </p>
                </div>
              </div>
            </div>
          ) : null}

          {/* Expandable Live Trending Discovery Drawer */}
          {showTrending ? (
            <div className="rounded-xl border border-accent/35 bg-secondary/40 p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 font-display text-sm font-semibold text-foreground">
                    <Compass className="size-3.5 text-accent" />
                    Live Discovery
                  </span>
                  <div className="inline-flex rounded-lg bg-card p-0.5 shadow-[var(--shadow-border)]">
                    <button
                      type="button"
                      onClick={() => {
                        setTrendingMode("developers");
                        if (trendingItems.length === 0) {
                          void loadTrending(trendingLang, false, "developers");
                        }
                      }}
                      className={cn(
                        "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                        trendingMode === "developers"
                          ? "bg-accent text-accent-foreground font-semibold"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Trending Builders
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTrendingMode("repositories");
                        if (trendingRepos.length === 0) {
                          void loadTrending(
                            trendingLang,
                            false,
                            "repositories",
                          );
                        }
                      }}
                      className={cn(
                        "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                        trendingMode === "repositories"
                          ? "bg-accent text-accent-foreground font-semibold"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Trending Repos
                    </button>
                  </div>
                  {trendingSource ? (
                    <span className="rounded-md bg-accent/15 px-2 py-0.5 font-mono text-[10px] text-accent">
                      via {trendingSource}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { id: "", label: "All" },
                    { id: "typescript", label: "TypeScript" },
                    { id: "python", label: "Python" },
                    { id: "rust", label: "Rust" },
                    { id: "go", label: "Go" },
                  ].map((lang) => (
                    <button
                      key={lang.id || "all"}
                      type="button"
                      disabled={trendingLoading}
                      onClick={() => {
                        setTrendingLang(lang.id);
                        void loadTrending(lang.id, false, trendingMode);
                      }}
                      className={cn(
                        "rounded-lg px-2 py-0.5 text-xs font-medium transition-colors",
                        trendingLang === lang.id
                          ? "bg-accent text-accent-foreground font-semibold"
                          : "bg-card text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {lang.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={trendingLoading}
                    onClick={() =>
                      void loadTrending(trendingLang, true, trendingMode)
                    }
                    className="rounded-lg bg-accent/20 px-2.5 py-0.5 text-xs font-semibold text-accent transition-colors hover:bg-accent/30 disabled:opacity-50"
                  >
                    {trendingLoading ? "Queueing…" : "+ Queue for Indexing"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowTrending(false)}
                    className="ml-1 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              </div>

              {trendingMode === "developers" ? (
                trendingLoading && trendingItems.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">
                    Discovering trending builders…
                  </p>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {trendingItems.slice(0, 9).map((dev) => (
                      <div
                        key={dev.username}
                        className="flex items-center justify-between gap-2.5 rounded-lg bg-card p-2.5 shadow-[var(--shadow-border)]"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <img
                            src={
                              dev.avatarUrl ??
                              `https://github.com/${dev.username}.png?size=64`
                            }
                            alt=""
                            className="size-7 shrink-0 rounded-full outline outline-1 -outline-offset-1 outline-foreground/10"
                          />
                          <div className="min-w-0">
                            <p className="truncate font-mono text-xs font-semibold text-foreground">
                              @{dev.username}
                            </p>
                            <p className="truncate font-mono text-[10px] text-muted-foreground">
                              {dev.repoName || dev.name}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={pending}
                          onClick={async () => {
                            setPending(true);
                            try {
                              const res = await addBoard({
                                data: { username: dev.username },
                              });
                              setMessage(
                                res.ok
                                  ? `Added/queued @${dev.username}.`
                                  : res.error,
                              );
                              await router.invalidate();
                            } finally {
                              setPending(false);
                            }
                          }}
                          className="shrink-0 rounded-md bg-accent/15 px-2 py-1 text-[11px] font-semibold text-accent hover:bg-accent/25"
                        >
                          + Add
                        </button>
                      </div>
                    ))}
                  </div>
                )
              ) : trendingLoading && trendingRepos.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  Discovering trending repositories…
                </p>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {trendingRepos.slice(0, 9).map((repo) => (
                    <div
                      key={repo.fullName}
                      className="flex flex-col justify-between gap-2 rounded-lg bg-card p-2.5 shadow-[var(--shadow-border)]"
                    >
                      <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                          <a
                            href={repo.url}
                            target="_blank"
                            rel="noreferrer"
                            className="truncate font-mono text-xs font-semibold text-foreground hover:text-accent hover:underline"
                          >
                            {repo.fullName}
                          </a>
                          {repo.starsToday > 0 ? (
                            <span className="shrink-0 rounded-md bg-heat-4/20 px-1.5 py-0.2 font-mono text-[10px] font-semibold text-accent tabular-nums">
                              +{formatCount(repo.starsToday)}
                            </span>
                          ) : null}
                        </div>
                        {repo.description ? (
                          <p className="line-clamp-2 text-[11px] text-muted-foreground">
                            {repo.description}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
                        <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                          {repo.language ? (
                            <span className="rounded bg-secondary px-1.5 py-0.2 font-medium text-foreground">
                              {repo.language}
                            </span>
                          ) : null}
                          <span className="inline-flex items-center gap-0.5 font-mono tabular-nums">
                            <Star className="size-2.5 text-accent" />
                            {formatCount(repo.stars)}
                          </span>
                          {repo.forks > 0 ? (
                            <span className="inline-flex items-center gap-0.5 font-mono tabular-nums">
                              <GitFork className="size-2.5" />
                              {formatCount(repo.forks)}
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          disabled={pending}
                          onClick={async () => {
                            setPending(true);
                            try {
                              const res = await addBoard({
                                data: { username: repo.owner },
                              });
                              setMessage(
                                res.ok
                                  ? `Added/queued @${repo.owner}.`
                                  : res.error,
                              );
                              await router.invalidate();
                            } finally {
                              setPending(false);
                            }
                          }}
                          className="shrink-0 rounded-md bg-accent/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-accent hover:bg-accent/25"
                        >
                          + @{repo.owner}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </header>

      {/* Server-Ranked Controls: Ecosystem Cohorts + Horizon + Sort + Archetypes + Search */}
      <div className="flex flex-col gap-2.5 rounded-2xl bg-card p-3 shadow-[var(--shadow-border)] sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-2.5">
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:pb-0">
            <span className="mr-1 shrink-0 text-xs font-medium text-muted-foreground">
              Ecosystem
            </span>
            {BOARD_COHORTS.map((c) => {
              const active = activeCohort === c.id;
              const count = cohortCounts[c.id];
              return (
                <button
                  key={c.id || "all"}
                  type="button"
                  onClick={() => go({ cohort: c.id })}
                  title={c.policy}
                  className={cn(
                    "shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium transition-all",
                    active
                      ? "bg-accent text-accent-foreground font-semibold shadow-sm"
                      : "bg-secondary/70 text-muted-foreground hover:bg-secondary hover:text-foreground",
                  )}
                >
                  {c.label}
                  {typeof count === "number" ? (
                    <span className="ml-1 font-mono text-[11px] opacity-80 tabular-nums">
                      {formatCount(count)}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
          {activeCohortDef && activeCohort ? (
            <span className="text-xs text-muted-foreground">
              {activeCohortDef.policy} ({cohortVersion})
            </span>
          ) : null}
        </div>

        <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs font-medium text-muted-foreground">
              Horizon
            </span>
            <div className="inline-flex rounded-xl bg-secondary p-1">
              {WINDOWS.map((w) => {
                const active = !date && activeWindow === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => go({ window: w.id, date: null })}
                    className={cn(
                      "rounded-lg px-2.5 py-1 font-mono text-xs font-medium transition-all",
                      active
                        ? "bg-card text-accent shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    title={w.sub}
                  >
                    {w.label}
                  </button>
                );
              })}
            </div>

            <Popover open={datePopoverOpen} onOpenChange={setDatePopoverOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant={date ? "default" : "outline"}
                  className="h-7 gap-1.5 px-2.5 text-xs"
                >
                  <CalendarDays className="size-3.5" />
                  {date ? format(parseISO(date), "d MMM yyyy") : "Single day"}
                </Button>
              </PopoverTrigger>
              <PopoverContent>
                <Calendar
                  key={(date ?? today).slice(0, 7)}
                  mode="single"
                  selected={selected}
                  onSelect={(day) => {
                    if (!day) return;
                    const iso = format(day, "yyyy-MM-dd");
                    if (iso > today) return;
                    go({ date: iso });
                    setDatePopoverOpen(false);
                  }}
                  disabled={{ after: parseISO(today) }}
                  defaultMonth={selected ?? parseISO(today)}
                />
              </PopoverContent>
            </Popover>
            {date ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                onClick={() => go({ sort: "score", date: null })}
              >
                <X className="size-3.5" />
                Clear
              </Button>
            ) : null}
          </div>

          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:pb-0">
            <span className="mr-1 shrink-0 text-xs font-medium text-muted-foreground">
              Rank by
            </span>
            {SORTS.map((row) => {
              const isSelected = !date && sort === row.id;
              return (
                <Button
                  key={row.id}
                  type="button"
                  size="sm"
                  className="h-7 shrink-0 px-2.5 text-xs"
                  variant={isSelected ? "default" : "outline"}
                  onClick={() => go({ sort: row.id, date: null })}
                >
                  {row.id === "score" ? (
                    <Sparkles className="mr-1 size-3" />
                  ) : null}
                  <span className="sm:hidden">
                    {row.shortLabel ?? row.label}
                  </span>
                  <span className="hidden sm:inline">{row.label}</span>
                </Button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col gap-2 border-t border-border/50 pt-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:pb-0">
            <button
              type="button"
              onClick={() => go({ archetype: "all" })}
              className={cn(
                "shrink-0 rounded-md px-2.5 py-0.5 text-xs font-medium transition-colors",
                activeArchetype === "all"
                  ? "bg-foreground text-background font-semibold"
                  : "bg-secondary text-muted-foreground hover:text-foreground",
              )}
            >
              All archetypes
            </button>
            {(Object.keys(ARCHETYPE_META) as Array<BuilderArchetypeId>).map(
              (id) => {
                const active = activeArchetype === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => go({ archetype: active ? "all" : id })}
                    className={cn(
                      "shrink-0 rounded-md px-2.5 py-0.5 text-xs font-medium transition-all",
                      active
                        ? "bg-accent text-accent-foreground font-semibold ring-2 ring-accent/40"
                        : ARCHETYPE_META[id].tone,
                    )}
                  >
                    {ARCHETYPE_META[id].badge}
                  </button>
                );
              },
            )}
          </div>

          <form onSubmit={onSearchSubmit} className="relative flex w-full gap-1.5 sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder="Search full index…"
              className="h-7 w-full rounded-lg border border-border bg-secondary/40 pr-2.5 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus:border-accent focus:outline-none"
            />
            {searchFromUrl ? (
              <button
                type="button"
                onClick={() => {
                  setSearchDraft("");
                  go({ q: "" });
                }}
                className="rounded-lg bg-secondary px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                Clear
              </button>
            ) : null}
          </form>
        </div>
      </div>

      {/* Podium Section (Top 3 of authoritative server ranking) */}
      {podium.length > 0 && activeArchetype === "all" && !searchFromUrl ? (
        <section className="space-y-2.5 sm:space-y-3">
          <Podium3DStage
            items={podium.map((row) => {
              const primary = metricPrimaryLabel(row);
              const score = metricScore(row);
              return {
                rank: row.rank,
                login: row.profile?.login ?? row.username,
                name: row.profile?.name || row.profile?.login || row.username,
                avatarUrl: row.profile?.avatarUrl,
                valueLabel: primary.value,
                subLabel: primary.sub,
                scoreRatio: maxScore > 0 ? score / maxScore : 0.5,
              };
            })}
            onSelectUser={(login) => {
              void navigate({
                to: profileRoute(login),
                params: { username: login },
                search: date ? { d: date } : {},
              });
            }}
          />
          <div className="grid gap-2.5 sm:grid-cols-3 sm:gap-3">
            {podium.map((row) => {
              const primary = metricPrimaryLabel(row);
              const score = metricScore(row);
              const pct = Math.max(8, Math.round((score / maxScore) * 100));
              const arch = ARCHETYPE_META[row.archetype.id];
              const rowLogin = row.profile?.login ?? row.username;
              const rowProfileTo = profileRoute(rowLogin);
              return (
                <Tilt3DCard key={row.username} className="rounded-2xl">
                  <div
                    className={cn(
                      "group relative flex h-full flex-col justify-between gap-3 rounded-2xl bg-card p-3.5 shadow-[var(--shadow-border)] transition-all duration-150 hover:shadow-[var(--shadow-border-hover)] sm:gap-3.5 sm:p-5",
                      row.rank === 1 && "ring-1 ring-accent/50",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2.5">
                      <Link
                        to={rowProfileTo}
                        params={{ username: rowLogin }}
                        search={date ? { d: date } : {}}
                        className="flex min-w-0 items-center gap-2.5 sm:gap-3"
                      >
                        {row.profile ? (
                          <img
                            src={row.profile.avatarUrl}
                            alt=""
                            className="size-10 rounded-full outline outline-1 -outline-offset-1 outline-foreground/15 sm:size-11"
                          />
                        ) : (
                          <span className="size-10 rounded-full bg-muted sm:size-11" />
                        )}
                        <div className="min-w-0">
                          <p className="truncate font-medium group-hover:underline">
                            {row.profile?.name ||
                              row.profile?.login ||
                              row.username}
                          </p>
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            @{rowLogin}
                          </p>
                        </div>
                      </Link>
                      <div className="flex items-center gap-1.5">
                        <RankDeltaBadge movement={row.rankDelta} />
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-0.5 font-mono text-xs font-semibold",
                            row.rank === 1
                              ? "bg-heat-4 text-accent-foreground"
                              : "bg-heat-2/50 text-accent",
                          )}
                        >
                          {row.rank === 1 ? <Trophy className="size-3" /> : null}#
                          {row.rank}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span
                        className={cn(
                          "rounded-md px-2 py-0.5 font-mono text-[10px] font-medium",
                          arch.tone,
                        )}
                      >
                        {arch.badge}
                      </span>
                      <MomentumBadge delta={row.momentumDelta} />
                    </div>

                    <div className="flex items-end justify-between gap-3">
                      <div>
                        <p className="font-mono text-2xl leading-none font-semibold tabular-nums sm:text-3xl">
                          {primary.value}
                        </p>
                        <p className="mt-1 font-mono text-xs text-muted-foreground">
                          {primary.sub}
                        </p>
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] text-accent">
                          <Flame className="size-3" />
                          {row.streak}d streak
                        </span>
                        <MiniHeatStrip
                          byDate={row.byDate}
                          recentCounts={row.recentCounts}
                          today={today}
                          days={14}
                        />
                      </div>
                    </div>

                    {!date && sort === "score" ? (
                      <ScoreBreakdownBar score={row.score} />
                    ) : (
                      <div className="h-1.5 overflow-hidden rounded-full bg-heat-0">
                        <div
                          className={cn(
                            "h-full rounded-full transition-all duration-300",
                            row.rank === 1 ? "bg-heat-4" : "bg-heat-3",
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    )}

                    <div className="flex items-center justify-between border-t border-border/40 pt-2 text-[11px]">
                      <Link
                        to={rowProfileTo}
                        params={{ username: rowLogin }}
                        search={date ? { d: date } : {}}
                        className="inline-flex items-center gap-1 font-mono text-muted-foreground hover:text-foreground"
                      >
                        <span>Profile</span>
                        <ArrowUpRight className="size-3" />
                      </Link>
                      {leaderLogin && rowLogin !== leaderLogin ? (
                        <Link
                          to="/compare/$a/$b"
                          params={{ a: leaderLogin, b: rowLogin }}
                          className="inline-flex items-center gap-1 font-mono text-accent hover:underline"
                        >
                          <Swords className="size-3" />
                          <span>vs #1</span>
                        </Link>
                      ) : (
                        <span className="font-mono text-muted-foreground tabular-nums">
                          {formatCount(row.total)} ({activeWindow})
                        </span>
                      )}
                    </div>
                  </div>
                </Tilt3DCard>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Authoritative Server-Ranked Roster */}
      <ol className="divide-y divide-border overflow-hidden rounded-2xl bg-card shadow-[var(--shadow-border)]">
        {entries.length === 0 ? (
          <li className="px-4 py-8 text-center font-mono text-xs text-muted-foreground">
            No indexed builders match that filter.
          </li>
        ) : null}
        {entries.map((row) => {
          const dayCount = date
            ? (row.selectedDayCount ?? row.byDate[date] ?? 0)
            : null;
          const score = metricScore(row);
          const barPct =
            !row.error && score > 0
              ? Math.max(4, Math.round((score / maxScore) * 100))
              : 0;
          const rowLogin = row.profile?.login ?? row.username;
          const rowProfileTo = profileRoute(rowLogin);
          const arch = ARCHETYPE_META[row.archetype.id];

          return (
            <li
              key={row.username.toLowerCase()}
              className="group transition-colors hover:bg-muted/35"
            >
              <div className="px-3.5 py-3 sm:px-5 sm:py-3.5">
                <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
                  <div className="flex shrink-0 flex-col items-center gap-0.5">
                    <span
                      className={cn(
                        "inline-flex size-6 items-center justify-center rounded-md font-mono text-xs font-medium tabular-nums sm:size-7",
                        row.rank === 1 && !row.error
                          ? "bg-heat-4 text-accent-foreground"
                          : row.rank <= 3 && !row.error
                            ? "bg-heat-2/60 text-foreground"
                            : "bg-secondary text-muted-foreground",
                      )}
                    >
                      {row.rank}
                    </span>
                    <RankDeltaBadge movement={row.rankDelta} compact />
                  </div>

                  <Link
                    to={rowProfileTo}
                    params={{ username: rowLogin }}
                    search={date ? { d: date } : {}}
                    className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3"
                  >
                    {row.profile ? (
                      <img
                        src={row.profile.avatarUrl}
                        alt=""
                        className="size-8 shrink-0 rounded-full outline outline-1 -outline-offset-1 outline-foreground/10 sm:size-9"
                      />
                    ) : (
                      <span className="size-8 shrink-0 rounded-full bg-muted sm:size-9" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium group-hover:underline sm:text-base">
                          {row.profile?.name ||
                            row.profile?.login ||
                            row.username}
                        </span>
                        {!row.error ? (
                          <span
                            className={cn(
                              "rounded-md border px-2 py-0.5 text-[11px] font-medium",
                              classifyTier(row.score.total).tone,
                            )}
                          >
                            {classifyTier(row.score.total).label}
                          </span>
                        ) : null}
                        {!row.error ? (
                          <span
                            className={cn(
                              "rounded-md px-2 py-0.5 text-[11px] font-medium",
                              arch.tone,
                            )}
                          >
                            {arch.badge}
                          </span>
                        ) : null}
                        {!row.error ? (
                          <MomentumBadge delta={row.momentumDelta} compact />
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          @{rowLogin}
                        </span>
                        {row.languages && row.languages.length > 0 ? (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {row.languages.slice(0, 3).join(" · ")}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </Link>

                  {!row.error ? (
                    <div className="hidden items-center gap-2 lg:flex">
                      <MiniHeatStrip
                        byDate={row.byDate}
                        recentCounts={row.recentCounts}
                        today={today}
                        days={heatStripDays}
                      />
                      <button
                        type="button"
                        onClick={() => toggleCompareUser(rowLogin)}
                        title={`Select @${rowLogin} for head-to-head comparison`}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition-colors",
                          comparePair.includes(rowLogin)
                            ? "border-accent bg-accent/20 text-accent font-semibold"
                            : "border-border/70 bg-secondary/40 text-muted-foreground hover:border-accent/50 hover:text-foreground",
                        )}
                      >
                        <Swords className="size-3" />
                        <span>
                          {comparePair.includes(rowLogin)
                            ? "Picked"
                            : "Pick vs"}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleExpandUser(rowLogin)}
                        className={cn(
                          "rounded-lg border px-2 py-1 text-xs font-medium transition-colors",
                          expandedUser === rowLogin
                            ? "border-accent/60 bg-secondary text-accent"
                            : "border-border/70 bg-secondary/40 text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {expandedUser === rowLogin ? "Hide" : "Inspect"}
                      </button>
                    </div>
                  ) : null}

                  {row.error ? (
                    <span className="text-xs text-muted-foreground">
                      {row.error}
                    </span>
                  ) : (
                    <dl className="grid w-full grid-cols-5 gap-1.5 border-t border-border/40 pt-2 text-left text-xs sm:w-auto sm:gap-x-4 sm:gap-y-1 sm:border-0 sm:pt-0 sm:text-right sm:text-sm">
                      {date ? (
                        <Stat
                          label={format(parseISO(date), "d MMM")}
                          value={formatCount(dayCount ?? 0)}
                          active
                        />
                      ) : (
                        <Stat
                          label="Score"
                          value={`${row.score.total}`}
                          hint="/100"
                          active={sort === "score"}
                        />
                      )}
                      <Stat
                        label="Streak"
                        value={`${row.streak}d`}
                        hint={`/${row.longest}d`}
                        active={!date && sort === "streak"}
                      />
                      <Stat
                        label="Active"
                        value={`${Math.round(row.consistency * 100)}%`}
                        hint={`${row.activeDays}d`}
                        active={
                          !date &&
                          (sort === "consistency" || sort === "active")
                        }
                      />
                      <Stat
                        label="Volume"
                        value={formatCount(row.total)}
                        active={!date && sort === "volume"}
                      />
                      <Stat
                        label="Peak"
                        value={
                          row.bestDay
                            ? `${formatCount(row.bestDay.count)}`
                            : "—"
                        }
                        active={!date && sort === "peak"}
                      />
                    </dl>
                  )}
                </div>

                {!row.error ? (
                  <div className="mt-2 flex flex-col gap-1.5 sm:mt-2.5 sm:pl-10">
                    <div className="flex flex-wrap items-center justify-between gap-2 lg:hidden">
                      <MiniHeatStrip
                        byDate={row.byDate}
                        recentCounts={row.recentCounts}
                        today={today}
                        days={14}
                      />
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => toggleCompareUser(rowLogin)}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium",
                            comparePair.includes(rowLogin)
                              ? "bg-accent text-accent-foreground font-semibold"
                              : "bg-secondary text-muted-foreground",
                          )}
                        >
                          <Swords className="size-2.5" />
                          <span>
                            {comparePair.includes(rowLogin)
                              ? "Picked"
                              : "Pick vs"}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void toggleExpandUser(rowLogin)}
                          className="rounded-md bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                        >
                          {expandedUser === rowLogin ? "Hide" : "Inspect"}
                        </button>
                      </div>
                    </div>
                    {!date && sort === "score" ? (
                      <ScoreBreakdownBar score={row.score} compact />
                    ) : (
                      <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
                        <div
                          className="h-full rounded-full bg-heat-3 transition-all duration-300"
                          style={{ width: `${barPct}%` }}
                        />
                      </div>
                    )}

                    {/* Expand-on-demand Diagnostic Drawer (keeps base row payload compact #12) */}
                    {expandedUser === rowLogin ? (
                      <div className="mt-2 space-y-3 rounded-xl border border-border/70 bg-secondary/35 p-3 text-xs">
                        <div className="grid gap-2.5 sm:grid-cols-2">
                          <div className="space-y-1.5">
                            <p className="text-xs font-medium text-muted-foreground">
                              4-Pillar Cadence Breakdown ({activeWindow} · {metricVersion})
                            </p>
                            <div className="grid grid-cols-2 gap-1.5 text-xs">
                              <div className="rounded-lg bg-card px-2.5 py-1.5">
                                <span className="text-muted-foreground">
                                  Consistency:{" "}
                                </span>
                                <span className="font-mono font-semibold text-accent tabular-nums">
                                  {row.score.consistencyPts}/35
                                </span>
                              </div>
                              <div className="rounded-lg bg-card px-2.5 py-1.5">
                                <span className="text-muted-foreground">
                                  Streak:{" "}
                                </span>
                                <span className="font-mono font-semibold text-foreground tabular-nums">
                                  {row.score.streakPts}/25
                                </span>
                              </div>
                              <div className="rounded-lg bg-card px-2.5 py-1.5">
                                <span className="text-muted-foreground">
                                  Log output:{" "}
                                </span>
                                <span className="font-mono font-semibold text-foreground tabular-nums">
                                  {row.score.outputPts}/25
                                </span>
                              </div>
                              <div className="rounded-lg bg-card px-2.5 py-1.5">
                                <span className="text-muted-foreground">
                                  Rhythm:{" "}
                                </span>
                                <span className="font-mono font-semibold text-foreground tabular-nums">
                                  {row.score.rhythmPts}/15
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="space-y-1.5">
                            <p className="text-xs font-medium text-muted-foreground">
                              Observation provenance
                            </p>
                            <div className="space-y-1 rounded-lg bg-card p-2.5 font-mono text-[11px] text-muted-foreground">
                              <p>
                                Source:{" "}
                                <span className="text-foreground">
                                  {row.dataSource ?? "unknown"}
                                </span>{" "}
                                ({row.completeness ?? "unknown"})
                              </p>
                              <p>
                                Observed:{" "}
                                <span className="text-foreground">
                                  {row.observedAt
                                    ? row.observedAt.slice(0, 16).replace("T", " ") + " UTC"
                                    : "unknown"}
                                </span>
                              </p>
                              <p>
                                Eligibility:{" "}
                                <span className="text-foreground">
                                  {row.eligibilityState ?? "eligible"}
                                </span>
                              </p>
                            </div>
                          </div>
                        </div>

                        <div className="border-t border-border/50 pt-2.5">
                          {portfolioLoading === rowLogin.toLowerCase() ? (
                            <p className="text-xs text-muted-foreground">
                              Loading @{rowLogin}&apos;s shipped repositories…
                            </p>
                          ) : portfolios[rowLogin.toLowerCase()] ? (
                            <div className="space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-medium text-muted-foreground">
                                    Public repositories
                                  </span>
                                  <span className="rounded-md bg-accent/15 px-2 py-0.2 font-mono text-[10px] text-accent tabular-nums">
                                    ★{" "}
                                    {formatCount(
                                      portfolios[rowLogin.toLowerCase()]!
                                        .totalStars,
                                    )}
                                  </span>
                                  {portfolios[
                                    rowLogin.toLowerCase()
                                  ]!.topLanguages.map((lang) => (
                                    <span
                                      key={lang.language}
                                      className="rounded-md bg-card px-1.5 py-0.2 text-[11px] font-medium text-foreground shadow-[var(--shadow-border)]"
                                    >
                                      {lang.language} ({lang.count})
                                    </span>
                                  ))}
                                </div>
                                <Link
                                  to={profileRoute(rowLogin)}
                                  params={{ username: rowLogin }}
                                  className="font-mono text-[11px] text-accent hover:underline"
                                >
                                  Open full profile →
                                </Link>
                              </div>

                              {portfolios[rowLogin.toLowerCase()]!.repos.length >
                              0 ? (
                                <div className="grid gap-2 sm:grid-cols-3">
                                  {portfolios[rowLogin.toLowerCase()]!.repos
                                    .slice(0, 3)
                                    .map((repo) => (
                                      <a
                                        key={repo.fullName}
                                        href={repo.url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="flex flex-col justify-between gap-1 rounded-lg bg-card p-2 shadow-[var(--shadow-border)]"
                                      >
                                        <div className="flex items-center justify-between gap-1.5">
                                          <span className="truncate font-mono text-[11px] font-semibold text-foreground hover:text-accent">
                                            {repo.name}
                                          </span>
                                          <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-accent tabular-nums">
                                            <Star className="size-2.5" />
                                            {formatCount(repo.stars)}
                                          </span>
                                        </div>
                                        {repo.language ? (
                                          <span className="text-[10px] font-medium text-muted-foreground">
                                            {repo.language}
                                          </span>
                                        ) : null}
                                      </a>
                                    ))}
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {hasMore ? (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            onClick={() => void loadMore()}
            disabled={loadingMore}
          >
            {loadingMore
              ? "Loading…"
              : `Load more builders (${formatCount(entries.length)} of ${formatCount(total)})`}
          </Button>
        </div>
      ) : null}

      <p className="text-center text-xs text-muted-foreground">
        Ranked among {formatCount(populationTotal || total)} eligible indexed
        builders (metric {metricVersion} · {cohortVersion}; no global 10k cap).
        Public archives omit private repositories.{" "}
        <Link to="/coverage" className="text-accent hover:underline">
          View coverage &amp; recall benchmark
        </Link>{" "}
        ·{" "}
        <Link to="/settings" className="text-accent hover:underline">
          Verify ownership or suppress listing
        </Link>
        {indexer?.queue.pending
          ? ` · ${formatCount(indexer.queue.pending)} queued`
          : ""}
        .
      </p>

      {/* Sticky 2-Builder Compare Dock */}
      {comparePair.length > 0 ? (
        <div className="sticky bottom-3 z-30 mx-auto flex w-full max-w-xl items-center justify-between gap-3 rounded-2xl border border-accent/40 bg-card/95 px-4 py-2.5 shadow-lg backdrop-blur">
          <div className="flex min-w-0 items-center gap-2 font-mono text-xs">
            <Swords className="size-4 shrink-0 text-accent" />
            <span className="truncate font-semibold text-foreground">
              @{comparePair[0]}
            </span>
            <span className="font-sans text-muted-foreground">vs</span>
            {comparePair[1] ? (
              <span className="truncate font-semibold text-accent">
                @{comparePair[1]}
              </span>
            ) : (
              <span className="font-sans text-muted-foreground">
                pick 2nd builder…
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {comparePair.length === 2 ? (
              <Button asChild size="sm" className="h-7 px-3 text-xs">
                <Link
                  to="/compare/$a/$b"
                  params={{ a: comparePair[0]!, b: comparePair[1]! }}
                >
                  Compare now
                </Link>
              </Button>
            ) : leaderLogin && comparePair[0] !== leaderLogin ? (
              <Button
                asChild
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
              >
                <Link
                  to="/compare/$a/$b"
                  params={{ a: leaderLogin, b: comparePair[0]! }}
                >
                  vs #1 @{leaderLogin}
                </Link>
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => setComparePair([])}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function RankDeltaBadge({
  movement,
  compact = false,
}: {
  movement?: RankMovement | null;
  compact?: boolean;
}) {
  if (!movement) return null;
  if (movement.status === "new_entry") {
    return (
      <span
        title={`Newly indexed since ${movement.priorDate}`}
        className={cn(
          "rounded bg-accent/15 font-mono font-semibold text-accent",
          compact ? "px-1 text-[9px]" : "px-1.5 py-0.5 text-[10px]",
        )}
      >
        NEW
      </span>
    );
  }
  if (movement.status === "moved_up" && movement.delta && movement.delta > 0) {
    return (
      <span
        title={`Up ${movement.delta} from #${movement.priorRank} (${movement.priorDate})`}
        className={cn(
          "inline-flex items-center font-mono font-medium text-accent tabular-nums",
          compact ? "text-[9px]" : "text-[10px]",
        )}
      >
        <ArrowUp className="size-2.5" />
        {movement.delta}
      </span>
    );
  }
  if (
    movement.status === "moved_down" &&
    movement.delta &&
    movement.delta < 0
  ) {
    return (
      <span
        title={`Down ${Math.abs(movement.delta)} from #${movement.priorRank} (${movement.priorDate})`}
        className={cn(
          "inline-flex items-center font-mono font-medium text-muted-foreground tabular-nums",
          compact ? "text-[9px]" : "text-[10px]",
        )}
      >
        <ArrowDown className="size-2.5" />
        {Math.abs(movement.delta)}
      </span>
    );
  }
  return null;
}

function ScoreBreakdownBar({
  score,
  compact = false,
}: {
  score: ScoreBreakdown;
  compact?: boolean;
}) {
  return (
    <div className="space-y-1">
      <div
        className={cn(
          "flex overflow-hidden rounded-full bg-heat-0",
          compact ? "h-1.5" : "h-2",
        )}
        title={`Cadence Score ${score.total}/100 — Consistency: ${score.consistencyPts}/35 · Streak: ${score.streakPts}/25 · Output: ${score.outputPts}/25 · Rhythm: ${score.rhythmPts}/15`}
      >
        <div
          className="h-full bg-heat-4 transition-all duration-300"
          style={{ width: `${score.consistencyPts}%` }}
        />
        <div
          className="h-full bg-heat-3 transition-all duration-300"
          style={{ width: `${score.streakPts}%` }}
        />
        <div
          className="h-full bg-heat-2 transition-all duration-300"
          style={{ width: `${score.outputPts}%` }}
        />
        <div
          className="h-full bg-heat-1 transition-all duration-300"
          style={{ width: `${score.rhythmPts}%` }}
        />
      </div>
      {!compact ? (
        <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
          <span>C:{score.consistencyPts}</span>
          <span>S:{score.streakPts}</span>
          <span>O:{score.outputPts}</span>
          <span>R:{score.rhythmPts}</span>
        </div>
      ) : null}
    </div>
  );
}

function MomentumBadge({
  delta,
  compact = false,
}: {
  delta: number | null;
  compact?: boolean;
}) {
  if (delta === null || Math.abs(delta) < 3) return null;
  const up = delta > 0;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 rounded-md font-mono tabular-nums",
        compact ? "px-1.5 py-0.2 text-[10px]" : "px-2 py-0.5 text-[10px]",
        up
          ? "bg-heat-3/20 text-accent"
          : "bg-secondary text-muted-foreground",
      )}
      title="Recent velocity change vs prior period"
    >
      {up ? (
        <TrendingUp className="size-2.5" />
      ) : (
        <TrendingDown className="size-2.5" />
      )}
      <span>
        {up ? "+" : ""}
        {delta}%
      </span>
    </span>
  );
}

function Stat({
  label,
  value,
  hint,
  active,
}: {
  label: string;
  value: string;
  hint?: string;
  active?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-[11px] font-medium text-muted-foreground sm:text-xs">
        {label}
      </dt>
      <dd
        className={cn(
          "truncate font-mono tabular-nums",
          active ? "font-semibold text-accent" : "text-foreground",
        )}
      >
        {value}
        {hint ? (
          <span className="ml-0.5 hidden text-[11px] font-normal text-muted-foreground sm:inline">
            {hint}
          </span>
        ) : null}
      </dd>
    </div>
  );
}
