/**
 * Pure core of the multi-source leaderboard indexer: candidate scoring,
 * calibrated eligibility assessment, per-window metric materialization,
 * recursive search partition splitting, multi-lane ClickHouse queries, and
 * batched GitHub GraphQL parsers/builders. No I/O here so every rule is
 * deterministically unit-testable offline.
 */
import {
  boardEntryFromCalendar,
  computeWindowStats,
  type BoardWindow,
  type BuilderArchetypeId,
} from "./board.ts";
import {
  assessEligibility,
  hasBotLikeLoginHint,
  isKnownAutomationLogin,
  type EligibilityAssessment,
  type EligibilityOverride,
} from "./eligibility.ts";
import {
  METRIC_VERSION,
  type DataCompleteness,
  type DataSource,
  type VisibilityScope,
} from "./provenance.ts";
import { assignLevels, computeStats } from "./stats.ts";
import type { CalendarPayload, DayCount, GithubProfile } from "./types.ts";

export const DISCOVERY_QUERY_VERSION = "v3";

export type CandidateSource =
  | "clickhouse"
  | "clickhouse-maintainers"
  | "clickhouse-prs"
  | "clickhouse-reviews"
  | "clickhouse-issues"
  | "clickhouse-single-repo"
  | "ecosystem-repo"
  | "followers"
  | "trending"
  | "trending-repo"
  | "organic"
  | "manual"
  | "seed"
  | "refresh";

export type Candidate = {
  username: string; // canonical-cased login as discovered
  source: CandidateSource;
  priority: number;
  githubUserId?: number | null;
  signals?: Record<string, number | string>;
};

/** Source base priorities: fresher, higher-intent signals drain first. */
export const SOURCE_PRIORITY: Record<CandidateSource, number> = {
  manual: 1_000,
  organic: 800,
  refresh: 700,
  clickhouse: 600,
  "clickhouse-maintainers": 630,
  "clickhouse-prs": 620,
  "clickhouse-reviews": 610,
  "clickhouse-issues": 580,
  "clickhouse-single-repo": 560,
  "ecosystem-repo": 550,
  trending: 500,
  "trending-repo": 450,
  followers: 300,
  seed: 200,
};

export type ClickHouseSignals = {
  pushes: number;
  prsOpened: number;
  prReviews: number;
  issuesOpened: number;
  distinctRepos: number;
  activeDays: number;
  lastEventAt?: string;
};

export type ClickHouseRow = { login: string; signals: ClickHouseSignals };

/**
 * Parse ClickHouse JSONEachRow output. Counts arrive as strings; malformed
 * lines and unambiguously known automation logins are dropped.
 */
export function parseClickHouseRows(text: string): ClickHouseRow[] {
  const out: ClickHouseRow[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const login = typeof row.actor_login === "string" ? row.actor_login.trim() : "";
    if (!login || isKnownAutomationLogin(login)) continue;
    const num = (key: string) => {
      const n = Number(row[key]);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    };
    const lastEventAt =
      typeof row.last_event_at === "string" ? row.last_event_at : undefined;
    out.push({
      login,
      signals: {
        pushes: num("pushes"),
        prsOpened: num("prs_opened"),
        prReviews: num("pr_reviews"),
        issuesOpened: num("issues_opened"),
        distinctRepos: num("distinct_repos"),
        activeDays: num("active_days"),
        ...(lastEventAt ? { lastEventAt } : {}),
      },
    });
  }
  return out;
}

/** Same weighted score the ClickHouse lanes order by — kept in one place. */
export function clickHousePriority(
  signals: ClickHouseSignals,
  source: CandidateSource = "clickhouse",
): number {
  const weighted =
    signals.prsOpened * 3 +
    signals.prReviews * 2 +
    signals.issuesOpened +
    Math.min(signals.pushes, 400);
  return (SOURCE_PRIORITY[source] ?? 600) + Math.min(300, Math.round(weighted / 4));
}

export function clickHouseCandidate(
  row: ClickHouseRow,
  source: CandidateSource = "clickhouse",
): Candidate {
  return {
    username: row.login,
    source,
    priority: clickHousePriority(row.signals, source),
    signals: {
      pushes: row.signals.pushes,
      prsOpened: row.signals.prsOpened,
      prReviews: row.signals.prReviews,
      issuesOpened: row.signals.issuesOpened,
      distinctRepos: row.signals.distinctRepos,
      activeDays: row.signals.activeDays,
      ...(row.signals.lastEventAt ? { lastEventAt: row.signals.lastEventAt } : {}),
    },
  };
}

/**
 * Independent, separately capped ClickHouse discovery lanes (#10).
 * Replaces the single universal gate so reviewers, issue triagers,
 * single-repository specialists, and newer builders are discovered too.
 * Push events are strictly a discovery signal, never equated with commit totals.
 */
