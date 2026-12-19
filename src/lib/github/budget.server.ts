/**
 * Centralized rate-limit accounting, retry-after backoff, adaptive batch
 * sizing, foreground budget reservation, and daily provider spend caps (#7).
 * Never logs tokens, headers, or secrets.
 */
import type { Sql } from "@/lib/db";

export type ProviderId =
  | "github-graphql"
  | "github-rest"
  | "clickhouse"
  | "treg";

export type RateLimitSnapshot = {
  provider: ProviderId;
  remaining: number | null;
  limitTotal: number | null;
  resetAt: string | null;
  retryAfterAt: string | null;
  timeoutStreak: number;
};

export type DailyBudgetSummary = {
  usageDate: string;
  providers: Record<
    string,
    {
      requests: number;
      costPoints: number;
      costMicro: number;
      errors: number;
      avgLatencyMs: number;
    }
  >;
  caps: {
    dailyTregBudgetMicro: number;
    dailyGqlPointsBudget: number;
    foregroundReservePoints: number;
  };
  tregRemainingMicro: number;
  gqlPointsRemainingToday: number;
};

export type CapacityEstimate = {
  assumedBatchSize: number;
  observedAvgCostPerBatch: number;
  observedAvgLatencyMs: number;
  estimatedProfilesPerRun: number;
  estimatedProfilesPerDay: number;
  estimatedTop1kFreshnessHours: number | null;
  basis: "observed" | "conservative-default";
};

