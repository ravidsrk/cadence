/**
 * Authoritative SQL-ranked leaderboard service (#4, #9, #11, #12, #13, #14).
 *
 * Guarantees:
 * - ONE authoritative SQL query contract for all windows (7d, 30d, 90d, 12m),
 *   all sorts, selected-day mode (?d=YYYY-MM-DD via profile_daily_activity),
 *   server-side language cohorts, archetypes, and search.
 * - Concatenated pages (via keyset cursor OR offset) match the full-dataset
 *   ranking with exact tie-breaking `(metric DESC NULLS LAST, score_12m DESC, username ASC)`.
 * - Lightweight ranking rows return a 28-day sparkline instead of full 365-day
 *   calendar JSON so first-page compressed payload stays compact (<100KB).
 * - No global 10,000-profile admission cap.
 * - Public add/discover actions enqueue bounded jobs without firing global sweeps.
 */
import { getBoardCacheGeneration, getSql, invalidateBoardCache, type Sql } from "@/lib/db";
import {
  evaluateRecallBenchmark,
  type RecallEvaluation,
} from "./benchmark";
import {
  archetypeMetaFromId,
  BOARD_COHORT_VERSION,
  BOARD_PAGE_SIZE,
  BOARD_SEEDS,
  computeCadenceScore,
  decodeBoardCursor,
  encodeBoardCursor,
  parseBoardCohort,
  parseBoardSort,
  parseBoardWindow,
  windowLengthDays,
  type BoardEntry,
  type BoardSort,
  type BoardWindow,
  type BuilderArchetypeId,
} from "./board";
import { fetchCalendar } from "./fetch.server";
import { computeIndexedMetrics, DISCOVERY_QUERY_VERSION, SOURCE_PRIORITY } from "./indexer";
import {
  enqueueCandidates,
  ensureIndexerSchema,
  getIndexerStatus,
  syncDailyActivityRows,
  type IndexerStatus,
} from "./indexer.server";
import {
  enqueueBoundedUserJob,
  hashClientFromHeaders,
  type BoundedJobStatus,
} from "./jobs.server";
import { todayIso } from "./load";
import { isRollingYearCalendar, METRIC_VERSION } from "./provenance";
import { loadRankDeltasForBoard } from "./snapshots.server";
import type { CalendarPayload } from "./types";
import { isValidIsoDate, normalizeUsername } from "./username";

export type BoardPayload = {
  today: string;
  asOf: string;
  metricVersion: string;
  cohortVersion: string;
  window: BoardWindow;
  sort: BoardSort;
  date: string | null;
  cohort: string;
  /** null = no global storage cap (#12). */
  max: number | null;
  /** Total eligible indexed population across the whole index. */
  populationTotal: number;
  /** Total matching the active filters (cohort, archetype, search). */
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  entries: BoardEntry[];
  cohortCounts: Record<string, number>;
  indexer: IndexerStatus | null;
};

async function ensureSeedsIfEmpty(sql: Sql): Promise<void> {
  await ensureIndexerSchema(sql);
  const existing = await sql<{ n: number }>`
    select count(*)::int as n from board_profiles
  `.catch(() => [{ n: 0 }]);
  if ((existing[0]?.n ?? 0) === 0) {
    for (const seed of BOARD_SEEDS) {
      await sql`
        insert into board_profiles (username)
        values (${seed.toLowerCase()})
        on conflict (username) do nothing
      `.catch(() => {});
    }
  }
}

/**
 * Persist a verified rolling-year calendar snapshot and ALL per-window
 * materialized metrics + daily activity rows, respecting suppression and
 * provenance guards (#4, #6, #12, #17).
 */