export type ClickHouseLaneDef = {
  id:
    | "clickhouse-maintainers"
    | "clickhouse-prs"
    | "clickhouse-reviews"
    | "clickhouse-issues"
    | "clickhouse-single-repo"
    | "clickhouse";
  label: string;
  defaultLimit: number;
  buildSql: (limit: number) => string;
};

const CH_BASE_SELECT = `
SELECT
  actor_login,
  countIf(event_type = 'PushEvent') AS pushes,
  countIf(event_type = 'PullRequestEvent' AND action = 'opened') AS prs_opened,
  countIf(event_type = 'PullRequestReviewEvent') AS pr_reviews,
  countIf(event_type = 'IssuesEvent' AND action = 'opened') AS issues_opened,
  uniqExact(repo_name) AS distinct_repos,
  uniqExact(toDate(file_time)) AS active_days,
  max(file_time) AS last_event_at
FROM github.events
WHERE file_time >= now() - INTERVAL 30 DAY
  AND event_type IN ('PushEvent', 'PullRequestEvent', 'PullRequestReviewEvent', 'IssuesEvent')
  AND NOT endsWith(lower(actor_login), '[bot]')
  AND lower(actor_login) != 'copilot'
GROUP BY actor_login`;

export const CLICKHOUSE_LANES: readonly ClickHouseLaneDef[] = [
  {
    id: "clickhouse-maintainers",
    label: "Active maintainers of starred OSS repositories (90d)",
    defaultLimit: 300,
    buildSql: (limit) => `
WITH starred_repos AS (
  SELECT repo_name, count() AS stars
  FROM github.events
  WHERE file_time >= now() - INTERVAL 90 DAY
    AND event_type = 'WatchEvent'
  GROUP BY repo_name
  HAVING stars >= 8
)
SELECT
  e.actor_login AS actor_login,
  countIf(e.event_type = 'PushEvent') AS pushes,
  countIf(e.event_type = 'PullRequestEvent' AND e.action = 'opened') AS prs_opened,
  countIf(e.event_type = 'PullRequestReviewEvent') AS pr_reviews,
  countIf(e.event_type = 'IssuesEvent' AND e.action = 'opened') AS issues_opened,
  uniqExact(e.repo_name) AS distinct_repos,
  uniqExact(toDate(e.file_time)) AS active_days,
  max(e.file_time) AS last_event_at
FROM github.events e
INNER JOIN starred_repos sr ON sr.repo_name = e.repo_name
WHERE e.file_time >= now() - INTERVAL 90 DAY
  AND e.event_type IN ('PushEvent', 'PullRequestEvent', 'PullRequestReviewEvent', 'IssuesEvent')
  AND NOT endsWith(lower(e.actor_login), '[bot]')
  AND lower(e.actor_login) != 'copilot'
GROUP BY e.actor_login
HAVING active_days >= 3
   AND (prs_opened + pr_reviews + issues_opened + pushes) >= 5
   AND (prs_opened + pr_reviews + pushes) <= 5000
ORDER BY sum(sr.stars) DESC, active_days DESC
LIMIT ${Math.min(1000, Math.max(1, limit))}`,
  },
  {
    id: "clickhouse-prs",
    label: "Active PR authors",
    defaultLimit: 250,
    buildSql: (limit) =>
      `${CH_BASE_SELECT}
HAVING prs_opened BETWEEN 5 AND 400 AND active_days >= 5
ORDER BY prs_opened DESC, active_days DESC
LIMIT ${Math.min(1000, Math.max(1, limit))}`,
  },
  {
    id: "clickhouse-reviews",
    label: "Active code reviewers & maintainers",
    defaultLimit: 200,
    buildSql: (limit) =>
      `${CH_BASE_SELECT}
HAVING pr_reviews BETWEEN 5 AND 600 AND active_days >= 4
ORDER BY pr_reviews DESC, distinct_repos DESC
LIMIT ${Math.min(1000, Math.max(1, limit))}`,
  },
  {
    id: "clickhouse-issues",
    label: "Active issue triagers & community maintainers",
    defaultLimit: 150,
    buildSql: (limit) =>
      `${CH_BASE_SELECT}
HAVING issues_opened BETWEEN 5 AND 400 AND active_days >= 4
ORDER BY issues_opened DESC, active_days DESC
LIMIT ${Math.min(1000, Math.max(1, limit))}`,
  },
  {
    id: "clickhouse-single-repo",
    label: "Focused single-repository specialists",
    defaultLimit: 200,
    buildSql: (limit) =>
      `${CH_BASE_SELECT}
HAVING distinct_repos BETWEEN 1 AND 2
   AND active_days >= 10
   AND (pushes >= 15 OR prs_opened >= 3)
   AND pushes <= 3000
ORDER BY active_days DESC, (prs_opened * 3 + pr_reviews * 2 + least(pushes, 200)) DESC
LIMIT ${Math.min(1000, Math.max(1, limit))}`,
  },
  {
    id: "clickhouse",
    label: "Broad multi-repo contributors",
    defaultLimit: 250,
    buildSql: (limit) =>
      `${CH_BASE_SELECT}
HAVING distinct_repos >= 3 AND active_days >= 10 AND (prs_opened + pr_reviews + issues_opened) BETWEEN 8 AND 1000
ORDER BY (prs_opened * 3 + pr_reviews * 2 + issues_opened + least(pushes, 400)) DESC
LIMIT ${Math.min(1000, Math.max(1, limit))}`,
  },
];

