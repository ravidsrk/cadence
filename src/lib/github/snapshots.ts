/**
 * Pure daily-snapshot and rank-movement helpers (#13).
 *
 * Missing days stay missing — historical ranks are NEVER fabricated from the
 * current board state. Movement always compares compatible
 * (window, sort, cohort, metricVersion) snapshots.
 */

export type RankMovementStatus =
  | "moved_up"
  | "moved_down"
  | "unchanged"
  | "new_entry"
  | "version_changed"
  | "no_prior_snapshot";

export type RankMovement = {
  status: RankMovementStatus;
  currentRank: number;
  priorRank: number | null;
  /** Positive means climbed upward (e.g. rank 10 -> 4 = +6). */
  delta: number | null;
  currentDate: string;
  priorDate: string | null;
  metricVersion: string;
  populationDelta: number | null;
};

export type SnapshotRankPoint = {
  snapshotDate: string;
  windowKey: string;
  sortKey: string;
  cohortKey: string;
  metricVersion: string;
  rank: number;
  scoreValue: number;
  metricValue: number;
  populationCount: number;
};

export type DailyProfileSnapshotPoint = {
  snapshotDate: string;
  metricVersion: string;
  eligibilityState: string;
  visibilityScope: string;
  total12m: number;
  total90d: number;
  total30d: number;
  total7d: number;
  activeDays12m: number;
  currentStreak: number;
  longestStreak: number;
  bestDayCount: number;
  score12m: number;
  score90d: number;
  score30d: number;
  score7d: number;
  observedAt: string;
};

export function computeRankMovement(input: {
  currentRank: number;
  currentDate: string;
  currentMetricVersion: string;
  currentPopulation: number;
  prior: {
    rank: number | null;
    snapshotDate: string;
    metricVersion: string;
    populationCount: number;
  } | null;
}): RankMovement {
  if (!input.prior) {
    return {
      status: "no_prior_snapshot",
      currentRank: input.currentRank,
      priorRank: null,
      delta: null,
      currentDate: input.currentDate,
      priorDate: null,
      metricVersion: input.currentMetricVersion,
      populationDelta: null,
    };
  }

  const populationDelta = input.currentPopulation - input.prior.populationCount;

  if (input.prior.metricVersion !== input.currentMetricVersion) {
    return {
      status: "version_changed",
      currentRank: input.currentRank,
      priorRank: input.prior.rank,
      delta: null,
      currentDate: input.currentDate,
      priorDate: input.prior.snapshotDate,
      metricVersion: input.currentMetricVersion,
      populationDelta,
    };
  }

  if (input.prior.rank === null) {
    return {
      status: "new_entry",
      currentRank: input.currentRank,
      priorRank: null,
      delta: null,
      currentDate: input.currentDate,
      priorDate: input.prior.snapshotDate,
      metricVersion: input.currentMetricVersion,
      populationDelta,
    };
  }

  const delta = input.prior.rank - input.currentRank;
  const status: RankMovementStatus =
    delta > 0 ? "moved_up" : delta < 0 ? "moved_down" : "unchanged";

  return {
    status,
    currentRank: input.currentRank,
    priorRank: input.prior.rank,
    delta,
    currentDate: input.currentDate,
    priorDate: input.prior.snapshotDate,
    metricVersion: input.currentMetricVersion,
    populationDelta,
  };
}