export async function persistCalendarSnapshot(
  sql: Sql,
  username: string,
  today: string,
  calendar: CalendarPayload,
  source = "organic",
): Promise<boolean> {
  try {
    // Guard #6: historical-year or partial-window views MUST NOT overwrite the rolling-year ranking snapshot
    if (!isRollingYearCalendar(calendar, today)) return false;

    const lower = username.toLowerCase();
    // Honor persistent suppression (#17)
    const suppressed = await sql<{ ok: boolean }>`
      select true as ok from board_profiles
      where username = ${lower} and suppressed = true
      union all
      select true as ok from profile_claims
      where lower(username) = ${lower} and suppressed = true
      limit 1
    `.catch(() => []);
    if (suppressed.length > 0) return false;

    const metrics = computeIndexedMetrics(calendar, today);
    const observedAt = calendar.provenance?.observedAt ?? new Date().toISOString();
    const dataSource = calendar.provenance?.dataSource ?? "html-calendar";
    const visibilityScope =
      calendar.provenance?.visibilityScope ?? "public-plus-anonymous-restricted";
    const completeness = calendar.provenance?.completeness ?? "calendar-only";

    await sql`
      insert into board_profiles (
        username, calendar_json, cached_today, updated_at,
        login_display, display_name, avatar_url, github_user_id,
        data_source, visibility_scope, completeness, observed_at, metric_version,
        total_12m, total_90d, total_30d, total_7d,
        active_days_12m, active_days_90d, active_days_30d, active_days_7d,
        current_streak, streak_90d, streak_30d, streak_7d,
        longest_streak, longest_streak_90d, longest_streak_30d, longest_streak_7d,
        best_day_date, best_day_count,
        peak_90d, peak_date_90d, peak_30d, peak_date_30d, peak_7d, peak_date_7d,
        score_12m, score_90d, score_30d, score_7d,
        momentum_30d, momentum_7d,
        archetype_12m, archetype_90d, archetype_30d, archetype_7d,
        recent_counts_28d, recent_as_of,
        source, indexed_at
      ) values (
        ${lower}, ${JSON.stringify(calendar)}::jsonb, ${today}, ${observedAt}::timestamptz,
        ${calendar.profile.login}, ${calendar.profile.name}, ${calendar.profile.avatarUrl},
        ${calendar.profile.githubUserId ?? null},
        ${dataSource}, ${visibilityScope}, ${completeness}, ${observedAt}::timestamptz, ${METRIC_VERSION},
        ${metrics.total12m}, ${metrics.total90d}, ${metrics.total30d}, ${metrics.total7d},
        ${metrics.activeDays12m}, ${metrics.activeDays90d}, ${metrics.activeDays30d}, ${metrics.activeDays7d},
        ${metrics.currentStreak}, ${metrics.streak90d}, ${metrics.streak30d}, ${metrics.streak7d},
        ${metrics.longestStreak}, ${metrics.longestStreak90d}, ${metrics.longestStreak30d}, ${metrics.longestStreak7d},
        ${metrics.bestDayDate}, ${metrics.bestDayCount},
        ${metrics.peak90d}, ${metrics.peakDate90d}, ${metrics.peak30d}, ${metrics.peakDate30d},
        ${metrics.peak7d}, ${metrics.peakDate7d},
        ${metrics.score12m}, ${metrics.score90d}, ${metrics.score30d}, ${metrics.score7d},
        ${metrics.momentum30d}, ${metrics.momentum7d},
        ${metrics.archetype12m}, ${metrics.archetype90d}, ${metrics.archetype30d}, ${metrics.archetype7d},
        ${JSON.stringify(metrics.recentCounts28d)}::jsonb, ${metrics.recentAsOf},
        ${source}, ${observedAt}::timestamptz
      )
      on conflict (username) do update set
        calendar_json = excluded.calendar_json,
        cached_today = excluded.cached_today,
        updated_at = excluded.updated_at,
        login_display = excluded.login_display,
        display_name = excluded.display_name,
        avatar_url = excluded.avatar_url,
        github_user_id = coalesce(excluded.github_user_id, board_profiles.github_user_id),
        -- Preserve higher-fidelity GraphQL source/completeness if organic view only fetched HTML
        data_source = case
          when board_profiles.data_source in ('graphql', 'graphql-90d')
            and excluded.data_source in ('html-calendar', 'jogruber-mirror')
          then board_profiles.data_source
          else excluded.data_source
        end,
        completeness = case
          when board_profiles.completeness = 'complete' and excluded.completeness <> 'complete'
          then board_profiles.completeness
          else excluded.completeness
        end,
        observed_at = excluded.observed_at,
        metric_version = excluded.metric_version,
        total_12m = excluded.total_12m,
        total_90d = excluded.total_90d,
        total_30d = excluded.total_30d,
        total_7d = excluded.total_7d,
        active_days_12m = excluded.active_days_12m,
        active_days_90d = excluded.active_days_90d,
        active_days_30d = excluded.active_days_30d,
        active_days_7d = excluded.active_days_7d,
        current_streak = excluded.current_streak,
        streak_90d = excluded.streak_90d,
        streak_30d = excluded.streak_30d,
        streak_7d = excluded.streak_7d,
        longest_streak = excluded.longest_streak,
        longest_streak_90d = excluded.longest_streak_90d,
        longest_streak_30d = excluded.longest_streak_30d,
        longest_streak_7d = excluded.longest_streak_7d,
        best_day_date = excluded.best_day_date,
        best_day_count = excluded.best_day_count,
        peak_90d = excluded.peak_90d,
        peak_date_90d = excluded.peak_date_90d,
        peak_30d = excluded.peak_30d,
        peak_date_30d = excluded.peak_date_30d,
        peak_7d = excluded.peak_7d,
        peak_date_7d = excluded.peak_date_7d,
        score_12m = excluded.score_12m,
        score_90d = excluded.score_90d,
        score_30d = excluded.score_30d,
        score_7d = excluded.score_7d,
        momentum_30d = excluded.momentum_30d,
        momentum_7d = excluded.momentum_7d,
        archetype_12m = excluded.archetype_12m,
        archetype_90d = excluded.archetype_90d,
        archetype_30d = excluded.archetype_30d,
        archetype_7d = excluded.archetype_7d,
        recent_counts_28d = excluded.recent_counts_28d,
        recent_as_of = excluded.recent_as_of,
        source = coalesce(board_profiles.source, excluded.source),
        indexed_at = excluded.indexed_at
      where not board_profiles.suppressed
    `;

    await syncDailyActivityRows(sql, lower, calendar.days);
    invalidateBoardSummaryCache(sql);
    return true;
  } catch {
    return false;
  }
}

/** Channel 4: rolling-year profile views join the index without any 10k cap (#12). */
export async function autoSyncBoardProfile(
  calendar: CalendarPayload,
  today: string,
): Promise<void> {
  try {
    if (!isRollingYearCalendar(calendar, today)) return;
    const login = calendar.profile.login.toLowerCase();
    const sql = await getSql();
    await ensureIndexerSchema(sql);
    const saved = await persistCalendarSnapshot(sql, login, today, calendar, "organic");
    if (saved) {
      await enqueueCandidates(sql, [
        {
          username: login,
          githubUserId: calendar.profile.githubUserId ?? null,
          source: "organic",
          priority: SOURCE_PRIORITY.organic,
        },
      ]).catch(() => 0);
    }
  } catch {
    // Non-fatal background sync
  }
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      if (item === undefined) return;
      out[index] = await fn(item);
    }
  }
  const n = Math.min(Math.max(limit, 1), items.length || 1);
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

/* ------------------------------------------------------------------ */
/* Authoritative SQL column mapping per (sort, window) (#4)            */
/* ------------------------------------------------------------------ */