/**
 * Follower-stratified sweep partitions extending below 1,000 followers (#10).
 * When GitHub Search reports userCount > SEARCH_PARTITION_CAP (900),
 * `splitFollowerPartition()` splits a numeric range into two smaller
 * partitions so progress stays below GitHub's 1,000-result ceiling.
 */
export type FollowerPartition = {
  key: string;
  min: number;
  max: number | null; // null = unbounded upper (> min)
  createdRange?: string; // optional ISO created:YYYY-MM-DD..YYYY-MM-DD sub-slice
};

export const INITIAL_FOLLOWER_PARTITIONS: readonly FollowerPartition[] = [
  { key: "followers:>100000", min: 100_001, max: null },
  { key: "followers:50000..100000", min: 50_000, max: 100_000 },
  { key: "followers:20000..49999", min: 20_000, max: 49_999 },
  { key: "followers:10000..19999", min: 10_000, max: 19_999 },
  { key: "followers:5000..9999", min: 5_000, max: 9_999 },
  { key: "followers:2000..4999", min: 2_000, max: 4_999 },
  { key: "followers:1000..1999", min: 1_000, max: 1_999 },
  { key: "followers:500..999", min: 500, max: 999 },
  { key: "followers:200..499", min: 200, max: 499 },
  { key: "followers:50..199", min: 50, max: 199 },
  { key: "followers:10..49", min: 10, max: 49 },
  { key: "followers:0..9", min: 0, max: 9, createdRange: "2024-01-01..2026-12-31" },
];

export const FOLLOWER_BUCKETS = INITIAL_FOLLOWER_PARTITIONS.map((p) => p.key);

export const SEARCH_PARTITION_CAP = 900;

export function followerPartitionToQuery(partition: FollowerPartition): string {
  const followerClause =
    partition.max === null
      ? `followers:>=${partition.min}`
      : `followers:${partition.min}..${partition.max}`;
  const createdClause = partition.createdRange
    ? ` created:${partition.createdRange}`
    : "";
  return `${followerClause}${createdClause} type:user sort:followers-desc`;
}

export function followerSearchQuery(bucket: string): string {
  return `${bucket} type:user sort:followers-desc`;
}

/**
 * Recursively split a follower partition when GitHub Search reports more than
 * `cap` matching users so we do not lose results past the 1,000-result wall.
 */
