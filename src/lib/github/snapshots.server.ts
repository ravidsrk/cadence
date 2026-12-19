/**
 * Idempotent daily profile & leaderboard snapshot storage and replay (#13).
 */
import type { Sql } from "@/lib/db";
import type { BoardSort, BoardWindow } from "./board";
import { METRIC_VERSION } from "./provenance";
import {
  computeRankMovement,
  type DailyProfileSnapshotPoint,
  type RankMovement,
  type SnapshotRankPoint,
} from "./snapshots";

const SNAPSHOT_WINDOWS: readonly BoardWindow[] = ["12m", "30d", "7d"];
const SNAPSHOT_COHORTS = ["all", "typescript", "python", "rust", "go"] as const;

const SCORE_COL_FOR_WINDOW: Record<BoardWindow, string> = {
  "12m": "score_12m",
  "90d": "score_90d",
  "30d": "score_30d",
  "7d": "score_7d",
};

const TOTAL_COL_FOR_WINDOW: Record<BoardWindow, string> = {
  "12m": "total_12m",
  "90d": "total_90d",
  "30d": "total_30d",
  "7d": "total_7d",
};

/**
 * Capture idempotent daily profile snapshots and authoritative leaderboard
 * rank snapshots for `snapshotDate` under `metricVersion`. Safe to re-run
 * multiple times per day — overwrites that day's snapshot atomically without
 * duplicating rows.
 */
export async function captureDailySnapshots(
  sql: Sql,
  snapshotDate: string,
  metricVersion = METRIC_VERSION,
): Promise<{ ok: boolean; profilesSnapshotted: number; boardsSnapshotted: number }> {
  // 1. Profile daily metric snapshots
  const profileRows = await sql<{ username: string }>`
    insert into profile_daily_snapshots (
      snapshot_date, username, metric_version, eligibility_state, visibility_scope,
      total_12m, total_90d, total_30d, total_7d,
      active_days_12m, current_streak, longest_streak, best_day_count,
      score_12m, score_90d, score_30d, score_7d, observed_at
    )
    select
      ${snapshotDate},
      username,
      ${metricVersion},
      eligibility_state,
      visibility_scope,
      total_12m, total_90d, total_30d, total_7d,
      active_days_12m, current_streak, longest_streak, best_day_count,
      score_12m, score_90d, score_30d, score_7d,
      coalesce(observed_at, indexed_at, now())
    from board_profiles
    where not suppressed
      and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
      and calendar_json is not null
    on conflict (snapshot_date, username, metric_version) do update set
      eligibility_state = excluded.eligibility_state,
      visibility_scope = excluded.visibility_scope,
      total_12m = excluded.total_12m,
      total_90d = excluded.total_90d,
      total_30d = excluded.total_30d,
      total_7d = excluded.total_7d,
      active_days_12m = excluded.active_days_12m,
      current_streak = excluded.current_streak,
      longest_streak = excluded.longest_streak,
      best_day_count = excluded.best_day_count,
      score_12m = excluded.score_12m,
      score_90d = excluded.score_90d,
      score_30d = excluded.score_30d,
      score_7d = excluded.score_7d,
      observed_at = excluded.observed_at
    returning username
  `;

  // 2. Authoritative leaderboard snapshots for core windows & cohorts
  let boardsSnapshotted = 0;
  for (const windowKey of SNAPSHOT_WINDOWS) {
    const scoreCol = SCORE_COL_FOR_WINDOW[windowKey];
    const totalCol = TOTAL_COL_FOR_WINDOW[windowKey];
    for (const cohortKey of SNAPSHOT_COHORTS) {
      const cohortWhere =
        cohortKey === "all"
          ? ""
          : `and $1 = any(primary_languages)`;

      const ranked = await sql.query<{
        username: string;
        score_val: number;
        metric_val: number;
      }>(
        `select username, ${scoreCol} as score_val, ${totalCol} as metric_val
         from board_profiles
         where not suppressed
           and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
           and calendar_json is not null
           ${cohortWhere}
         order by ${scoreCol} desc, score_12m desc, username asc`,
        cohortKey === "all" ? [] : [cohortKey],
      );

      // Keep snapshot header + rank rows consistent in one transaction
      await sql.transaction(async (tx) => {
        await tx`
          insert into leaderboard_snapshots (
            snapshot_date, window_key, sort_key, cohort_key, metric_version, population_count, generated_at
          ) values (
            ${snapshotDate}, ${windowKey}, 'score', ${cohortKey}, ${metricVersion}, ${ranked.length}, now()
          )
          on conflict (snapshot_date, window_key, sort_key, cohort_key, metric_version) do update set
            population_count = excluded.population_count,
            generated_at = now()
        `;

        await tx`
          delete from leaderboard_snapshot_ranks
          where snapshot_date = ${snapshotDate}
            and window_key = ${windowKey}
            and sort_key = 'score'
            and cohort_key = ${cohortKey}
            and metric_version = ${metricVersion}
        `;

        if (ranked.length > 0) {
          // Batch insert via unnest so even large indexes snapshot quickly
          const usernames = ranked.map((r) => r.username);
          const ranks = ranked.map((_, i) => i + 1);
          const scores = ranked.map((r) => Number(r.score_val ?? 0));
          const metrics = ranked.map((r) => Number(r.metric_val ?? 0));
          await tx`
            insert into leaderboard_snapshot_ranks (
              snapshot_date, window_key, sort_key, cohort_key, metric_version,
              username, rank, score_value, metric_value
            )
            select
              ${snapshotDate}, ${windowKey}, 'score', ${cohortKey}, ${metricVersion},
              u, r, s, m
            from unnest(${usernames}::text[], ${ranks}::int[], ${scores}::int[], ${metrics}::int[])
              as t(u, r, s, m)
          `;
        }
      });
      boardsSnapshotted += 1;
    }
  }

  return {
    ok: true,
    profilesSnapshotted: profileRows.length,
    boardsSnapshotted,
  };
}