type WindowColumnSet = {
  score: string;
  total: string;
  activeDays: string;
  streak: string;
  longest: string;
  peak: string;
  peakDate: string;
  momentum: string;
  archetype: string;
};

const WINDOW_COLUMNS: Record<BoardWindow, WindowColumnSet> = {
  "7d": {
    score: "bp.score_7d",
    total: "bp.total_7d",
    activeDays: "bp.active_days_7d",
    streak: "bp.streak_7d",
    longest: "bp.longest_streak_7d",
    peak: "bp.peak_7d",
    peakDate: "bp.peak_date_7d",
    momentum: "bp.momentum_7d",
    archetype: "bp.archetype_7d",
  },
  "30d": {
    score: "bp.score_30d",
    total: "bp.total_30d",
    activeDays: "bp.active_days_30d",
    streak: "bp.streak_30d",
    longest: "bp.longest_streak_30d",
    peak: "bp.peak_30d",
    peakDate: "bp.peak_date_30d",
    momentum: "bp.momentum_30d",
    archetype: "bp.archetype_30d",
  },
  "90d": {
    score: "bp.score_90d",
    total: "bp.total_90d",
    activeDays: "bp.active_days_90d",
    streak: "bp.streak_90d",
    longest: "bp.longest_streak_90d",
    peak: "bp.peak_90d",
    peakDate: "bp.peak_date_90d",
    momentum: "bp.momentum_30d",
    archetype: "bp.archetype_90d",
  },
  "12m": {
    score: "bp.score_12m",
    total: "bp.total_12m",
    activeDays: "bp.active_days_12m",
    streak: "bp.current_streak",
    longest: "bp.longest_streak",
    peak: "bp.best_day_count",
    peakDate: "bp.best_day_date",
    momentum: "bp.momentum_30d",
    archetype: "bp.archetype_12m",
  },
};

function sortExprFor(sort: BoardSort, window: BoardWindow, hasDate: boolean): {
  expr: string;
  nullable: boolean;
} {
  if (hasDate) return { expr: "coalesce(pda.count, 0)", nullable: false };
  const cols = WINDOW_COLUMNS[window];
  switch (sort) {
    case "volume":
      return { expr: cols.total, nullable: false };
    case "peak":
      return { expr: cols.peak, nullable: false };
    case "streak":
      return { expr: cols.streak, nullable: false };
    case "consistency":
    case "active":
      return { expr: cols.activeDays, nullable: false };
    case "momentum":
      return { expr: cols.momentum, nullable: true };
    case "score":
    case "day":
    default:
      return { expr: cols.score, nullable: false };
  }
}

export type LoadBoardOptions = {
  sort?: BoardSort;
  window?: BoardWindow;
  date?: string;
  cohort?: string;
  archetype?: BuilderArchetypeId;
  q?: string;
  limit?: number;
  offset?: number;
  cursor?: string;
  includeIndexerStatus?: boolean;
  today?: string;
};

type LightweightSqlRow = {
  username: string;
  login_display: string | null;
  display_name: string | null;
  avatar_url: string | null;
  w_score: number;
  score_12m: number;
  w_total: number;
  w_active_days: number;
  w_streak: number;
  w_longest: number;
  w_peak: number;
  w_peak_date: string | null;
  w_momentum: number | null;
  w_archetype: string | null;
  recent_counts_28d: number[] | string | null;
  primary_languages: string[] | null;
  observed_at: string | Date | null;
  data_source: string | null;
  completeness: string | null;
  eligibility_state: string | null;
  day_count: number | null;
  sort_val: number | null;
};

function parseRecentCounts(raw: number[] | string | null): number[] {
  if (Array.isArray(raw)) return raw.map((n) => Number(n) || 0);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.map((n) => Number(n) || 0);
    } catch {
      return [];
    }
  }
  return [];
}

type BoardSummaryCacheEntry = {
  generation: number;
  populationTotal: number;
  asOf: string;
  cohortCounts: Record<string, number>;
  expiresAt: number;
};

const BOARD_SUMMARY_TTL_MS = 15_000;
const boardSummaryCache = new WeakMap<object, BoardSummaryCacheEntry>();

/** Clear cached aggregate population/cohort counts after writes or suppression. */
export function invalidateBoardSummaryCache(sql?: Sql): void {
  if (sql) {
    boardSummaryCache.delete(sql);
    invalidateBoardCache(sql);
  }
}

async function loadBoardSummary(
  sql: Sql,
  eligibleFilter: string,
  bypassCache = false,
): Promise<{ populationTotal: number; asOf: string; cohortCounts: Record<string, number> }> {
  const now = Date.now();
  const generation = getBoardCacheGeneration(sql);
  if (!bypassCache) {
    const cached = boardSummaryCache.get(sql);
    if (cached && cached.generation === generation && cached.expiresAt > now) {
      return {
        populationTotal: cached.populationTotal,
        asOf: cached.asOf,
        cohortCounts: cached.cohortCounts,
      };
    }
  }

  const [popRows, langCountRows, unknownRows] = await Promise.all([
    sql.query<{ n: number; max_obs: string | Date | null }>(
      `select count(*)::int as n, max(coalesce(bp.observed_at, bp.indexed_at)) as max_obs
       from board_profiles bp
       where ${eligibleFilter}`,
    ),
    sql
      .query<{ lang: string; n: number }>(
        `select lang, count(*)::int as n
         from board_profiles bp, unnest(bp.primary_languages) as lang
         where ${eligibleFilter}
         group by lang
         order by n desc
         limit 16`,
      )
      .catch(() => []),
    sql
      .query<{ n: number }>(
        `select count(*)::int as n from board_profiles bp
         where ${eligibleFilter} and coalesce(cardinality(bp.primary_languages), 0) = 0`,
      )
      .catch(() => []),
  ]);

  const populationTotal = Number(popRows[0]?.n ?? 0);
  const asOfRaw = popRows[0]?.max_obs;
  const asOf =
    asOfRaw instanceof Date
      ? asOfRaw.toISOString()
      : asOfRaw
        ? String(asOfRaw)
        : new Date().toISOString();

  const cohortCounts: Record<string, number> = { "": populationTotal };
  for (const r of langCountRows) cohortCounts[r.lang] = Number(r.n);
  cohortCounts.unknown = Number(unknownRows[0]?.n ?? 0);

  if (populationTotal > 0) {
    boardSummaryCache.set(sql, {
      generation,
      populationTotal,
      asOf,
      cohortCounts,
      expiresAt: now + BOARD_SUMMARY_TTL_MS,
    });
  }
  return { populationTotal, asOf, cohortCounts };
}