export function splitFollowerPartition(
  partition: FollowerPartition,
  userCount: number,
  cap = SEARCH_PARTITION_CAP,
): FollowerPartition[] | null {
  if (userCount <= cap) return null;
  if (partition.max === null) {
    // Cap upper split heuristically at 2x min
    const split = partition.min * 2;
    return [
      {
        key: `followers:${partition.min}..${split - 1}${partition.createdRange ? `:c=${partition.createdRange}` : ""}`,
        min: partition.min,
        max: split - 1,
        createdRange: partition.createdRange,
      },
      {
        key: `followers:>=${split}${partition.createdRange ? `:c=${partition.createdRange}` : ""}`,
        min: split,
        max: null,
        createdRange: partition.createdRange,
      },
    ];
  }
  if (partition.max - partition.min >= 1) {
    const mid = Math.floor((partition.min + partition.max) / 2);
    return [
      {
        key: `followers:${mid + 1}..${partition.max}${partition.createdRange ? `:c=${partition.createdRange}` : ""}`,
        min: mid + 1,
        max: partition.max,
        createdRange: partition.createdRange,
      },
      {
        key: `followers:${partition.min}..${mid}${partition.createdRange ? `:c=${partition.createdRange}` : ""}`,
        min: partition.min,
        max: mid,
        createdRange: partition.createdRange,
      },
    ];
  }
  // Single follower value still exceeds cap: split by account creation date.
  const [fromStr, toStr] = (
    partition.createdRange ?? "2008-01-01..2026-12-31"
  ).split("..");
  const fromMs = Date.parse(`${fromStr}T00:00:00Z`);
  const toMs = Date.parse(`${toStr}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs - fromMs <= 86_400_000 * 14) {
    return null;
  }
  const midMs = Math.floor((fromMs + toMs) / 2);
  const midIso = new Date(midMs).toISOString().slice(0, 10);
  const nextIso = new Date(midMs + 86_400_000).toISOString().slice(0, 10);
  return [
    {
      key: `followers:${partition.min}..${partition.max}:c=${fromStr}..${midIso}`,
      min: partition.min,
      max: partition.max,
      createdRange: `${fromStr}..${midIso}`,
    },
    {
      key: `followers:${partition.min}..${partition.max}:c=${nextIso}..${toStr}`,
      min: partition.min,
      max: partition.max,
      createdRange: `${nextIso}..${toStr}`,
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Calibrated eligibility / backwards-compatible anti-bot exports      */
/* ------------------------------------------------------------------ */

export function isBotLogin(login: string): boolean {
  return hasBotLikeLoginHint(login);
}

export type BotAssessment = EligibilityAssessment;

export function assessBot(input: {
  login: string;
  accountType?: string | null;
  days: DayCount[];
  commits?: number | null;
  pullRequests?: number | null;
  reviews?: number | null;
  issues?: number | null;
  distinctRepos?: number | null;
  completeness?: DataCompleteness | "unavailable";
  suppressed?: boolean;
  override?: EligibilityOverride;
}): EligibilityAssessment {
  return assessEligibility(input);
}

/* ------------------------------------------------------------------ */
/* Materialized per-window metrics (authoritative for SQL ranking #4)  */
/* ------------------------------------------------------------------ */

export type IndexedMetrics = {
  total12m: number;
  total90d: number;
  total30d: number;
  total7d: number;
  activeDays12m: number;
  activeDays90d: number;
  activeDays30d: number;
  activeDays7d: number;
  currentStreak: number;
  streak90d: number;
  streak30d: number;
  streak7d: number;
  longestStreak: number;
  longestStreak90d: number;
  longestStreak30d: number;
  longestStreak7d: number;
  bestDayDate: string | null;
  bestDayCount: number;
  peak90d: number;
  peakDate90d: string | null;
  peak30d: number;
  peakDate30d: string | null;
  peak7d: number;
  peakDate7d: string | null;
  score12m: number;
  score90d: number;
  score30d: number;
  score7d: number;
  momentum30d: number | null;
  momentum7d: number | null;
  archetype12m: BuilderArchetypeId;
  archetype90d: BuilderArchetypeId;
  archetype30d: BuilderArchetypeId;
  archetype7d: BuilderArchetypeId;
  recentCounts28d: number[];
  recentAsOf: string;
  metricVersion: string;
};

function isoMinusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/** Derive every authoritative sortable board column from one 365-day calendar. */
export function computeIndexedMetrics(
  calendar: CalendarPayload,
  today: string,
): IndexedMetrics {
  const entry = boardEntryFromCalendar(calendar.profile.login, calendar);
  const byWindow = (w: BoardWindow) => computeWindowStats(entry, w, today);
  const w12 = byWindow("12m");
  const w90 = byWindow("90d");
  const w30 = byWindow("30d");
  const w7 = byWindow("7d");

  const recentCounts28d: number[] = [];
  for (let i = 27; i >= 0; i--) {
    const d = isoMinusDays(today, i);
    recentCounts28d.push(entry.byDate[d] ?? 0);
  }

  return {
    total12m: w12.total,
    total90d: w90.total,
    total30d: w30.total,
    total7d: w7.total,
    activeDays12m: w12.activeDays,
    activeDays90d: w90.activeDays,
    activeDays30d: w30.activeDays,
    activeDays7d: w7.activeDays,
    currentStreak: w12.streak,
    streak90d: w90.streak,
    streak30d: w30.streak,
    streak7d: w7.streak,
    longestStreak: w12.longest,
    longestStreak90d: w90.longest,
    longestStreak30d: w30.longest,
    longestStreak7d: w7.longest,
    bestDayDate: w12.bestDay?.date ?? null,
    bestDayCount: w12.bestDay?.count ?? 0,
    peak90d: w90.bestDay?.count ?? 0,
    peakDate90d: w90.bestDay?.date ?? null,
    peak30d: w30.bestDay?.count ?? 0,
    peakDate30d: w30.bestDay?.date ?? null,
    peak7d: w7.bestDay?.count ?? 0,
    peakDate7d: w7.bestDay?.date ?? null,
    score12m: w12.score.total,
    score90d: w90.score.total,
    score30d: w30.score.total,
    score7d: w7.score.total,
    momentum30d: w30.momentumDelta,
    momentum7d: w7.momentumDelta,
    archetype12m: w12.archetype.id,
    archetype90d: w90.archetype.id,
    archetype30d: w30.archetype.id,
    archetype7d: w7.archetype.id,
    recentCounts28d,
    recentAsOf: today,
    metricVersion: METRIC_VERSION,
  };
}

/* ------------------------------------------------------------------ */
/* Batched GraphQL hydration with provenance & language evidence       */
/* ------------------------------------------------------------------ */

export type LanguageEvidenceItem = {
  language: string;
  repoCount: number;
  totalStars: number;
  confidence: number;
};

export type GraphqlHydratedUser = {
  githubUserId: number | null;
  accountType: string;
  profile: GithubProfile & { followers: number | null };
  days: DayCount[];
  /** Nullable typed totals: null means unobserved (e.g. HTML fallback), never fabricated 0. */
  commits: number | null;
  /** PRs opened (GraphQL totalPullRequestContributions — distinct from merged PRs). */
  pullRequests: number | null;
  reviews: number | null;
  issues: number | null;
  restricted: number | null;
  total: number;
  dataSource: DataSource;
  visibilityScope: VisibilityScope;
  completeness: DataCompleteness;
  languages: LanguageEvidenceItem[];
};

/** Split [fromIso, toIso] into <= chunkDays windows (90-day fallback path). */
export function chunkDateRange(
  fromIso: string,
  toIso: string,
  chunkDays = 90,
): Array<{ from: string; to: string }> {
  const chunks: Array<{ from: string; to: string }> = [];
  let cursor = fromIso;
  while (cursor <= toIso) {
    const endCandidate = (() => {
      const d = new Date(`${cursor}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + chunkDays - 1);
      return d.toISOString().slice(0, 10);
    })();
    const to = endCandidate < toIso ? endCandidate : toIso;
    chunks.push({ from: cursor, to });
    const next = new Date(`${to}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    cursor = next.toISOString().slice(0, 10);
  }
  return chunks;
}

export function rollingYearRange(today: string): { from: string; to: string } {
  return { from: isoMinusDays(today, 364), to: today };
}

const USER_FIELDS = `
  __typename
  databaseId
  login name avatarUrl url bio
  followers { totalCount }
  repositories(first: 15, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, orderBy: { field: PUSHED_AT, direction: DESC }) {
    nodes {
      stargazerCount
      primaryLanguage { name }
    }
  }
  contributionsCollection(from: $from, to: $to) {
    totalCommitContributions
    restrictedContributionsCount
    totalPullRequestContributions
    totalPullRequestReviewContributions
    totalIssueContributions
    contributionCalendar {
      totalContributions
      weeks { contributionDays { date contributionCount } }
    }
  }`;

/**
 * One aliased query for up to ~8 users. Logins are inlined only after the
 * caller validates them against USERNAME_PATTERN; date range stays parameterized.
 */
export function buildBatchedUserQuery(logins: string[]): string {
  const aliases = logins
    .map((login, i) => `u${i}: user(login: "${login}") { ${USER_FIELDS} }`)
    .join("\n");
  return `query BatchUsers($from: DateTime!, $to: DateTime!) {
    rateLimit { cost remaining resetAt }
    ${aliases}
  }`;
}

/**
 * Lightweight GraphQL Search discovery query (#10).
 * Uses `first: 100` without inline `contributionsCollection` so each GraphQL
 * search page returns up to 100 candidates in <1s instead of timing out on
 * heavy accounts at 10 users/page; full calendars are hydrated in Stage 2.
 */
export function buildFollowerSweepQuery(): string {
  return `query Sweep($query: String!, $cursor: String) {
    rateLimit { cost remaining resetAt }
    search(type: USER, query: $query, first: 100, after: $cursor) {
      userCount
      pageInfo { endCursor hasNextPage }
      nodes {
        ... on User {
          databaseId
          login
          followers { totalCount }
          repositories(privacy: PUBLIC) { totalCount }
        }
      }
    }
  }`;
}

type GqlUserNode = {
  __typename?: string;
  databaseId?: number | null;
  login?: string;
  name?: string | null;
  avatarUrl?: string;
  url?: string;
  bio?: string | null;
  followers?: { totalCount?: number };
  repositories?: {
    totalCount?: number;
    nodes?: Array<{
      stargazerCount?: number;
      primaryLanguage?: { name?: string | null } | null;
    } | null>;
  };
  contributionsCollection?: {
    totalCommitContributions?: number;
    restrictedContributionsCount?: number;
    totalPullRequestContributions?: number;
    totalPullRequestReviewContributions?: number;
    totalIssueContributions?: number;
    contributionCalendar?: {
      totalContributions?: number;
      weeks?: Array<{
        contributionDays?: Array<{ date?: string; contributionCount?: number }>;
      }>;
    };
  };
};

export function extractLanguageEvidence(
  nodes: Array<{
    stargazerCount?: number;
    primaryLanguage?: { name?: string | null } | null;
  } | null> | undefined,
): LanguageEvidenceItem[] {
  if (!nodes || nodes.length === 0) return [];
  const counts = new Map<string, { repoCount: number; totalStars: number }>();
  let totalReposWithLang = 0;
  for (const repo of nodes) {
    const lang = repo?.primaryLanguage?.name?.trim();
    if (!lang) continue;
    totalReposWithLang += 1;
    const prev = counts.get(lang) ?? { repoCount: 0, totalStars: 0 };
    counts.set(lang, {
      repoCount: prev.repoCount + 1,
      totalStars: prev.totalStars + (repo?.stargazerCount ?? 0),
    });
  }
  if (totalReposWithLang === 0) return [];
  return [...counts.entries()]
    .map(([language, stats]) => ({
      language,
      repoCount: stats.repoCount,
      totalStars: stats.totalStars,
      confidence: Number((stats.repoCount / totalReposWithLang).toFixed(3)),
    }))
    .sort((a, b) => b.repoCount - a.repoCount || b.totalStars - a.totalStars || a.language.localeCompare(b.language))
    .slice(0, 6);
}

export function parseGqlUserNode(
  node: GqlUserNode | null | undefined,
  dataSource: DataSource = "graphql",
): GraphqlHydratedUser | null {
  if (!node?.login) return null;
  const coll = node.contributionsCollection;
  const rawDays: Array<{ date: string; count: number }> = [];
  for (const week of coll?.contributionCalendar?.weeks ?? []) {
    for (const day of week.contributionDays ?? []) {
      if (day.date) rawDays.push({ date: day.date, count: day.contributionCount ?? 0 });
    }
  }
  rawDays.sort((a, b) => a.date.localeCompare(b.date));

  const hasTyped = Boolean(coll && typeof coll.totalCommitContributions === "number");
  const restricted =
    typeof coll?.restrictedContributionsCount === "number"
      ? coll.restrictedContributionsCount
      : null;

  return {
    githubUserId: typeof node.databaseId === "number" ? node.databaseId : null,
    accountType: node.__typename ?? "User",
    profile: {
      login: node.login,
      name: node.name ?? null,
      avatarUrl: node.avatarUrl ?? `https://github.com/${node.login}.png?size=96`,
      htmlUrl: node.url ?? `https://github.com/${node.login}`,
      bio: node.bio ?? null,
      followers: node.followers?.totalCount ?? null,
    },
    days: assignLevels(rawDays),
    commits: typeof coll?.totalCommitContributions === "number" ? coll.totalCommitContributions : null,
    pullRequests:
      typeof coll?.totalPullRequestContributions === "number"
        ? coll.totalPullRequestContributions
        : null,
    reviews:
      typeof coll?.totalPullRequestReviewContributions === "number"
        ? coll.totalPullRequestReviewContributions
        : null,
    issues:
      typeof coll?.totalIssueContributions === "number"
        ? coll.totalIssueContributions
        : null,
    restricted,
    total:
      coll?.contributionCalendar?.totalContributions ??
      rawDays.reduce((s, d) => s + d.count, 0),
    dataSource,
    visibilityScope:
      restricted !== null && restricted > 0
        ? "public-plus-anonymous-restricted"
        : "public-only",
    completeness: hasTyped && rawDays.length > 0 ? "complete" : "partial",
    languages: extractLanguageEvidence(node.repositories?.nodes),
  };
}

