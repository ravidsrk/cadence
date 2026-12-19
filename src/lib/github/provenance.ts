import type { CalendarPayload, DayCommitsPayload } from "./types.ts";

export const METRIC_VERSION = "v1";
export const SCORE_FORMULA_ID = "cadence-score-v1";
export const ELIGIBILITY_MODEL_VERSION = "eligibility-v2";

export type DataSource =
  | "graphql"
  | "graphql-90d"
  | "html-calendar"
  | "jogruber-mirror"
  | "snapshot";

export type VisibilityScope =
  | "public-only"
  | "public-plus-anonymous-restricted"
  | "unknown";

export type DataCompleteness =
  | "complete"
  | "partial"
  | "calendar-only"
  | "capped";

export type ProvenanceMetadata = {
  dataSource: DataSource;
  visibilityScope: VisibilityScope;
  completeness: DataCompleteness;
  observedAt: string;
  metricVersion: string;
  stale?: boolean;
  notes?: string[];
};

export type TypedContributionCounts = {
  commits: number | null;
  pullRequestsOpened: number | null;
  reviews: number | null;
  issues: number | null;
  restricted: number | null;
};

/**
 * Relative fidelity of an observation source. Used to ensure degraded fallback
 * fetches (HTML calendar / partial GraphQL) never overwrite richer, complete
 * GraphQL typed totals already stored for a profile.
 */
export function sourceFidelityRank(
  source: DataSource | string | null | undefined,
  completeness: DataCompleteness | string | null | undefined,
): number {
  const base =
    source === "graphql"
      ? 40
      : source === "graphql-90d"
        ? 35
        : source === "snapshot"
          ? 25
          : source === "html-calendar"
            ? 15
            : source === "jogruber-mirror"
              ? 10
              : 0;
  const bonus =
    completeness === "complete"
      ? 5
      : completeness === "capped"
        ? 3
        : completeness === "calendar-only"
          ? 2
          : 0;
  return base + bonus;
}

/**
 * Determine whether incoming typed totals (commits/PRs/reviews/issues/restricted)
 * should replace stored values or preserve last-known-good non-null totals.
 */
export function mergeTypedCounts(
  existing: TypedContributionCounts | null | undefined,
  incoming: TypedContributionCounts,
  incomingCompleteness: DataCompleteness,
): TypedContributionCounts {
  if (incomingCompleteness === "complete") {
    return incoming;
  }
  return {
    commits: incoming.commits ?? existing?.commits ?? null,
    pullRequestsOpened:
      incoming.pullRequestsOpened ?? existing?.pullRequestsOpened ?? null,
    reviews: incoming.reviews ?? existing?.reviews ?? null,
    issues: incoming.issues ?? existing?.issues ?? null,
    restricted: incoming.restricted ?? existing?.restricted ?? null,
  };
}

function isoMinusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * Guard against historical-year or partial-window calendars overwriting the
 * rolling 12-month leaderboard snapshot (#6).
 */
export function isRollingYearCalendar(
  calendar: CalendarPayload,
  today: string,
): boolean {
  if (!calendar.days || calendar.days.length < 300) return false;
  const minEnd = isoMinusDays(today, 3);
  if (calendar.range.to < minEnd) return false;
  if (calendar.range.to > today) return false;
  const spanDays = Math.round(
    (Date.parse(`${calendar.range.to}T00:00:00Z`) -
      Date.parse(`${calendar.range.from}T00:00:00Z`)) /
      86_400_000,
  );
  return spanDays >= 330 && spanDays <= 375;
}

/**
 * Determine whether an incoming calendar observation is allowed to overwrite
 * an existing rolling-year indexed profile without degrading data quality.
 */
export function canReplaceIndexedSnapshot(input: {
  existingObservedAt?: string | Date | null;
  existingSource?: string | null;
  existingCompleteness?: string | null;
  incomingSource: DataSource;
  incomingCompleteness: DataCompleteness;
  incomingDaysCount: number;
}): { replaceCalendar: boolean; preserveTypedCounts: boolean } {
  if (input.incomingDaysCount === 0) {
    return { replaceCalendar: false, preserveTypedCounts: true };
  }
  if (input.incomingCompleteness === "partial") {
    const existingRank = sourceFidelityRank(
      input.existingSource,
      input.existingCompleteness,
    );
    if (existingRank >= 15) {
      return { replaceCalendar: false, preserveTypedCounts: true };
    }
  }
  const preserveTypedCounts =
    input.incomingCompleteness !== "complete" &&
    (input.existingSource === "graphql" || input.existingSource === "graphql-90d");
  return { replaceCalendar: true, preserveTypedCounts };
}

/**
 * Audit and sanitize public day-activity payloads before caching or returning
 * to anonymous visitors: private repo names, commit messages, and private PR
 * details must never appear in public responses (#6).
 */
export function sanitizePublicDayCommits(
  payload: DayCommitsPayload,
  opts?: { allowAnonymousPrivateCounts?: boolean },
): DayCommitsPayload {
  const allowPrivateCounts = opts?.allowAnonymousPrivateCounts ?? false;
  const commits = payload.commits.filter(
    (c) =>
      Boolean(c.htmlUrl) &&
      /^https:\/\/github\.com\/[^/]+\/[^/]+\/commit\//i.test(c.htmlUrl),
  );
  const merged = payload.merged.filter(
    (p) =>
      Boolean(p.htmlUrl) &&
      /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(p.htmlUrl),
  );
  const publicTotal = Math.max(payload.publicTotal, commits.length);
  const privateTotal = allowPrivateCounts ? Math.max(0, payload.privateTotal) : 0;
  const mergedPublicTotal = Math.max(
    payload.mergedPublicTotal ?? merged.length,
    merged.length,
  );
  const mergedPrivateTotal = allowPrivateCounts
    ? Math.max(0, payload.mergedPrivateTotal ?? 0)
    : 0;

  return {
    ...payload,
    total: allowPrivateCounts ? Math.max(payload.total, publicTotal + privateTotal) : publicTotal,
    publicTotal,
    privateTotal,
    commits,
    mergedTotal: allowPrivateCounts
      ? Math.max(payload.mergedTotal, mergedPublicTotal + mergedPrivateTotal)
      : mergedPublicTotal,
    mergedPublicTotal,
    mergedPrivateTotal,
    merged,
  };
}