/**
 * Authoritative SQL leaderboard loader (#4, #12, #13, #14).
 * Never fetches GitHub on cache hit; returns compact summary rows; preserves
 * exact server order across every page boundary.
 */
export async function loadBoard(
  input: BoardSort | LoadBoardOptions = "score",
  sqlOverride?: Sql,
): Promise<BoardPayload> {
  const options: LoadBoardOptions =
    typeof input === "string" ? { sort: input } : input;
  const date =
    options.date && isValidIsoDate(options.date) ? options.date : null;
  const sort: BoardSort = date ? "day" : parseBoardSort(options.sort);
  const window: BoardWindow = parseBoardWindow(options.window);
  const cohort = parseBoardCohort(options.cohort);
  const archetype = options.archetype;
  const q = options.q?.trim().toLowerCase() ?? "";
  const limit = Math.min(200, Math.max(1, options.limit ?? BOARD_PAGE_SIZE));
  const decodedCursor = decodeBoardCursor(options.cursor);
  const offset = decodedCursor ? decodedCursor.rank : Math.max(0, options.offset ?? 0);
  const today = options.today ?? todayIso();

  const sql = sqlOverride ?? (await getSql());
  await ensureSeedsIfEmpty(sql);

  const eligibleFilter = `not bp.suppressed
    and bp.eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and bp.calendar_json is not null`;

  const { populationTotal, asOf, cohortCounts } = await loadBoardSummary(
    sql,
    eligibleFilter,
  );

  // Cold start (fresh empty preview DB): hydrate initial seeds once so first visit isn't blank
  if (populationTotal === 0 && offset === 0 && !sqlOverride) {
    const stored = await sql<{ username: string }>`
      select username from board_profiles order by added_at asc limit 16
    `;
    await mapPool(stored, 6, async (row) => {
      const live = await fetchCalendar({ username: row.username, today });
      if (!("error" in live)) {
        await persistCalendarSnapshot(sql, row.username, today, live, "seed");
      }
      return row.username;
    });
    void enqueueCandidates(
      sql,
      stored.map((r) => ({
        username: r.username,
        source: "seed" as const,
        priority: SOURCE_PRIORITY.seed,
      })),
    ).catch(() => 0);
    invalidateBoardSummaryCache(sql);
    // Re-query authoritatively after cold seed
    const afterSeed = await sql.query<{ n: number }>(
      `select count(*)::int as n from board_profiles bp where ${eligibleFilter}`,
    );
    if (Number(afterSeed[0]?.n ?? 0) > 0) {
      return loadBoard(options, sql);
    }
  }

  const wCols = WINDOW_COLUMNS[window];
  const { expr: sortExpr, nullable: sortNullable } = sortExprFor(
    sort,
    window,
    Boolean(date),
  );
  const isPrimaryScore12m = sortExpr === "bp.score_12m";

  // Build parameterized WHERE clauses shared by COUNT and SELECT
  const params: unknown[] = [];
  const nextParam = (val: unknown) => {
    params.push(val);
    return `$${params.length}`;
  };

  let joinClause = "";
  if (date) {
    const pDate = nextParam(date);
    joinClause = `left join profile_daily_activity pda on pda.username = bp.username and pda.activity_date = ${pDate}`;
  }

  const whereParts: string[] = [eligibleFilter];
  if (cohort === "unknown") {
    whereParts.push(`coalesce(cardinality(bp.primary_languages), 0) = 0`);
  } else if (cohort) {
    const pCohort = nextParam(cohort);
    whereParts.push(`bp.primary_languages @> array[${pCohort}]::text[]`);
  }
  if (archetype) {
    const pArch = nextParam(archetype);
    whereParts.push(`${wCols.archetype} = ${pArch}`);
  }
  if (q) {
    const pLike = nextParam(`%${q}%`);
    whereParts.push(
      `(lower(bp.username) like ${pLike} or lower(coalesce(bp.display_name, '')) like ${pLike})`,
    );
  }

  const baseWhere = whereParts.join(" and ");

  // Total matching the active filters (same population for rank, total, hasMore).
  // Reuse cached population / cohort counts when no additional search or archetype
  // filter is active so 100k+ warm queries stay sub-20ms (#12).
  let filteredTotal: number;
  if (!archetype && !q && !cohort) {
    filteredTotal = populationTotal;
  } else if (!archetype && !q && cohort && cohortCounts[cohort] !== undefined) {
    filteredTotal = cohortCounts[cohort];
  } else {
    const filteredTotalRows = await sql.query<{ n: number }>(
      `select count(*)::int as n from board_profiles bp ${joinClause} where ${baseWhere}`,
      params,
    );
    filteredTotal = Number(filteredTotalRows[0]?.n ?? 0);
  }

  // Keyset cursor predicate (when cursor is supplied) aligned with partial indexes (#12)
  const queryParams = [...params];
  const nextQParam = (val: unknown) => {
    queryParams.push(val);
    return `$${queryParams.length}`;
  };
  let cursorWhere = "";
  if (decodedCursor) {
    const pUser = nextQParam(decodedCursor.u);
    if (isPrimaryScore12m) {
      const pVal = nextQParam(decodedCursor.v ?? decodedCursor.s12);
      cursorWhere = `and (bp.score_12m < ${pVal} or (bp.score_12m = ${pVal} and bp.username > ${pUser}))`;
    } else {
      const pS12 = nextQParam(decodedCursor.s12);
      if (decodedCursor.v === null) {
        cursorWhere = `and (${sortExpr} is null and (bp.score_12m < ${pS12} or (bp.score_12m = ${pS12} and bp.username > ${pUser})))`;
      } else {
        const pVal = nextQParam(decodedCursor.v);
        const nullTail = sortNullable ? `(${sortExpr} is null) or ` : "";
        cursorWhere = `and (${nullTail}(${sortExpr} < ${pVal}) or (${sortExpr} = ${pVal} and (bp.score_12m < ${pS12} or (bp.score_12m = ${pS12} and bp.username > ${pUser}))))`;
      }
    }
  }

  const orderClause = isPrimaryScore12m
    ? "bp.score_12m desc, bp.username asc"
    : sortNullable
      ? `${sortExpr} desc nulls last, bp.score_12m desc, bp.username asc`
      : `${sortExpr} desc, bp.score_12m desc, bp.username asc`;

  const pLimit = nextQParam(limit + 1); // fetch 1 extra row to compute exact hasMore
  const offsetClause = decodedCursor ? "" : `offset ${nextQParam(offset)}`;

  const rows = await sql.query<LightweightSqlRow>(
    `select
       bp.username,
       bp.login_display,
       bp.display_name,
       bp.avatar_url,
       ${wCols.score} as w_score,
       bp.score_12m,
       ${wCols.total} as w_total,
       ${wCols.activeDays} as w_active_days,
       ${wCols.streak} as w_streak,
       ${wCols.longest} as w_longest,
       ${wCols.peak} as w_peak,
       ${wCols.peakDate} as w_peak_date,
       ${wCols.momentum} as w_momentum,
       ${wCols.archetype} as w_archetype,
       bp.recent_counts_28d,
       bp.primary_languages,
       coalesce(bp.observed_at, bp.indexed_at) as observed_at,
       bp.data_source,
       bp.completeness,
       bp.eligibility_state,
       ${date ? "coalesce(pda.count, 0)" : "null"} as day_count,
       ${sortExpr} as sort_val
     from board_profiles bp
     ${joinClause}
     where ${baseWhere} ${cursorWhere}
     order by ${orderClause}
     limit ${pLimit} ${offsetClause}`,
    queryParams,
  );

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const wDays = windowLengthDays(window);

  const entries: BoardEntry[] = pageRows.map((row, idx) => {
    const login = row.login_display || row.username;
    const total = Number(row.w_total ?? 0);
    const activeDays = Number(row.w_active_days ?? 0);
    const streak = Number(row.w_streak ?? 0);
    const longest = Number(row.w_longest ?? 0);
    const peak = Number(row.w_peak ?? 0);
    const score = computeCadenceScore({
      total,
      activeDays,
      windowDays: wDays,
      currentStreak: streak,
      longestStreak: longest,
      bestDayCount: peak,
    });
    const observedAt =
      row.observed_at instanceof Date
        ? row.observed_at.toISOString()
        : row.observed_at
          ? String(row.observed_at)
          : null;
    const dayCount = date ? Number(row.day_count ?? 0) : null;

    return {
      username: login,
      rank: offset + idx + 1,
      profile: {
        login,
        name: row.display_name,
        avatarUrl: row.avatar_url || `https://github.com/${login}.png?size=96`,
        htmlUrl: `https://github.com/${login}`,
        bio: null,
      },
      streak,
      longest,
      consistency: activeDays / wDays,
      activeDays,
      total,
      bestDay:
        peak > 0 && row.w_peak_date
          ? { date: row.w_peak_date, count: peak }
          : null,
      recentCounts: parseRecentCounts(row.recent_counts_28d),
      byDate: date && dayCount !== null ? { [date]: dayCount } : {},
      selectedDayCount: dayCount,
      score: { ...score, total: Number(row.w_score ?? score.total) },
      momentumDelta: row.w_momentum !== null ? Number(row.w_momentum) : null,
      archetype: archetypeMetaFromId(row.w_archetype),
      languages: Array.isArray(row.primary_languages)
        ? row.primary_languages
        : [],
      observedAt,
      dataSource: row.data_source,
      completeness: row.completeness,
      eligibilityState: row.eligibility_state,
      rankDelta: null,
      error: null,
    };
  });

  // Attach real snapshot rank movement deltas when available (#13)
  if (!date && entries.length > 0) {
    const deltas = await loadRankDeltasForBoard(sql, {
      windowKey: window,
      sortKey: sort,
      cohortKey: cohort || "all",
      asOfDate: today,
      currentPopulation: filteredTotal,
      entries: entries.map((e) => ({ username: e.username, rank: e.rank })),
    });
    for (const entry of entries) {
      entry.rankDelta = deltas.get(entry.username.toLowerCase()) ?? null;
    }
  }

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeBoardCursor({
          v: lastRow.sort_val === null ? null : Number(lastRow.sort_val),
          s12: Number(lastRow.score_12m ?? 0),
          u: lastRow.username,
          rank: offset + pageRows.length,
          asOf,
        })
      : null;

  const indexer =
    options.includeIndexerStatus === false
      ? null
      : await getIndexerStatus(sql).catch(() => null);

  return {
    today,
    asOf,
    metricVersion: METRIC_VERSION,
    cohortVersion: BOARD_COHORT_VERSION,
    window,
    sort,
    date,
    cohort,
    max: null,
    populationTotal,
    total: filteredTotal,
    offset,
    limit,
    hasMore,
    nextCursor,
    entries,
    cohortCounts,
    indexer,
  };
}