/**
 * Parse a batched aliased response. Returns users keyed by lowercase login,
 * missing logins (timeout/null), and observed GraphQL rate-limit metadata.
 */
export function parseBatchedResponse(
  body: unknown,
  logins: string[],
): {
  users: Map<string, GraphqlHydratedUser>;
  missing: string[];
  rateCost: number | null;
  rateRemaining: number | null;
  rateResetAt: string | null;
  rateLimited: boolean;
} {
  const users = new Map<string, GraphqlHydratedUser>();
  const missing: string[] = [];
  const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const data = (obj?.data ?? null) as Record<string, unknown> | null;
  const errors = Array.isArray(obj?.errors) ? (obj!.errors as Array<{ type?: string; message?: string }>) : [];
  const rateLimited = errors.some(
    (e) =>
      e?.type === "RATE_LIMITED" ||
      (typeof e?.message === "string" && /rate limit/i.test(e.message)),
  );
  const rate = data?.rateLimit as
    | { cost?: number; remaining?: number; resetAt?: string }
    | undefined;
  logins.forEach((login, i) => {
    const parsed = parseGqlUserNode(data?.[`u${i}`] as GqlUserNode | null, "graphql");
    if (parsed && parsed.days.length > 0) {
      users.set(parsed.profile.login.toLowerCase(), parsed);
    } else {
      missing.push(login);
    }
  });
  return {
    users,
    missing,
    rateCost: rate?.cost ?? null,
    rateRemaining: rate?.remaining ?? null,
    rateResetAt: rate?.resetAt ?? null,
    rateLimited,
  };
}