function envNumber(key: string, fallback: number): number {
  const raw = typeof process !== "undefined" ? process.env[key] : undefined;
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getBudgetCaps() {
  const dailyTregUsd = envNumber("CADENCE_DAILY_TREG_BUDGET_USD", 0.5);
  return {
    dailyTregBudgetMicro: Math.round(dailyTregUsd * 1_000_000),
    dailyGqlPointsBudget: Math.round(envNumber("CADENCE_DAILY_GQL_POINTS_BUDGET", 12_000)),
    foregroundReservePoints: Math.round(envNumber("CADENCE_FOREGROUND_RESERVE_POINTS", 500)),
    minRefreshShare: Math.min(0.8, Math.max(0.2, envNumber("CADENCE_MIN_REFRESH_SHARE", 0.4))),
  };
}

/** Adaptive batch sizing: shrinks batch size when timeout streak rises (#7). */
export function recommendedBatchSize(timeoutStreak: number, baseSize = 8): number {
  if (timeoutStreak >= 3) return 1;
  if (timeoutStreak === 2) return Math.max(1, Math.floor(baseSize / 4));
  if (timeoutStreak === 1) return Math.max(2, Math.floor(baseSize / 2));
  return baseSize;
}

/** Adaptive solo concurrency: backs down under timeout pressure. */
export function recommendedSoloConcurrency(timeoutStreak: number): number {
  if (timeoutStreak >= 2) return 1;
  if (timeoutStreak === 1) return 2;
  return 4;
}

/** Jittered exponential backoff in milliseconds. */
export function computeRetryBackoffMs(
  attempt: number,
  baseMs = 15 * 60_000,
  jitterFraction = 0.2,
  randomFn: () => number = Math.random,
): number {
  const exp = baseMs * Math.pow(2, Math.min(Math.max(0, attempt), 5));
  const jitter = (randomFn() * 2 - 1) * jitterFraction * exp;
  return Math.max(60_000, Math.round(exp + jitter));
}

export async function recordProviderUsage(
  sql: Sql,
  input: {
    usageDate: string;
    provider: ProviderId;
    requests?: number;
    costPoints?: number;
    costMicro?: number;
    errors?: number;
    latencyMs?: number;
  },
): Promise<void> {
  try {
    await sql`
      insert into provider_usage_daily (
        usage_date, provider, requests, cost_points, cost_micro, errors, total_latency_ms, updated_at
      ) values (
        ${input.usageDate},
        ${input.provider},
        ${input.requests ?? 1},
        ${input.costPoints ?? 0},
        ${input.costMicro ?? 0},
        ${input.errors ?? 0},
        ${Math.max(0, Math.round(input.latencyMs ?? 0))},
        now()
      )
      on conflict (usage_date, provider) do update set
        requests = provider_usage_daily.requests + excluded.requests,
        cost_points = provider_usage_daily.cost_points + excluded.cost_points,
        cost_micro = provider_usage_daily.cost_micro + excluded.cost_micro,
        errors = provider_usage_daily.errors + excluded.errors,
        total_latency_ms = provider_usage_daily.total_latency_ms + excluded.total_latency_ms,
        updated_at = now()
    `;
  } catch {
    // Telemetry ledger writes must never crash hydration.
  }
}

export async function updateRateLimitState(
  sql: Sql,
  input: {
    provider: ProviderId;
    remaining?: number | null;
    limitTotal?: number | null;
    resetAt?: string | null;
    retryAfterAt?: string | null;
    timedOut?: boolean;
    succeeded?: boolean;
  },
): Promise<void> {
  try {
    const deltaTimeout = input.timedOut ? 1 : 0;
    const resetStreak = Boolean(input.succeeded && !input.timedOut);
    await sql`
      insert into rate_limit_state (
        provider, remaining, limit_total, reset_at, retry_after_at, timeout_streak, updated_at
      ) values (
        ${input.provider},
        ${input.remaining ?? null},
        ${input.limitTotal ?? null},
        ${input.resetAt ?? null}::timestamptz,
        ${input.retryAfterAt ?? null}::timestamptz,
        ${deltaTimeout},
        now()
      )
      on conflict (provider) do update set
        remaining = coalesce(excluded.remaining, rate_limit_state.remaining),
        limit_total = coalesce(excluded.limit_total, rate_limit_state.limit_total),
        reset_at = coalesce(excluded.reset_at, rate_limit_state.reset_at),
        retry_after_at = case
          when excluded.retry_after_at is not null then excluded.retry_after_at
          when ${resetStreak} then null
          else rate_limit_state.retry_after_at
        end,
        timeout_streak = case
          when ${resetStreak} then 0
          else rate_limit_state.timeout_streak + ${deltaTimeout}
        end,
        updated_at = now()
    `;
  } catch {
    // Non-fatal
  }
}

export async function getRateLimitState(
  sql: Sql,
  provider: ProviderId,
): Promise<RateLimitSnapshot> {
  try {
    const rows = await sql<{
      provider: string;
      remaining: number | null;
      limit_total: number | null;
      reset_at: string | Date | null;
      retry_after_at: string | Date | null;
      timeout_streak: number;
    }>`
      select provider, remaining, limit_total, reset_at, retry_after_at, timeout_streak
      from rate_limit_state
      where provider = ${provider}
      limit 1
    `;
    const row = rows[0];
    if (!row) {
      return {
        provider,
        remaining: null,
        limitTotal: null,
        resetAt: null,
        retryAfterAt: null,
        timeoutStreak: 0,
      };
    }
    const iso = (v: string | Date | null) =>
      v instanceof Date ? v.toISOString() : v ? String(v) : null;
    return {
      provider,
      remaining: row.remaining,
      limitTotal: row.limit_total,
      resetAt: iso(row.reset_at),
      retryAfterAt: iso(row.retry_after_at),
      timeoutStreak: row.timeout_streak ?? 0,
    };
  } catch {
    return {
      provider,
      remaining: null,
      limitTotal: null,
      resetAt: null,
      retryAfterAt: null,
      timeoutStreak: 0,
    };
  }
}

export async function getDailyBudgetSummary(
  sql: Sql,
  usageDate: string,
): Promise<DailyBudgetSummary> {
  const caps = getBudgetCaps();
  const providers: DailyBudgetSummary["providers"] = {};
  let tregSpent = 0;
  let gqlSpent = 0;
  try {
    const rows = await sql<{
      provider: string;
      requests: number;
      cost_points: number;
      cost_micro: number;
      errors: number;
      total_latency_ms: number;
    }>`
      select provider, requests, cost_points, cost_micro, errors, total_latency_ms
      from provider_usage_daily
      where usage_date = ${usageDate}
    `;
    for (const r of rows) {
      const reqs = Math.max(0, Number(r.requests ?? 0));
      const pts = Math.max(0, Number(r.cost_points ?? 0));
      const micro = Math.max(0, Number(r.cost_micro ?? 0));
      const errs = Math.max(0, Number(r.errors ?? 0));
      const lat = Math.max(0, Number(r.total_latency_ms ?? 0));
      providers[r.provider] = {
        requests: reqs,
        costPoints: pts,
        costMicro: micro,
        errors: errs,
        avgLatencyMs: reqs > 0 ? Math.round(lat / reqs) : 0,
      };
      if (r.provider === "treg") tregSpent += micro;
      if (r.provider === "github-graphql") gqlSpent += pts;
    }
  } catch {
    // Table may not exist on legacy databases
  }
  return {
    usageDate,
    providers,
    caps: {
      dailyTregBudgetMicro: caps.dailyTregBudgetMicro,
      dailyGqlPointsBudget: caps.dailyGqlPointsBudget,
      foregroundReservePoints: caps.foregroundReservePoints,
    },
    tregRemainingMicro: Math.max(0, caps.dailyTregBudgetMicro - tregSpent),
    gqlPointsRemainingToday: Math.max(0, caps.dailyGqlPointsBudget - gqlSpent),
  };
}

/**
 * Check whether background indexing may call a provider right now without
 * breaching Retry-After pauses, foreground capacity reserve, or daily caps.
 */
export async function canCallProviderForBackground(
  sql: Sql,
  provider: ProviderId,
  usageDate: string,
  nowMs = Date.now(),
): Promise<{ allowed: boolean; reason?: string; retryAfterAt?: string }> {
  const [state, summary] = await Promise.all([
    getRateLimitState(sql, provider),
    getDailyBudgetSummary(sql, usageDate),
  ]);

  if (state.retryAfterAt && Date.parse(state.retryAfterAt) > nowMs) {
    return {
      allowed: false,
      reason: `paused-until-retry-after`,
      retryAfterAt: state.retryAfterAt,
    };
  }

  if (provider === "github-graphql") {
    const resetPassed =
      state.resetAt !== null && Date.parse(state.resetAt) <= nowMs;
    if (
      !resetPassed &&
      state.remaining !== null &&
      state.remaining <= summary.caps.foregroundReservePoints
    ) {
      return {
        allowed: false,
        reason: `foreground-reserve-reached (${state.remaining} <= ${summary.caps.foregroundReservePoints})`,
        retryAfterAt: state.resetAt ?? undefined,
      };
    }
    if (summary.gqlPointsRemainingToday <= 0) {
      return {
        allowed: false,
        reason: "daily-graphql-budget-exhausted",
      };
    }
  }

  if (provider === "treg" && summary.tregRemainingMicro <= 0) {
    return {
      allowed: false,
      reason: "daily-treg-spend-cap-reached",
    };
  }

  return { allowed: true };
}

/** Estimate daily hydration capacity from observed latency and batch cost (#7). */
export function estimateDailyCapacity(input: {
  observedRequests: number;
  observedCostPoints: number;
  observedAvgLatencyMs: number;
  runsPerDay?: number;
  budgetMsPerRun?: number;
  batchSize?: number;
}): CapacityEstimate {
  const runsPerDay = input.runsPerDay ?? 48; // every 30 min drain schedule
  const budgetMsPerRun = input.budgetMsPerRun ?? 180_000;
  const batchSize = input.batchSize ?? 8;
  const hasObserved = input.observedRequests >= 5 && input.observedAvgLatencyMs > 0;
  const avgLatencyMs = hasObserved ? Math.max(400, input.observedAvgLatencyMs) : 2_800;
  const avgCostPerBatch = hasObserved
    ? Math.max(1, Number((input.observedCostPoints / input.observedRequests).toFixed(2)))
    : 2;
  // Reserve 35% of each run for solo heavy-account fallbacks & DB writes
  const effectiveBatchesPerRun = Math.max(
    1,
    Math.floor((budgetMsPerRun * 0.65) / avgLatencyMs),
  );
  const profilesPerRun = Math.min(500, effectiveBatchesPerRun * batchSize);
  const profilesPerDay = profilesPerRun * runsPerDay;
  const top1kHours =
    profilesPerDay > 0
      ? Number(((1_000 / profilesPerDay) * 24).toFixed(2))
      : null;

  return {
    assumedBatchSize: batchSize,
    observedAvgCostPerBatch: avgCostPerBatch,
    observedAvgLatencyMs: Math.round(avgLatencyMs),
    estimatedProfilesPerRun: profilesPerRun,
    estimatedProfilesPerDay: profilesPerDay,
    estimatedTop1kFreshnessHours: top1kHours,
    basis: hasObserved ? "observed" : "conservative-default",
  };
}