/**
 * Bounded public builder submission (#9): enforces per-client quota,
 * suppression, cooldown, and job coalescing — never runs an unrestricted sweep.
 */
export async function addBoardProfile(
  raw: string,
  headers?: Headers | Record<string, string | undefined>,
): Promise<
  | { ok: true; already: boolean; jobStatus: BoundedJobStatus }
  | { ok: false; error: string; retryAfterSec?: number }
> {
  const username = normalizeUsername(raw);
  if (!username) {
    return { ok: false, error: "Enter a GitHub username or profile URL." };
  }
  const lower = username.toLowerCase();
  const sql = await getSql();
  await ensureIndexerSchema(sql);

  const clientHash = hashClientFromHeaders(headers);
  const job = await enqueueBoundedUserJob(sql, {
    rawUsername: lower,
    kind: "manual-add",
    source: "manual",
    clientHash,
    cooldownMinutes: 15,
  });

  if (job.status === "rate_limited") {
    return { ok: false, error: job.message, retryAfterSec: job.retryAfterSec };
  }
  if (job.status === "suppressed") {
    return { ok: false, error: job.message };
  }
  if (job.status === "invalid" || job.status === "unavailable") {
    return { ok: false, error: job.message };
  }
  if (job.status === "already_fresh") {
    return { ok: true, already: true, jobStatus: job };
  }

  // If newly submitted and not yet hydrated, fetch THIS single profile's public
  // calendar so the submitter gets immediate feedback while full GraphQL
  // enrichment runs on the next background worker drain.
  const existing = await sql<{ has_cal: boolean }>`
    select (calendar_json is not null) as has_cal
    from board_profiles where username = ${lower} limit 1
  `;
  const alreadyOnBoard = Boolean(existing[0]?.has_cal);
  if (!alreadyOnBoard) {
    const today = todayIso();
    const calendar = await fetchCalendar({ username: lower, today });
    if ("error" in calendar) {
      if (calendar.code === "not_found") {
        return { ok: false, error: "GitHub has no public user with that login." };
      }
      return { ok: false, error: calendar.error };
    }
    await persistCalendarSnapshot(sql, lower, today, calendar, "manual");
  }

  return { ok: true, already: alreadyOnBoard, jobStatus: job };
}