/** Follower-sweep page -> candidates ranked by inline yearly total. */
export function parseFollowerSweepPage(body: unknown): {
  candidates: Candidate[];
  userCount: number;
  endCursor: string | null;
  hasNextPage: boolean;
  rateCost: number | null;
  rateRemaining: number | null;
  rateResetAt: string | null;
} {
  const data =
    body && typeof body === "object"
      ? ((body as { data?: Record<string, unknown> }).data ?? null)
      : null;
  const search = (data?.search ?? null) as Record<string, unknown> | null;
  const rate = data?.rateLimit as
    | { cost?: number; remaining?: number; resetAt?: string }
    | undefined;
  const pageInfo = (search?.pageInfo ?? {}) as {
    endCursor?: string;
    hasNextPage?: boolean;
  };
  const nodes = Array.isArray(search?.nodes) ? (search!.nodes as GqlUserNode[]) : [];
  const candidates: Candidate[] = [];
  for (const node of nodes) {
    if (!node?.login || isKnownAutomationLogin(node.login)) continue;
    const total =
      node.contributionsCollection?.contributionCalendar?.totalContributions ?? null;
    const followers = node.followers?.totalCount ?? 0;
    const publicRepos = node.repositories?.totalCount ?? 0;
    const boost =
      total !== null
        ? Math.min(250, Math.round(Math.log10(1 + total) * 60))
        : Math.min(
            200,
            Math.round(Math.log10(1 + followers) * 30 + Math.log10(1 + publicRepos) * 20),
          );
    candidates.push({
      username: node.login,
      source: "followers",
      githubUserId: typeof node.databaseId === "number" ? node.databaseId : null,
      priority: SOURCE_PRIORITY.followers + boost,
      signals: {
        followers,
        ...(total !== null ? { total12m: total } : { publicRepos }),
      },
    });
  }
  return {
    candidates,
    userCount: typeof search?.userCount === "number" ? search.userCount : candidates.length,
    endCursor: pageInfo.endCursor ?? null,
    hasNextPage: Boolean(pageInfo.hasNextPage),
    rateCost: rate?.cost ?? null,
    rateRemaining: rate?.remaining ?? null,
    rateResetAt: rate?.resetAt ?? null,
  };
}