/**
 * Load compatible rank deltas for a list of usernames by comparing the live
 * (or current snapshot) ranking against the most recent earlier snapshot date
 * for the SAME `(windowKey, sortKey, cohortKey)`.
 */
export async function loadRankDeltasForBoard(
  sql: Sql,
  input: {
    windowKey: BoardWindow;
    sortKey: BoardSort;
    cohortKey: string;
    asOfDate: string;
    currentPopulation: number;
    entries: Array<{ username: string; rank: number }>;
    metricVersion?: string;
  },
): Promise<Map<string, RankMovement>> {
  const out = new Map<string, RankMovement>();
  const metricVersion = input.metricVersion ?? METRIC_VERSION;
  if (input.entries.length === 0) return out;

  try {
    // Find most recent snapshot STRICTLY BEFORE asOfDate
    const priorHeaders = await sql<{
      snapshot_date: string;
      metric_version: string;
      population_count: number;
    }>`
      select snapshot_date, metric_version, population_count
      from leaderboard_snapshots
      where window_key = ${input.windowKey}
        and sort_key = ${input.sortKey}
        and cohort_key = ${input.cohortKey}
        and snapshot_date < ${input.asOfDate}
      order by snapshot_date desc
      limit 1
    `;
    const priorHeader = priorHeaders[0];
    if (!priorHeader) {
      for (const e of input.entries) {
        out.set(
          e.username.toLowerCase(),
          computeRankMovement({
            currentRank: e.rank,
            currentDate: input.asOfDate,
            currentMetricVersion: metricVersion,
            currentPopulation: input.currentPopulation,
            prior: null,
          }),
        );
      }
      return out;
    }

    const usernames = input.entries.map((e) => e.username.toLowerCase());
    const priorRows = await sql<{ username: string; rank: number }>`
      select username, rank from leaderboard_snapshot_ranks
      where snapshot_date = ${priorHeader.snapshot_date}
        and window_key = ${input.windowKey}
        and sort_key = ${input.sortKey}
        and cohort_key = ${input.cohortKey}
        and metric_version = ${priorHeader.metric_version}
        and username = any(${usernames}::text[])
    `;
    const priorMap = new Map<string, number>();
    for (const r of priorRows) priorMap.set(r.username.toLowerCase(), Number(r.rank));

    for (const e of input.entries) {
      const lower = e.username.toLowerCase();
      out.set(
        lower,
        computeRankMovement({
          currentRank: e.rank,
          currentDate: input.asOfDate,
          currentMetricVersion: metricVersion,
          currentPopulation: input.currentPopulation,
          prior: {
            rank: priorMap.get(lower) ?? null,
            snapshotDate: priorHeader.snapshot_date,
            metricVersion: priorHeader.metric_version,
            populationCount: Number(priorHeader.population_count ?? 0),
          },
        }),
      );
    }
  } catch {
    // Non-fatal if snapshot tables aren't populated yet
  }
  return out;
}