/**
 * Bounded public trending discovery (#9): enqueues discovered handles into
 * candidate_queue for the background worker WITHOUT running inline global
 * `processQueue()` sweeps on anonymous page clicks.
 */
async function enqueueDiscoveredHandles(
  usernames: string[],
  source: "trending" | "trending-repo",
): Promise<{ enqueued: number; addedCount: number }> {
  const sql = await getSql();
  await ensureIndexerSchema(sql);
  const bounded = usernames.slice(0, 25);
  const enqueued = await enqueueCandidates(
    sql,
    bounded.map((username) => ({
      username,
      source,
      priority: SOURCE_PRIORITY[source],
    })),
  );
  return { enqueued, addedCount: 0 };
}

export async function discoverTrendingDevelopers(input: {
  language?: string;
  since?: "daily" | "weekly" | "monthly";
  syncToBoard?: boolean;
}) {
  const { fetchTrendingDevelopers } = await import("./treg.server");
  const result = await fetchTrendingDevelopers({
    language: input.language,
    since: input.since,
  });
  let addedCount = 0;
  let enqueued = 0;
  if (input.syncToBoard && result.developers.length > 0) {
    ({ addedCount, enqueued } = await enqueueDiscoveredHandles(
      result.developers.map((d) => d.username),
      "trending",
    ));
  }
  return { ...result, addedCount, enqueued };
}

export async function discoverTrendingRepositories(input: {
  language?: string;
  since?: "daily" | "weekly" | "monthly";
  syncToBoard?: boolean;
}) {
  const { fetchTrendingRepositories } = await import("./treg.server");
  const result = await fetchTrendingRepositories({
    language: input.language,
    since: input.since,
  });
  let addedCount = 0;
  let enqueued = 0;
  if (input.syncToBoard && result.repositories.length > 0) {
    const owners = Array.from(new Set(result.repositories.map((r) => r.owner)));
    ({ addedCount, enqueued } = await enqueueDiscoveredHandles(
      owners,
      "trending-repo",
    ));
  }
  return { ...result, addedCount, enqueued };
}

/* ------------------------------------------------------------------ */
/* Coverage & freshness transparency report (#11)                      */
/* ------------------------------------------------------------------ */

export type CoverageReport = {
  generatedAt: string;
  metricVersion: string;
  queryVersion: string;
  cohortVersion: string;
  population: {
    eligibleIndexed: number;
    suspectedReview: number;
    excludedAutomation: number;
    suppressed: number;
    totalStored: number;
  };
  freshness: {
    lastObservedAt: string | null;
    p50AgeHours: number | null;
    p95AgeHours: number | null;
    top1kP95AgeHours: number | null;
    staleOver6hShare: number;
    staleOver48hShare: number;
  };
  channels: Array<{ source: string; count: number }>;
  checkpoints: Array<{
    lane: string;
    partitions: number;
    itemsDiscovered: number;
    latestWatermark: string | null;
    updatedAt: string | null;
  }>;
  benchmark: {
    heldOut: RecallEvaluation;
    tuning: RecallEvaluation;
  };
  indexer: IndexerStatus;
  populationDisclosure: string;
};