export const ECOSYSTEM_REPO_LANGUAGES = [
  "typescript",
  "python",
  "rust",
  "go",
  "c",
  "javascript",
] as const;

/**
 * Language-stratified starred OSS repository maintainer search (#10, #11).
 * Discovers personal repository owners AND recent human committers of
 * organization-owned OSS repositories, catching single-repo and lower-follower
 * specialists that pure follower sweeps miss.
 */
export function buildEcosystemMaintainersQuery(): string {
  return `query EcosystemRepos($query: String!, $cursor: String) {
    rateLimit { cost remaining resetAt }
    search(type: REPOSITORY, query: $query, first: 35, after: $cursor) {
      repositoryCount
      pageInfo { endCursor hasNextPage }
      nodes {
        ... on Repository {
          nameWithOwner
          stargazerCount
          owner {
            __typename
            login
            ... on User { databaseId }
          }
          defaultBranchRef {
            target {
              ... on Commit {
                history(first: 8) {
                  nodes {
                    author {
                      user {
                        databaseId
                        login
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }`;
}

export function parseEcosystemMaintainersPage(
  body: unknown,
  language: string,
): {
  candidates: Candidate[];
  endCursor: string | null;
  hasNextPage: boolean;
  rateCost: number | null;
  rateRemaining: number | null;
  rateResetAt: string | null;
} {
  const data =
    body && typeof body === "object"
      ? ((body as { data?: Record<string, unknown> }).data ?? null)
      : null;
  const search = (data?.search ?? null) as Record<string, unknown> | null;
  const rate = data?.rateLimit as
    | { cost?: number; remaining?: number; resetAt?: string }
    | undefined;
  const pageInfo = (search?.pageInfo ?? {}) as {
    endCursor?: string;
    hasNextPage?: boolean;
  };
  const nodes = Array.isArray(search?.nodes) ? search!.nodes : [];
  const seen = new Map<string, Candidate>();

  const addHandle = (
    login: string | undefined,
    databaseId: number | null | undefined,
    stars: number,
    repoName: string,
    isOwner: boolean,
  ) => {
    if (!login || isKnownAutomationLogin(login)) return;
    const key = login.toLowerCase();
    const boost = Math.min(180, Math.round(Math.log10(1 + stars) * 35)) + (isOwner ? 25 : 0);
    const priority = SOURCE_PRIORITY["ecosystem-repo"] + boost;
    const prev = seen.get(key);
    if (!prev || priority > prev.priority) {
      seen.set(key, {
        username: login,
        source: "ecosystem-repo",
        githubUserId: typeof databaseId === "number" ? databaseId : null,
        priority,
        signals: { language, repoStars: stars, repo: repoName },
      });
    }
  };

  for (const raw of nodes) {
    if (!raw || typeof raw !== "object") continue;
    const repo = raw as {
      nameWithOwner?: string;
      stargazerCount?: number;
      owner?: { __typename?: string; login?: string; databaseId?: number | null };
      defaultBranchRef?: {
        target?: {
          history?: {
            nodes?: Array<{
              author?: { user?: { databaseId?: number | null; login?: string } | null } | null;
            }>;
          };
        };
      };
    };
    const stars = Number(repo.stargazerCount ?? 0);
    const repoName = repo.nameWithOwner ?? language;
    if (repo.owner?.__typename === "User" && repo.owner.login) {
      addHandle(repo.owner.login, repo.owner.databaseId, stars, repoName, true);
    }
    const commits = repo.defaultBranchRef?.target?.history?.nodes ?? [];
    for (const c of commits) {
      const u = c?.author?.user;
      if (u?.login) {
        addHandle(u.login, u.databaseId, stars, repoName, false);
      }
    }
  }

  return {
    candidates: [...seen.values()],
    endCursor: pageInfo.endCursor ?? null,
    hasNextPage: Boolean(pageInfo.hasNextPage),
    rateCost: rate?.cost ?? null,
    rateRemaining: rate?.remaining ?? null,
    rateResetAt: rate?.resetAt ?? null,
  };
}