/** Replay an authoritative historical leaderboard snapshot for a specific date (#13). */
export async function replayLeaderboardSnapshot(
  sql: Sql,
  input: {
    snapshotDate: string;
    windowKey: BoardWindow;
    sortKey?: BoardSort;
    cohortKey?: string;
    metricVersion?: string;
    limit?: number;
    offset?: number;
  },
): Promise<{
  found: boolean;
  snapshotDate: string;
  metricVersion: string;
  populationCount: number;
  generatedAt: string | null;
  rows: Array<{ username: string; rank: number; scoreValue: number; metricValue: number }>;
}> {
  const sortKey = input.sortKey ?? "score";
  const cohortKey = input.cohortKey ?? "all";
  const metricVersion = input.metricVersion ?? METRIC_VERSION;
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const offset = Math.max(0, input.offset ?? 0);

  const headers = await sql<{
    population_count: number;
    generated_at: string | Date;
  }>`
    select population_count, generated_at
    from leaderboard_snapshots
    where snapshot_date = ${input.snapshotDate}
      and window_key = ${input.windowKey}
      and sort_key = ${sortKey}
      and cohort_key = ${cohortKey}
      and metric_version = ${metricVersion}
    limit 1
  `;
  const header = headers[0];
  if (!header) {
    return {
      found: false,
      snapshotDate: input.snapshotDate,
      metricVersion,
      populationCount: 0,
      generatedAt: null,
      rows: [],
    };
  }
  const rows = await sql<{
    username: string;
    rank: number;
    score_value: number;
    metric_value: number;
  }>`
    select username, rank, score_value, metric_value
    from leaderboard_snapshot_ranks
    where snapshot_date = ${input.snapshotDate}
      and window_key = ${input.windowKey}
      and sort_key = ${sortKey}
      and cohort_key = ${cohortKey}
      and metric_version = ${metricVersion}
    order by rank asc, username asc
    limit ${limit} offset ${offset}
  `;
  return {
    found: true,
    snapshotDate: input.snapshotDate,
    metricVersion,
    populationCount: Number(header.population_count),
    generatedAt:
      header.generated_at instanceof Date
        ? header.generated_at.toISOString()
        : String(header.generated_at),
    rows: rows.map((r) => ({
      username: r.username,
      rank: Number(r.rank),
      scoreValue: Number(r.score_value),
      metricValue: Number(r.metric_value),
    })),
  };
}

/** Load chronological profile metric & rank history from stored snapshots (#13). */
export async function loadProfileHistory(
  sql: Sql,
  username: string,
  limitDays = 90,
): Promise<{
  daily: DailyProfileSnapshotPoint[];
  ranks: SnapshotRankPoint[];
}> {
  const lower = username.trim().toLowerCase();
  const [dailyRows, rankRows] = await Promise.all([
    sql<{
      snapshot_date: string;
      metric_version: string;
      eligibility_state: string;
      visibility_scope: string;
      total_12m: number;
      total_90d: number;
      total_30d: number;
      total_7d: number;
      active_days_12m: number;
      current_streak: number;
      longest_streak: number;
      best_day_count: number;
      score_12m: number;
      score_90d: number;
      score_30d: number;
      score_7d: number;
      observed_at: string | Date;
    }>`
      select
        snapshot_date, metric_version, eligibility_state, visibility_scope,
        total_12m, total_90d, total_30d, total_7d,
        active_days_12m, current_streak, longest_streak, best_day_count,
        score_12m, score_90d, score_30d, score_7d, observed_at
      from profile_daily_snapshots
      where username = ${lower}
      order by snapshot_date desc
      limit ${limitDays}
    `.catch(() => []),
    sql<{
      snapshot_date: string;
      window_key: string;
      sort_key: string;
      cohort_key: string;
      metric_version: string;
      rank: number;
      score_value: number;
      metric_value: number;
      population_count: number;
    }>`
      select
        r.snapshot_date, r.window_key, r.sort_key, r.cohort_key, r.metric_version,
        r.rank, r.score_value, r.metric_value, s.population_count
      from leaderboard_snapshot_ranks r
      join leaderboard_snapshots s
        on s.snapshot_date = r.snapshot_date
        and s.window_key = r.window_key
        and s.sort_key = r.sort_key
        and s.cohort_key = r.cohort_key
        and s.metric_version = r.metric_version
      where r.username = ${lower}
        and r.window_key = '12m'
        and r.sort_key = 'score'
        and r.cohort_key = 'all'
      order by r.snapshot_date desc
      limit ${limitDays}
    `.catch(() => []),
  ]);

  return {
    daily: dailyRows.reverse().map((r) => ({
      snapshotDate: r.snapshot_date,
      metricVersion: r.metric_version,
      eligibilityState: r.eligibility_state,
      visibilityScope: r.visibility_scope,
      total12m: Number(r.total_12m),
      total90d: Number(r.total_90d),
      total30d: Number(r.total_30d),
      total7d: Number(r.total_7d),
      activeDays12m: Number(r.active_days_12m),
      currentStreak: Number(r.current_streak),
      longestStreak: Number(r.longest_streak),
      bestDayCount: Number(r.best_day_count),
      score12m: Number(r.score_12m),
      score90d: Number(r.score_90d),
      score30d: Number(r.score_30d),
      score7d: Number(r.score_7d),
      observedAt:
        r.observed_at instanceof Date
          ? r.observed_at.toISOString()
          : String(r.observed_at),
    })),
    ranks: rankRows.reverse().map((r) => ({
      snapshotDate: r.snapshot_date,
      windowKey: r.window_key,
      sortKey: r.sort_key,
      cohortKey: r.cohort_key,
      metricVersion: r.metric_version,
      rank: Number(r.rank),
      scoreValue: Number(r.score_value),
      metricValue: Number(r.metric_value),
      populationCount: Number(r.population_count),
    })),
  };
}