export async function loadCoverageReport(sqlOverride?: Sql): Promise<CoverageReport> {
  const sql = sqlOverride ?? (await getSql());
  await ensureIndexerSchema(sql);

  const [indexer, indexedRows, channelRows, checkpointRows, ageRows] = await Promise.all([
    getIndexerStatus(sql),
    sql<{ username: string; source: string | null }>`
      select username, source from board_profiles
      where not suppressed
        and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
        and calendar_json is not null
    `,
    sql<{ source: string; n: number }>`
      select coalesce(source, 'unknown') as source, count(*)::int as n
      from board_profiles
      where not suppressed and calendar_json is not null
      group by coalesce(source, 'unknown')
      order by n desc
    `,
    sql<{
      lane: string;
      partitions: number;
      items: number;
      watermark: string | null;
      updated_at: string | Date | null;
    }>`
      select
        lane,
        count(*)::int as partitions,
        coalesce(sum(items_discovered), 0)::int as items,
        max(watermark) as watermark,
        max(updated_at) as updated_at
      from discovery_checkpoints
      group by lane
      order by lane asc
    `.catch(() => []),
    sql<{ age_hours: number; rank_idx: number }>`
      select
        extract(epoch from (now() - coalesce(observed_at, indexed_at))) / 3600.0 as age_hours,
        row_number() over (order by score_12m desc, username asc)::int as rank_idx
      from board_profiles
      where not suppressed
        and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
        and calendar_json is not null
        and coalesce(observed_at, indexed_at) is not null
    `.catch(() => []),
  ]);

  const indexedMap = new Map<string, { source: string | null }>();
  for (const r of indexedRows) {
    indexedMap.set(r.username.toLowerCase(), { source: r.source });
  }

  const percentile = (vals: number[], p: number): number | null => {
    if (vals.length === 0) return null;
    const sorted = [...vals].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
    return Number(Math.max(0, sorted[idx] ?? 0).toFixed(2));
  };

  const allAges = ageRows.map((r) => Number(r.age_hours)).filter(Number.isFinite);
  const top1kAges = ageRows
    .filter((r) => Number(r.rank_idx) <= 1000)
    .map((r) => Number(r.age_hours))
    .filter(Number.isFinite);
  const eligibleCount = indexedRows.length;
  const stale6 = allAges.filter((a) => a > 6).length;
  const stale48 = allAges.filter((a) => a > 48).length;

  const totalStoredRows = await sql<{ n: number }>`
    select count(*)::int as n from board_profiles
  `.catch(() => [{ n: eligibleCount }]);

  const nowIso = new Date().toISOString();
  return {
    generatedAt: nowIso,
    metricVersion: METRIC_VERSION,
    queryVersion: DISCOVERY_QUERY_VERSION,
    cohortVersion: BOARD_COHORT_VERSION,
    population: {
      eligibleIndexed: eligibleCount,
      suspectedReview: indexer.suspectedReview,
      excludedAutomation: indexer.botsFiltered,
      suppressed: indexer.suppressed,
      totalStored: Number(totalStoredRows[0]?.n ?? eligibleCount),
    },
    freshness: {
      lastObservedAt: indexer.freshness.lastObservedAt,
      p50AgeHours: percentile(allAges, 0.5),
      p95AgeHours: percentile(allAges, 0.95),
      top1kP95AgeHours: percentile(top1kAges, 0.95),
      staleOver6hShare:
        eligibleCount > 0 ? Number((stale6 / eligibleCount).toFixed(4)) : 0,
      staleOver48hShare:
        eligibleCount > 0 ? Number((stale48 / eligibleCount).toFixed(4)) : 0,
    },
    channels: channelRows.map((r) => ({ source: r.source, count: Number(r.n) })),
    checkpoints: checkpointRows.map((c) => ({
      lane: c.lane,
      partitions: Number(c.partitions),
      itemsDiscovered: Number(c.items),
      latestWatermark: c.watermark,
      updatedAt:
        c.updated_at instanceof Date
          ? c.updated_at.toISOString()
          : c.updated_at
            ? String(c.updated_at)
            : null,
    })),
    benchmark: {
      heldOut: evaluateRecallBenchmark({
        indexedByUsername: indexedMap,
        split: "held_out",
        evaluatedAt: nowIso,
      }),
      tuning: evaluateRecallBenchmark({
        indexedByUsername: indexedMap,
        split: "tuning",
        evaluatedAt: nowIso,
      }),
    },
    indexer,
    populationDisclosure:
      "Ranks describe only eligible indexed accounts observed by Cadence at the reported timestamp and metric version. Public archives omit private repositories, and held-out recall measures curated known-positive discovery—not all GitHub accounts.",
  };
}

/**
 * Look up a single account's index status without fabricating rank 0 (#11).
 */
export async function lookupIndexedProfileStatus(
  rawUsername: string,
  sqlOverride?: Sql,
): Promise<
  | {
      status: "indexed";
      username: string;
      rank12m: number;
      populationTotal: number;
      score12m: number;
      total12m: number;
      observedAt: string | null;
      dataSource: string | null;
      completeness: string | null;
      eligibilityState: string;
      languages: string[];
      metricVersion: string;
    }
  | { status: "suppressed"; username: string; message: string }
  | { status: "excluded"; username: string; eligibilityState: string; reasons: string[] }
  | { status: "unindexed"; username: string; message: string }
  | { status: "invalid"; message: string }