/** Merge 90-day chunk payloads for one user into a single hydrated user. */
export function mergeHydratedChunks(
  chunks: GraphqlHydratedUser[],
): GraphqlHydratedUser | null {
  const first = chunks[0];
  if (!first) return null;
  const byDate = new Map<string, number>();
  for (const chunk of chunks) {
    for (const day of chunk.days) byDate.set(day.date, day.count);
  }
  const days = assignLevels(
    [...byDate.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date)),
  );
  const sumNullable = (pick: (c: GraphqlHydratedUser) => number | null): number | null => {
    let anyKnown = false;
    let sum = 0;
    for (const c of chunks) {
      const v = pick(c);
      if (v !== null && v !== undefined) {
        anyKnown = true;
        sum += v;
      }
    }
    return anyKnown ? sum : null;
  };
  const restricted = sumNullable((c) => c.restricted);
  const allComplete = chunks.every((c) => c.completeness === "complete");
  return {
    githubUserId: first.githubUserId,
    accountType: first.accountType,
    profile: first.profile,
    days,
    commits: sumNullable((c) => c.commits),
    pullRequests: sumNullable((c) => c.pullRequests),
    reviews: sumNullable((c) => c.reviews),
    issues: sumNullable((c) => c.issues),
    restricted,
    total: days.reduce((s, d) => s + d.count, 0),
    dataSource: "graphql-90d",
    visibilityScope:
      restricted !== null && restricted > 0
        ? "public-plus-anonymous-restricted"
        : "public-only",
    completeness: allComplete ? "complete" : "partial",
    languages: first.languages,
  };
}

/** Convert a hydrated GraphQL user into the stored CalendarPayload shape. */
export function hydratedToCalendar(
  user: GraphqlHydratedUser,
  today: string,
  observedAt = new Date().toISOString(),
): CalendarPayload {
  const days = user.days.filter((d) => d.date <= today);
  const stats = computeStats(days, today);
  return {
    username: user.profile.login,
    profile: {
      login: user.profile.login,
      name: user.profile.name,
      avatarUrl: user.profile.avatarUrl,
      htmlUrl: user.profile.htmlUrl,
      bio: user.profile.bio,
    },
    range: {
      from: days[0]?.date ?? today,
      to: days[days.length - 1]?.date ?? today,
    },
    days,
    stats: { ...stats, priorTotal: null, priorPeriodLabel: null },
    provenance: {
      dataSource: user.dataSource,
      visibilityScope: user.visibilityScope,
      completeness: user.completeness,
      observedAt,
      metricVersion: METRIC_VERSION,
    },
  };
}