> {
  const username = normalizeUsername(rawUsername);
  if (!username) {
    return { status: "invalid", message: "Invalid GitHub username." };
  }
  const lower = username.toLowerCase();
  const sql = sqlOverride ?? (await getSql());
  await ensureIndexerSchema(sql);

  const rows = await sql<{
    username: string;
    login_display: string | null;
    score_12m: number;
    total_12m: number;
    observed_at: string | Date | null;
    data_source: string | null;
    completeness: string | null;
    eligibility_state: string;
    eligibility_reasons: string[] | string | null;
    suppressed: boolean;
    primary_languages: string[] | null;
    has_cal: boolean;
  }>`
    select
      username, login_display, score_12m, total_12m,
      coalesce(observed_at, indexed_at) as observed_at,
      data_source, completeness, eligibility_state, eligibility_reasons,
      suppressed, primary_languages, (calendar_json is not null) as has_cal
    from board_profiles
    where username = ${lower}
    limit 1
  `;
  const row = rows[0];
  if (!row || !row.has_cal) {
    const claimSuppressed = await sql<{ ok: boolean }>`
      select true as ok from profile_claims
      where lower(username) = ${lower} and suppressed = true limit 1
    `.catch(() => []);
    if (claimSuppressed.length > 0) {
      return {
        status: "suppressed",
        username: lower,
        message: "This profile has opted out of public leaderboard indexing.",
      };
    }
    return {
      status: "unindexed",
      username: lower,
      message: `@${lower} is not yet in the Cadence index. Submit it to enqueue a bounded lookup.`,
    };
  }
  if (row.suppressed) {
    return {
      status: "suppressed",
      username: row.login_display || row.username,
      message: "This profile has opted out of public leaderboard indexing.",
    };
  }
  if (
    row.eligibility_state === "known_automation" ||
    row.eligibility_state === "excluded_reviewed"
  ) {
    const reasons = Array.isArray(row.eligibility_reasons)
      ? row.eligibility_reasons
      : typeof row.eligibility_reasons === "string"
        ? (JSON.parse(row.eligibility_reasons) as string[])
        : [];
    return {
      status: "excluded",
      username: row.login_display || row.username,
      eligibilityState: row.eligibility_state,
      reasons,
    };
  }

  const rankRows = await sql<{ rank_12m: number; pop_total: number }>`
    select
      (1 + count(*) filter (
        where score_12m > ${row.score_12m}
           or (score_12m = ${row.score_12m} and username < ${lower})
      ))::int as rank_12m,
      count(*)::int as pop_total
    from board_profiles
    where not suppressed
      and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
      and calendar_json is not null
  `;

  return {
    status: "indexed",
    username: row.login_display || row.username,
    rank12m: Number(rankRows[0]?.rank_12m ?? 1),
    populationTotal: Number(rankRows[0]?.pop_total ?? 1),
    score12m: Number(row.score_12m),
    total12m: Number(row.total_12m),
    observedAt:
      row.observed_at instanceof Date
        ? row.observed_at.toISOString()
        : row.observed_at
          ? String(row.observed_at)
          : null,
    dataSource: row.data_source,
    completeness: row.completeness,
    eligibilityState: row.eligibility_state,
    languages: Array.isArray(row.primary_languages) ? row.primary_languages : [],
    metricVersion: METRIC_VERSION,
  };
}

/** Suggest nearby peers in the same ecosystem & similar Cadence score band (#20). */
export async function suggestNearbyPeers(
  username: string,
  limit = 6,
  sqlOverride?: Sql,
): Promise<
  Array<{
    username: string;
    name: string | null;
    avatarUrl: string;
    score12m: number;
    total12m: number;
    streak: number;
    languages: string[];
    reason: string;
  }>
> {
  const lower = username.trim().toLowerCase();
  const sql = sqlOverride ?? (await getSql());
  await ensureIndexerSchema(sql);
  const selfRows = await sql<{ score_12m: number; primary_languages: string[] | null }>`
    select score_12m, primary_languages from board_profiles
    where username = ${lower} and calendar_json is not null limit 1
  `.catch(() => []);
  const selfScore = Number(selfRows[0]?.score_12m ?? 60);
  const selfLangs = selfRows[0]?.primary_languages ?? [];
  const primaryLang = selfLangs[0] ?? null;

  const peers = await sql<{
    username: string;
    login_display: string | null;
    display_name: string | null;
    avatar_url: string | null;
    score_12m: number;
    total_12m: number;
    current_streak: number;
    primary_languages: string[] | null;
  }>`
    select
      username, login_display, display_name, avatar_url,
      score_12m, total_12m, current_streak, primary_languages
    from board_profiles
    where username <> ${lower}
      and not suppressed
      and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
      and calendar_json is not null
    order by
      case when ${primaryLang}::text is not null and ${primaryLang}::text = any(primary_languages) then 0 else 1 end asc,
      abs(score_12m - ${selfScore}) asc,
      score_12m desc,
      username asc
    limit ${Math.min(12, Math.max(1, limit))}
  `.catch(() => []);

  return peers.map((p) => {
    const login = p.login_display || p.username;
    const langs = Array.isArray(p.primary_languages) ? p.primary_languages : [];
    const sharedLang = primaryLang && langs.includes(primaryLang) ? primaryLang : null;
    const scoreDiff = Math.abs(Number(p.score_12m) - selfScore);
    const reason = sharedLang
      ? `Same ${sharedLang} cohort · within ${scoreDiff} Cadence pts`
      : `Within ${scoreDiff} Cadence pts in indexed population`;
    return {
      username: login,
      name: p.display_name,
      avatarUrl: p.avatar_url || `https://github.com/${login}.png?size=96`,
      score12m: Number(p.score_12m),
      total12m: Number(p.total_12m),
      streak: Number(p.current_streak),
      languages: langs,
      reason,
    };
  });
}
