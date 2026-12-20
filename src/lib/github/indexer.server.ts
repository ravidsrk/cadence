/**
 * Leaderboard indexer worker (server-only).
 *
 * Implements:
 * - Explicit queue refresh lifecycle & per-cycle retry budgets (#2)
 * - Transactional FOR UPDATE SKIP LOCKED atomic leases with owner-checked settlement (#3)
 * - Run-wide AbortController / deadline propagation & no runtime DDL requirement in production (#5)
 * - Provenance preservation (HTML fallback stays null & never overwrites complete GraphQL totals) (#6)
 * - Observed rate-limit accounting, adaptive batch sizing, foreground reserve, daily spend caps (#7)
 * - Persisted discovery checkpoints, recursive partition splitting, multi-lane ClickHouse (#10)
 * - Unlimited storage scaling (no 10,000-row hard cap or per-upsert count) (#12)
 * - Calibrated eligibility states honoring operator overrides & persistent suppression (#15, #17)
 */
import crypto from "node:crypto";
import { assertDurableProductionStorage, getDbDiagnostics, getSql, invalidateBoardCache, type Sql } from "@/lib/db";
import { BOARD_SEEDS } from "./board";
import {
  canCallProviderForBackground,
  computeRetryBackoffMs,
  estimateDailyCapacity,
  getBudgetCaps,
  getDailyBudgetSummary,
  getRateLimitState,
  recommendedBatchSize,
  recommendedSoloConcurrency,
  recordProviderUsage,
  updateRateLimitState,
  type CapacityEstimate,
  type DailyBudgetSummary,
} from "./budget.server";
import {
  assessEligibility,
  isKnownAutomationLogin,
  type EligibilityOverride,
} from "./eligibility";
import { fetchCalendar, githubGraphql, hasGithubToken } from "./fetch.server";
import {
  buildBatchedUserQuery,
  buildEcosystemMaintainersQuery,
  buildFollowerSweepQuery,
  chunkDateRange,
  CLICKHOUSE_LANES,
  clickHouseCandidate,
  computeIndexedMetrics,
  DISCOVERY_QUERY_VERSION,
  ECOSYSTEM_REPO_LANGUAGES,
  followerPartitionToQuery,
  hydratedToCalendar,
  INITIAL_FOLLOWER_PARTITIONS,
  mergeHydratedChunks,
  parseBatchedResponse,
  parseClickHouseRows,
  parseEcosystemMaintainersPage,
  parseFollowerSweepPage,
  parseGqlUserNode,
  rollingYearRange,
  SOURCE_PRIORITY,
  splitFollowerPartition,
  type Candidate,
  type CandidateSource,
  type FollowerPartition,
  type GraphqlHydratedUser,
} from "./indexer";
import { todayIso } from "./load";
import {
  canReplaceIndexedSnapshot,
  mergeTypedCounts,
  METRIC_VERSION,
} from "./provenance";
import { USERNAME_PATTERN } from "./username";

const DEFAULT_BATCH_SIZE = 8;
export const MAX_CYCLE_ATTEMPTS = 4;
const DEFAULT_LEASE_TTL_MS = 10 * 60_000;
const DEFAULT_REFRESH_SLA_MS = 6 * 60 * 60_000;
const TERMINAL_RECHECK_MS = 30 * 24 * 60 * 60_000;
const CLICKHOUSE_URL =
  "https://sql-clickhouse.clickhouse.com/?user=play&default_format=JSONEachRow";

const schemaCheckedSockets = new WeakSet<object>();

/**
 * Verify schema presence without requiring DDL privileges on migrated databases (#5).
 * Only falls back to legacy column repair when an unmigrated database is detected
 * (preserving backwards-compatibility for legacy upgrade fixtures).
 */
export async function ensureIndexerSchema(sql: Sql): Promise<void> {
  if (schemaCheckedSockets.has(sql as unknown as object)) return;
  const cols = await sql<{ table_name: string; column_name: string }>`
    select table_name, column_name from information_schema.columns
    where table_schema = current_schema()
      and (
        (table_name = 'board_profiles' and column_name in ('calendar_json', 'eligibility_state', 'peak_7d', 'recent_counts_28d', 'suppressed'))
        or (table_name = 'candidate_queue' and column_name in ('lease_owner', 'cycle_attempts', 'lease_expires_at'))
        or (table_name = 'discovery_checkpoints' and column_name = 'lane')
      )
  `.catch(() => []);

  const has = (t: string, c: string) =>
    cols.some((r) => r.table_name === t && r.column_name === c);

  if (
    has("board_profiles", "calendar_json") &&
    has("board_profiles", "eligibility_state") &&
    has("board_profiles", "peak_7d") &&
    has("board_profiles", "recent_counts_28d") &&
    has("board_profiles", "suppressed") &&
    has("candidate_queue", "lease_owner") &&
    has("candidate_queue", "cycle_attempts") &&
    has("discovery_checkpoints", "lane")
  ) {
    schemaCheckedSockets.add(sql as unknown as object);
    return;
  }

  // Legacy / unmigrated fallback (e.g. test fixtures starting from 0002)
  await sql.query(`
    alter table board_profiles
      add column if not exists calendar_json jsonb,
      add column if not exists cached_today text,
      add column if not exists updated_at timestamptz,
      add column if not exists login_display text,
      add column if not exists display_name text,
      add column if not exists avatar_url text,
      add column if not exists followers integer,
      add column if not exists github_user_id bigint,
      add column if not exists data_source text not null default 'html-calendar',
      add column if not exists visibility_scope text not null default 'unknown',
      add column if not exists completeness text not null default 'calendar-only',
      add column if not exists observed_at timestamptz,
      add column if not exists metric_version text not null default 'v1',
      add column if not exists total_12m integer not null default 0,
      add column if not exists total_90d integer not null default 0,
      add column if not exists total_30d integer not null default 0,
      add column if not exists total_7d integer not null default 0,
      add column if not exists active_days_12m integer not null default 0,
      add column if not exists active_days_90d integer not null default 0,
      add column if not exists active_days_30d integer not null default 0,
      add column if not exists active_days_7d integer not null default 0,
      add column if not exists current_streak integer not null default 0,
      add column if not exists streak_90d integer not null default 0,
      add column if not exists streak_30d integer not null default 0,
      add column if not exists streak_7d integer not null default 0,
      add column if not exists longest_streak integer not null default 0,
      add column if not exists longest_streak_90d integer not null default 0,
      add column if not exists longest_streak_30d integer not null default 0,
      add column if not exists longest_streak_7d integer not null default 0,
      add column if not exists best_day_date text,
      add column if not exists best_day_count integer not null default 0,
      add column if not exists peak_90d integer not null default 0,
      add column if not exists peak_date_90d text,
      add column if not exists peak_30d integer not null default 0,
      add column if not exists peak_date_30d text,
      add column if not exists peak_7d integer not null default 0,
      add column if not exists peak_date_7d text,
      add column if not exists score_12m integer not null default 0,
      add column if not exists score_90d integer not null default 0,
      add column if not exists score_30d integer not null default 0,
      add column if not exists score_7d integer not null default 0,
      add column if not exists momentum_30d integer,
      add column if not exists momentum_7d integer,
      add column if not exists archetype_12m text not null default 'steady',
      add column if not exists archetype_90d text not null default 'steady',
      add column if not exists archetype_30d text not null default 'steady',
      add column if not exists archetype_7d text not null default 'steady',
      add column if not exists recent_counts_28d jsonb,
      add column if not exists recent_as_of text,
      add column if not exists commits_12m integer,
      add column if not exists prs_12m integer,
      add column if not exists reviews_12m integer,
      add column if not exists issues_12m integer,
      add column if not exists restricted_12m integer,
      add column if not exists source text,
      add column if not exists bot_score double precision not null default 0,
      add column if not exists is_bot boolean not null default false,
      add column if not exists eligibility_state text not null default 'eligible',
      add column if not exists eligibility_reasons jsonb not null default '[]'::jsonb,
      add column if not exists eligibility_model_version text not null default 'eligibility-v2',
      add column if not exists eligibility_override text,
      add column if not exists eligibility_reviewed_at timestamptz,
      add column if not exists suppressed boolean not null default false,
      add column if not exists suppressed_at timestamptz,
      add column if not exists suppression_reason text,
      add column if not exists primary_languages text[] not null default '{}'::text[],
      add column if not exists languages_observed_at timestamptz,
      add column if not exists languages_evidence_source text,
      add column if not exists indexed_at timestamptz
  `);
  await sql.query(`
    create table if not exists profile_daily_activity (
      username text not null,
      activity_date text not null,
      count integer not null default 0,
      primary key (username, activity_date)
    )
  `);
  await sql.query(`
    create table if not exists profile_languages (
      username text not null,
      language text not null,
      repo_count integer not null default 0,
      total_stars integer not null default 0,
      confidence double precision not null default 0,
      evidence_source text not null default 'public-repos',
      observed_at timestamptz not null default now(),
      primary key (username, language)
    )
  `);
  await sql.query(`
    create table if not exists candidate_queue (
      username text primary key,
      source text not null,
      priority integer not null default 0,
      status text not null default 'pending',
      attempts integer not null default 0,
      cycle_attempts integer not null default 0,
      refresh_count integer not null default 0,
      last_error text,
      terminal_reason text,
      signals jsonb,
      discovered_at timestamptz not null default now(),
      claimed_at timestamptz,
      lease_owner text,
      lease_expires_at timestamptz,
      next_attempt_at timestamptz not null default now(),
      refresh_requested_at timestamptz,
      processed_at timestamptz,
      github_user_id bigint
    )
  `);
  await sql.query(`
    alter table candidate_queue
      add column if not exists claimed_at timestamptz,
      add column if not exists lease_owner text,
      add column if not exists lease_expires_at timestamptz,
      add column if not exists cycle_attempts integer not null default 0,
      add column if not exists refresh_count integer not null default 0,
      add column if not exists terminal_reason text,
      add column if not exists refresh_requested_at timestamptz,
      add column if not exists github_user_id bigint
  `);
  await sql.query(`
    create table if not exists index_runs (
      id bigserial primary key,
      kind text not null,
      status text not null default 'running',
      stats jsonb,
      error text,
      started_at timestamptz not null default now(),
      finished_at timestamptz
    )
  `);
  await sql.query(`
    create table if not exists discovery_checkpoints (
      lane text not null,
      partition_key text not null,
      cursor text,
      watermark text,
      query_version text not null default 'v2',
      state_json jsonb not null default '{}'::jsonb,
      items_discovered integer not null default 0,
      last_error text,
      updated_at timestamptz not null default now(),
      primary key (lane, partition_key)
    )
  `);
  schemaCheckedSockets.add(sql as unknown as object);
}

function validLogin(login: string): boolean {
  return USERNAME_PATTERN.test(login) && !isKnownAutomationLogin(login);
}

export type EnqueueOptions = {
  /** Force stale `done` rows back into `pending` (used by refresh sweeps). */
  requeueStaleDone?: boolean;
  /** Minimum age since `processed_at` before a `done` row may re-enter `pending`. */
  refreshSlaMs?: number;
  /** Controllable clock for deterministic tests (#2). */
  now?: Date;
};

/**
 * Idempotent candidate enqueueing with explicit state transitions (#2):
 * - New candidates start `pending` with `cycle_attempts = 0`.
 * - Active leases (`status = 'processing'` with unexpired `lease_expires_at`) are NEVER stolen.
 * - Fresh `done` rows stay `done`.
 * - Stale `done` rows transition `done -> pending` with `cycle_attempts = 0` when
 *   `source = 'refresh'` or `requeueStaleDone = true` and age >= `refreshSlaMs`.
 * - `suppressed` stays `suppressed` forever (survives rediscovery across all lanes).
 * - `not_found` / `organization` terminal rows are not re-queued by discovery until 30d.
 * - `failed` rows re-enter `pending` only when explicitly refreshed or still within budget.
 */
export async function enqueueCandidates(
  sql: Sql,
  candidates: Candidate[],
  opts: EnqueueOptions = {},
): Promise<number> {
  await ensureIndexerSchema(sql);
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const refreshSlaMs = opts.refreshSlaMs ?? DEFAULT_REFRESH_SLA_MS;
  const staleCutoffIso = new Date(now.getTime() - refreshSlaMs).toISOString();
  const terminalRecheckCutoffIso = new Date(
    now.getTime() - TERMINAL_RECHECK_MS,
  ).toISOString();

  let enqueued = 0;
  for (const candidate of candidates) {
    const login = candidate.username.trim();
    if (!validLogin(login)) continue;
    const lower = login.toLowerCase();
    const isRefresh =
      candidate.source === "refresh" || Boolean(opts.requeueStaleDone);

    // Honor persistent suppression in profile_claims / board_profiles (#17)
    const suppressed = await sql<{ ok: boolean }>`
      select true as ok from board_profiles
      where (username = ${lower} or (${candidate.githubUserId ?? null}::bigint is not null and github_user_id = ${candidate.githubUserId ?? null}::bigint))
        and suppressed = true
      limit 1
    `.catch(() => []);
    if (suppressed.length > 0) continue;

    await sql`
      insert into candidate_queue (
        username, source, priority, status, cycle_attempts, signals,
        github_user_id, discovered_at, next_attempt_at, refresh_requested_at
      ) values (
        ${lower},
        ${candidate.source},
        ${candidate.priority},
        'pending',
        0,
        ${JSON.stringify(candidate.signals ?? {})}::jsonb,
        ${candidate.githubUserId ?? null},
        ${nowIso}::timestamptz,
        ${nowIso}::timestamptz,
        ${isRefresh ? nowIso : null}::timestamptz
      )
      on conflict (username) do update set
        priority = greatest(candidate_queue.priority, excluded.priority),
        source = case
          when candidate_queue.status = 'processing'
            and candidate_queue.lease_expires_at is not null
            and candidate_queue.lease_expires_at > ${nowIso}::timestamptz
            then candidate_queue.source
          when excluded.source = 'refresh' and candidate_queue.status = 'done'
            then 'refresh'
          when excluded.priority >= candidate_queue.priority then excluded.source
          else candidate_queue.source
        end,
        github_user_id = coalesce(excluded.github_user_id, candidate_queue.github_user_id),
        signals = coalesce(candidate_queue.signals, '{}'::jsonb) || excluded.signals,
        refresh_requested_at = case
          when ${isRefresh} then ${nowIso}::timestamptz
          else candidate_queue.refresh_requested_at
        end,
        status = case
          -- Never reopen owner-suppressed entries
          when candidate_queue.status = 'suppressed' then 'suppressed'
          -- Never steal an active, unexpired worker lease
          when candidate_queue.status = 'processing'
            and candidate_queue.lease_expires_at is not null
            and candidate_queue.lease_expires_at > ${nowIso}::timestamptz
            then 'processing'
          -- Requeue stale completed profiles on refresh cycle with fresh budget
          when candidate_queue.status = 'done'
            and ${isRefresh}
            and (
              candidate_queue.processed_at is null
              or candidate_queue.processed_at <= ${staleCutoffIso}::timestamptz
            )
            then 'pending'
          -- Fresh completed rows stay done
          when candidate_queue.status = 'done' then 'done'
          -- Terminal not_found / organization stay terminal unless 30d elapsed and explicit manual/refresh
          when candidate_queue.status in ('not_found', 'organization') then
            case
              when excluded.source = 'manual'
                and (candidate_queue.processed_at is null or candidate_queue.processed_at <= ${terminalRecheckCutoffIso}::timestamptz)
              then 'pending'
              else candidate_queue.status
            end
          -- Failed rows: refresh cycle starts a new attempt budget; discovery only retries if below cycle budget
          when candidate_queue.status = 'failed' then
            case
              when ${isRefresh} or excluded.source = 'manual' then 'pending'
              when candidate_queue.cycle_attempts < ${MAX_CYCLE_ATTEMPTS} then 'pending'
              else 'failed'
            end
          -- Legacy 'rejected' rows stay rejected unless manually requested
          when candidate_queue.status = 'rejected' then
            case when excluded.source = 'manual' then 'pending' else 'rejected' end
          else candidate_queue.status
        end,
        cycle_attempts = case
          when candidate_queue.status = 'done'
            and ${isRefresh}
            and (
              candidate_queue.processed_at is null
              or candidate_queue.processed_at <= ${staleCutoffIso}::timestamptz
            )
            then 0
          when candidate_queue.status = 'failed' and (${isRefresh} or excluded.source = 'manual')
            then 0
          else candidate_queue.cycle_attempts
        end,
        last_error = case
          when candidate_queue.status = 'done'
            and ${isRefresh}
            and (
              candidate_queue.processed_at is null
              or candidate_queue.processed_at <= ${staleCutoffIso}::timestamptz
            )
            then null
          when candidate_queue.status = 'failed' and (${isRefresh} or excluded.source = 'manual')
            then null
          else candidate_queue.last_error
        end,
        next_attempt_at = case
          when candidate_queue.status = 'processing'
            and candidate_queue.lease_expires_at is not null
            and candidate_queue.lease_expires_at > ${nowIso}::timestamptz
            then candidate_queue.next_attempt_at
          when candidate_queue.status = 'done'
            and ${isRefresh}
            and (
              candidate_queue.processed_at is null
              or candidate_queue.processed_at <= ${staleCutoffIso}::timestamptz
            )
            then ${nowIso}::timestamptz
          when candidate_queue.status = 'failed' and (${isRefresh} or excluded.source = 'manual')
            then ${nowIso}::timestamptz
          else candidate_queue.next_attempt_at
        end
    `;
    enqueued += 1;
  }
  return enqueued;
}

export async function enqueueOne(
  username: string,
  source: CandidateSource,
  signals?: Record<string, number | string>,
): Promise<void> {
  try {
    const sql = await getSql();
    await enqueueCandidates(sql, [
      { username, source, priority: SOURCE_PRIORITY[source], signals },
    ]);
  } catch {
    // Discovery is best-effort; never fail the page that triggered it.
  }
}

/* ------------------------------------------------------------------ */
/* Stage 1: persisted checkpointed discovery channels (#10)            */
/* ------------------------------------------------------------------ */

type CheckpointRow = {
  lane: string;
  partition_key: string;
  cursor: string | null;
  watermark: string | null;
  query_version: string;
  state_json: Record<string, unknown> | string | null;
  items_discovered: number;
};

function parseJsonObj(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return raw;
}

async function saveCheckpoint(
  sql: Sql,
  input: {
    lane: string;
    partitionKey: string;
    cursor?: string | null;
    watermark?: string | null;
    stateJson?: Record<string, unknown>;
    itemsDiscovered?: number;
    lastError?: string | null;
  },
): Promise<void> {
  await sql`
    insert into discovery_checkpoints (
      lane, partition_key, cursor, watermark, query_version,
      state_json, items_discovered, last_error, updated_at
    ) values (
      ${input.lane},
      ${input.partitionKey},
      ${input.cursor ?? null},
      ${input.watermark ?? null},
      ${DISCOVERY_QUERY_VERSION},
      ${JSON.stringify(input.stateJson ?? {})}::jsonb,
      ${input.itemsDiscovered ?? 0},
      ${input.lastError ?? null},
      now()
    )
    on conflict (lane, partition_key) do update set
      cursor = excluded.cursor,
      watermark = coalesce(excluded.watermark, discovery_checkpoints.watermark),
      query_version = excluded.query_version,
      state_json = excluded.state_json,
      items_discovered = discovery_checkpoints.items_discovered + excluded.items_discovered,
      last_error = excluded.last_error,
      updated_at = now()
  `.catch(() => {});
}

/**
 * Channel 1: multi-lane public ClickHouse GH Archive mirror (#10).
 * Runs 5 independent lanes (PR authors, reviewers, issue triagers,
 * single-repo specialists, general active builders) with lane isolation,
 * recorded archive watermark, and deadline awareness.
 */
export async function discoverClickHouseLanes(
  sql: Sql,
  opts?: { limitPerLane?: number; signal?: AbortSignal; usageDate?: string },
): Promise<{
  candidates: Candidate[];
  byLane: Record<string, number>;
  errors: string[];
}> {
  const usageDate = opts?.usageDate ?? todayIso();
  const candidates: Candidate[] = [];
  const byLane: Record<string, number> = {};
  const errors: string[] = [];

  for (const lane of CLICKHOUSE_LANES) {
    if (opts?.signal?.aborted) break;
    const limit = opts?.limitPerLane ?? lane.defaultLimit;
    const started = Date.now();
    try {
      const timeout = AbortSignal.timeout(25_000);
      const signal = opts?.signal
        ? AbortSignal.any([timeout, opts.signal])
        : timeout;
      const res = await fetch(CLICKHOUSE_URL, {
        method: "POST",
        body: lane.buildSql(limit),
        signal,
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        await recordProviderUsage(sql, {
          usageDate,
          provider: "clickhouse",
          requests: 1,
          errors: 1,
          latencyMs,
        });
        throw new Error(`HTTP ${res.status}`);
      }
      const rows = parseClickHouseRows(await res.text());
      const laneCandidates = rows.map((row) => clickHouseCandidate(row, lane.id));
      const watermark = rows
        .map((r) => r.signals.lastEventAt)
        .filter((v): v is string => Boolean(v))
        .sort()
        .pop() ?? null;
      candidates.push(...laneCandidates);
      byLane[lane.id] = laneCandidates.length;
      await recordProviderUsage(sql, {
        usageDate,
        provider: "clickhouse",
        requests: 1,
        latencyMs,
      });
      await saveCheckpoint(sql, {
        lane: lane.id,
        partitionKey: "default",
        watermark,
        itemsDiscovered: laneCandidates.length,
        stateJson: { limit, lastCount: laneCandidates.length },
        lastError: null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "clickhouse failed";
      byLane[lane.id] = 0;
      errors.push(`${lane.id}: ${msg}`);
      await saveCheckpoint(sql, {
        lane: lane.id,
        partitionKey: "default",
        itemsDiscovered: 0,
        lastError: msg,
      });
    }
  }
  return { candidates, byLane, errors };
}

/** Backwards-compatible wrapper. */
export async function discoverClickHouse(limit = 500): Promise<Candidate[]> {
  const sql = await getSql();
  const res = await discoverClickHouseLanes(sql, {
    limitPerLane: Math.max(50, Math.round(limit / CLICKHOUSE_LANES.length)),
  });
  return res.candidates;
}

/**
 * Channel 2: persisted follower-stratified GraphQL search (#10).
 * Resumes saved cursors across runs, extends below 1,000 followers, and
 * recursively splits partitions that exceed GitHub Search's 1,000-result cap.
 */
export async function discoverFollowerSweepCheckpointed(
  sql: Sql,
  opts?: { pagesPerRun?: number; signal?: AbortSignal; usageDate?: string },
): Promise<{ candidates: Candidate[]; partitionsVisited: number; errors: string[] }> {
  if (!hasGithubToken()) {
    return { candidates: [], partitionsVisited: 0, errors: [] };
  }
  const usageDate = opts?.usageDate ?? todayIso();
  const budgetOk = await canCallProviderForBackground(sql, "github-graphql", usageDate);
  if (!budgetOk.allowed) {
    return {
      candidates: [],
      partitionsVisited: 0,
      errors: [`followers skipped: ${budgetOk.reason}`],
    };
  }

  // Load existing checkpoints for followers lane
  const existingRows = await sql<CheckpointRow>`
    select lane, partition_key, cursor, watermark, query_version, state_json, items_discovered
    from discovery_checkpoints
    where lane = 'followers'
    order by updated_at asc
  `.catch(() => []);

  const byKey = new Map<string, CheckpointRow>();
  for (const row of existingRows) byKey.set(row.partition_key, row);

  // Seed initial partitions if empty
  const workQueue: Array<{ partition: FollowerPartition; cursor: string | null }> = [];
  if (existingRows.length === 0) {
    for (const part of INITIAL_FOLLOWER_PARTITIONS) {
      workQueue.push({ partition: part, cursor: null });
    }
  } else {
    // Resume least-recently-updated active partitions first
    for (const row of existingRows) {
      const state = parseJsonObj(row.state_json);
      if (state.split === true) continue;
      const part: FollowerPartition = {
        key: row.partition_key,
        min: typeof state.min === "number" ? state.min : 1000,
        max:
          state.max === null
            ? null
            : typeof state.max === "number"
              ? state.max
              : null,
        createdRange:
          typeof state.createdRange === "string" ? state.createdRange : undefined,
      };
      workQueue.push({ partition: part, cursor: row.cursor });
    }
    // Include any new initial partitions not yet in DB
    for (const part of INITIAL_FOLLOWER_PARTITIONS) {
      if (!byKey.has(part.key)) {
        workQueue.push({ partition: part, cursor: null });
      }
    }
  }

  const query = buildFollowerSweepQuery();
  const maxPagesTotal = Math.max(1, opts?.pagesPerRun ?? 12);
  const candidates: Candidate[] = [];
  const errors: string[] = [];
  let pagesUsed = 0;
  let partitionsVisited = 0;

  for (const item of workQueue) {
    if (pagesUsed >= maxPagesTotal || opts?.signal?.aborted) break;
    const allowed = await canCallProviderForBackground(sql, "github-graphql", usageDate);
    if (!allowed.allowed) break;

    partitionsVisited += 1;
    let cursor = item.cursor;
    let pagesInPartition = 0;

    while (pagesUsed < maxPagesTotal && pagesInPartition < 2 && !opts?.signal?.aborted) {
      const res = await githubGraphql(
        query,
        { query: followerPartitionToQuery(item.partition), cursor },
        15_000,
        opts?.signal,
      );
      pagesUsed += 1;
      pagesInPartition += 1;

      if (res.status === 403 || res.status === 429) {
        const retryAt = new Date(
          Date.now() + (res.retryAfterSec ?? 60) * 1000,
        ).toISOString();
        await updateRateLimitState(sql, {
          provider: "github-graphql",
          remaining: res.rateRemaining,
          resetAt: res.rateResetAt,
          retryAfterAt: retryAt,
        });
        errors.push(`followers rate limited (${res.status})`);
        return { candidates, partitionsVisited, errors };
      }

      const parsed = parseFollowerSweepPage(res.body);
      await recordProviderUsage(sql, {
        usageDate,
        provider: "github-graphql",
        requests: 1,
        costPoints: parsed.rateCost ?? 1,
        errors: res.status >= 400 ? 1 : 0,
        latencyMs: res.latencyMs,
      });
      if (parsed.rateRemaining !== null) {
        await updateRateLimitState(sql, {
          provider: "github-graphql",
          remaining: parsed.rateRemaining,
          resetAt: parsed.rateResetAt,
          succeeded: true,
        });
      }

      // Check if partition exceeds GitHub's 1,000-result ceiling on first page
      if (!cursor && parsed.userCount > 900) {
        const children = splitFollowerPartition(item.partition, parsed.userCount);
        if (children) {
          await saveCheckpoint(sql, {
            lane: "followers",
            partitionKey: item.partition.key,
            cursor: null,
            itemsDiscovered: parsed.candidates.length,
            stateJson: {
              ...item.partition,
              split: true,
              userCount: parsed.userCount,
              children: children.map((c) => c.key),
            },
          });
          for (const child of children) {
            await saveCheckpoint(sql, {
              lane: "followers",
              partitionKey: child.key,
              cursor: null,
              itemsDiscovered: 0,
              stateJson: { ...child, split: false },
            });
          }
          candidates.push(...parsed.candidates);
          break;
        }
      }

      candidates.push(...parsed.candidates);
      const nextCursor = parsed.hasNextPage ? parsed.endCursor : null;
      await saveCheckpoint(sql, {
        lane: "followers",
        partitionKey: item.partition.key,
        cursor: nextCursor,
        itemsDiscovered: parsed.candidates.length,
        stateJson: {
          ...item.partition,
          split: false,
          userCount: parsed.userCount,
          completedCycle: !parsed.hasNextPage,
        },
        lastError: null,
      });
      if (!parsed.hasNextPage || !nextCursor) break;
      cursor = nextCursor;
    }
  }

  return { candidates, partitionsVisited, errors };
}

/** Backwards-compatible wrapper. */
export async function discoverFollowerSweep(pagesPerBucket = 2): Promise<Candidate[]> {
  const sql = await getSql();
  const res = await discoverFollowerSweepCheckpointed(sql, {
    pagesPerRun: pagesPerBucket * 6,
  });
  return res.candidates;
}

/**
 * Channel 2b: checkpointed language-stratified starred OSS repository
 * maintainer discovery (#10, #11). Captures single-repo owners and recent
 * human committers of org-owned repositories across TypeScript, Python, Rust,
 * Go, C, and JavaScript regardless of follower count.
 */
export async function discoverEcosystemMaintainersCheckpointed(
  sql: Sql,
  opts?: {
    pagesPerLanguage?: number;
    languages?: readonly string[];
    signal?: AbortSignal;
    usageDate?: string;
  },
): Promise<{
  candidates: Candidate[];
  byLanguage: Record<string, number>;
  errors: string[];
}> {
  if (!hasGithubToken()) {
    return { candidates: [], byLanguage: {}, errors: [] };
  }
  const usageDate = opts?.usageDate ?? todayIso();
  const budgetOk = await canCallProviderForBackground(sql, "github-graphql", usageDate);
  if (!budgetOk.allowed) {
    return {
      candidates: [],
      byLanguage: {},
      errors: [`ecosystem-repo skipped: ${budgetOk.reason}`],
    };
  }

  const languages = opts?.languages ?? ECOSYSTEM_REPO_LANGUAGES;
  const pagesPerLang = Math.max(1, Math.min(5, opts?.pagesPerLanguage ?? 1));
  const query = buildEcosystemMaintainersQuery();

  const existing = await sql<CheckpointRow>`
    select lane, partition_key, cursor, watermark, query_version, state_json, items_discovered
    from discovery_checkpoints
    where lane = 'ecosystem-repo'
  `.catch(() => []);
  const byLangCursor = new Map(existing.map((r) => [r.partition_key, r.cursor]));

  const candidates: Candidate[] = [];
  const byLanguage: Record<string, number> = {};
  const errors: string[] = [];

  for (const lang of languages) {
    if (opts?.signal?.aborted) break;
    const allowed = await canCallProviderForBackground(sql, "github-graphql", usageDate);
    if (!allowed.allowed) break;

    let cursor = byLangCursor.get(lang) ?? null;
    let langCount = 0;

    for (let p = 0; p < pagesPerLang; p++) {
      if (opts?.signal?.aborted) break;
      const res = await githubGraphql(
        query,
        {
          query: `language:${lang} stars:>1500 is:public archived:false sort:stars-desc`,
          cursor,
        },
        15_000,
        opts?.signal,
      );

      if (res.status === 403 || res.status === 429) {
        const retryAt = new Date(
          Date.now() + (res.retryAfterSec ?? 60) * 1000,
        ).toISOString();
        await updateRateLimitState(sql, {
          provider: "github-graphql",
          remaining: res.rateRemaining,
          resetAt: res.rateResetAt,
          retryAfterAt: retryAt,
        });
        errors.push(`ecosystem-repo (${lang}) rate limited (${res.status})`);
        byLanguage[lang] = langCount;
        return { candidates, byLanguage, errors };
      }

      const parsed = parseEcosystemMaintainersPage(res.body, lang);
      await recordProviderUsage(sql, {
        usageDate,
        provider: "github-graphql",
        requests: 1,
        costPoints: parsed.rateCost ?? 1,
        errors: res.status >= 400 ? 1 : 0,
        latencyMs: res.latencyMs,
      });
      if (parsed.rateRemaining !== null) {
        await updateRateLimitState(sql, {
          provider: "github-graphql",
          remaining: parsed.rateRemaining,
          resetAt: parsed.rateResetAt,
          succeeded: true,
        });
      }

      candidates.push(...parsed.candidates);
      langCount += parsed.candidates.length;
      const nextCursor = parsed.hasNextPage ? parsed.endCursor : null;
      await saveCheckpoint(sql, {
        lane: "ecosystem-repo",
        partitionKey: lang,
        cursor: nextCursor,
        itemsDiscovered: parsed.candidates.length,
        stateJson: { language: lang, completedCycle: !parsed.hasNextPage },
        lastError: null,
      });
      if (!parsed.hasNextPage || !nextCursor) break;
      cursor = nextCursor;
    }

    byLanguage[lang] = langCount;
  }

  return { candidates, byLanguage, errors };
}

/** Channel 3: trending developers + trending-repo owners with daily treg spend cap (#7). */
export async function discoverTrendingCandidates(
  sql?: Sql,
  opts?: { signal?: AbortSignal; usageDate?: string },
): Promise<Candidate[]> {
  const db = sql ?? (await getSql());
  const usageDate = opts?.usageDate ?? todayIso();
  const tregBudget = await canCallProviderForBackground(db, "treg", usageDate);
  const allowTreg = tregBudget.allowed;

  const { fetchTrendingDevelopers, fetchTrendingRepositories } = await import(
    "./treg.server"
  );
  const out: Candidate[] = [];
  const languages = ["", "typescript", "python", "rust", "go"];
  for (const since of ["daily", "weekly"] as const) {
    for (const language of languages) {
      if (opts?.signal?.aborted) return out;
      const started = Date.now();
      const devs = await fetchTrendingDevelopers({
        language: language || undefined,
        since,
        disableTreg: !allowTreg,
      }).catch(() => null);
      if (devs && devs.costMicro > 0) {
        await recordProviderUsage(db, {
          usageDate,
          provider: "treg",
          requests: 1,
          costMicro: devs.costMicro,
          latencyMs: Date.now() - started,
        });
      }
      for (const dev of devs?.developers ?? []) {
        out.push({
          username: dev.username,
          source: "trending",
          priority: SOURCE_PRIORITY.trending,
          signals: { language: language || "all", since },
        });
      }
    }
    if (opts?.signal?.aborted) return out;
    const started = Date.now();
    const repos = await fetchTrendingRepositories({
      since,
      disableTreg: !allowTreg,
    }).catch(() => null);
    if (repos && repos.costMicro > 0) {
      await recordProviderUsage(db, {
        usageDate,
        provider: "treg",
        requests: 1,
        costMicro: repos.costMicro,
        latencyMs: Date.now() - started,
      });
    }
    for (const repo of repos?.repositories ?? []) {
      if (repo.owner) {
        out.push({
          username: repo.owner,
          source: "trending-repo",
          priority: SOURCE_PRIORITY["trending-repo"],
          signals: { repo: repo.fullName, since },
        });
      }
    }
  }
  return out;
}

/** Channel 4a: the original hand-picked seeds stay indexed forever. */
export function seedCandidates(): Candidate[] {
  return BOARD_SEEDS.map((username) => ({
    username,
    source: "seed" as const,
    priority: SOURCE_PRIORITY.seed,
  }));
}

/* ------------------------------------------------------------------ */
/* Stage 2: hydration with provenance & adaptive rate-limit handling   */
/* ------------------------------------------------------------------ */

export type HydrationResult =
  | { ok: true; user: GraphqlHydratedUser; via: "graphql" | "graphql-90d" | "html" }
  | {
      ok: false;
      error: string;
      terminal?: "not_found" | "organization";
      rateLimited?: boolean;
      retryAfterSec?: number | null;
    };

async function hydrateBatchGraphql(
  sql: Sql,
  logins: string[],
  today: string,
  opts: { usageDate: string; signal?: AbortSignal; depth?: number },
): Promise<{
  users: Map<string, GraphqlHydratedUser>;
  rateLimited: boolean;
  retryAfterSec: number | null;
}> {
  const depth = opts.depth ?? 0;
  if (!hasGithubToken() || logins.length === 0 || opts.signal?.aborted) {
    return { users: new Map(), rateLimited: false, retryAfterSec: null };
  }
  const range = rollingYearRange(today);
  const res = await githubGraphql(
    buildBatchedUserQuery(logins),
    { from: `${range.from}T00:00:00Z`, to: `${range.to}T23:59:59Z` },
    45_000,
    opts.signal,
  );

  if (res.status === 403 || res.status === 429) {
    const retryAfterSec = res.retryAfterSec ?? 60;
    await updateRateLimitState(sql, {
      provider: "github-graphql",
      remaining: res.rateRemaining,
      resetAt: res.rateResetAt,
      retryAfterAt: new Date(Date.now() + retryAfterSec * 1000).toISOString(),
    });
    await recordProviderUsage(sql, {
      usageDate: opts.usageDate,
      provider: "github-graphql",
      requests: 1,
      errors: 1,
      latencyMs: res.latencyMs,
    });
    return { users: new Map(), rateLimited: true, retryAfterSec };
  }

  if (res.timedOut) {
    await updateRateLimitState(sql, {
      provider: "github-graphql",
      timedOut: true,
    });
  }

  const parsed = parseBatchedResponse(res.body, logins);
  await recordProviderUsage(sql, {
    usageDate: opts.usageDate,
    provider: "github-graphql",
    requests: 1,
    costPoints: parsed.rateCost ?? 1,
    errors: parsed.rateLimited || res.status >= 400 ? 1 : 0,
    latencyMs: res.latencyMs,
  });

  if (parsed.rateLimited) {
    const retryAfterAt =
      parsed.rateResetAt ?? new Date(Date.now() + 60_000).toISOString();
    await updateRateLimitState(sql, {
      provider: "github-graphql",
      remaining: parsed.rateRemaining ?? 0,
      resetAt: parsed.rateResetAt,
      retryAfterAt,
    });
    return { users: parsed.users, rateLimited: true, retryAfterSec: 60 };
  }

  if (parsed.rateRemaining !== null) {
    await updateRateLimitState(sql, {
      provider: "github-graphql",
      remaining: parsed.rateRemaining,
      resetAt: parsed.rateResetAt,
      succeeded: parsed.users.size > 0,
    });
  }

  // One heavy account can time out the whole aliased query. Split adaptively
  // so normal users still batch and only the heavy account falls through.
  if (parsed.missing.length === logins.length && logins.length > 1 && depth < 2 && !opts.signal?.aborted) {
    const mid = Math.ceil(logins.length / 2);
    const [a, b] = await Promise.all([
      hydrateBatchGraphql(sql, logins.slice(0, mid), today, { ...opts, depth: depth + 1 }),
      hydrateBatchGraphql(sql, logins.slice(mid), today, { ...opts, depth: depth + 1 }),
    ]);
    return {
      users: new Map([...a.users, ...b.users]),
      rateLimited: a.rateLimited || b.rateLimited,
      retryAfterSec: a.retryAfterSec ?? b.retryAfterSec,
    };
  }
  return { users: parsed.users, rateLimited: false, retryAfterSec: null };
}

/**
 * Heavy accounts (90k+ contributions/year) time out GitHub's full-year
 * contributionsCollection; five 90-day windows succeed where a 365-day query
 * dies. Falls through to HTML calendar with EXPLICIT `null` typed totals (#6)
 * so unavailable metrics are NEVER fabricated as zero.
 */
async function hydrateSolo(
  sql: Sql,
  login: string,
  today: string,
  opts: { usageDate: string; signal?: AbortSignal },
): Promise<HydrationResult> {
  if (hasGithubToken() && !opts.signal?.aborted) {
    const range = rollingYearRange(today);
    const chunksSpec = chunkDateRange(range.from, range.to, 90);
    const parsedChunks: Array<GraphqlHydratedUser | null> = [];
    for (const chunk of chunksSpec) {
      if (opts.signal?.aborted) {
        return { ok: false, error: "deadline-exceeded" };
      }
      const res = await githubGraphql(
        buildBatchedUserQuery([login]),
        { from: `${chunk.from}T00:00:00Z`, to: `${chunk.to}T23:59:59Z` },
        20_000,
        opts.signal,
      );
      if (res.status === 403 || res.status === 429) {
        const retryAfterSec = res.retryAfterSec ?? 60;
        await updateRateLimitState(sql, {
          provider: "github-graphql",
          remaining: res.rateRemaining,
          resetAt: res.rateResetAt,
          retryAfterAt: new Date(Date.now() + retryAfterSec * 1000).toISOString(),
        });
        return { ok: false, error: "rate-limited", rateLimited: true, retryAfterSec };
      }
      await recordProviderUsage(sql, {
        usageDate: opts.usageDate,
        provider: "github-graphql",
        requests: 1,
        costPoints: 1,
        latencyMs: res.latencyMs,
      });
      const data =
        res.body && typeof res.body === "object"
          ? (res.body as { data?: Record<string, unknown> }).data
          : null;
      parsedChunks.push(parseGqlUserNode(data?.u0 as never, "graphql-90d"));
    }
    const validChunks = parsedChunks.filter(
      (c): c is GraphqlHydratedUser => c !== null,
    );
    const merged =
      validChunks.length === parsedChunks.length
        ? mergeHydratedChunks(validChunks)
        : null;
    if (merged && merged.days.length > 0) {
      return { ok: true, user: merged, via: "graphql-90d" };
    }
  }

  const calendar = await fetchCalendar({ username: login, today });
  if ("error" in calendar) {
    return {
      ok: false,
      error: calendar.error,
      terminal:
        calendar.code === "not_found"
          ? "not_found"
          : calendar.code === "organization"
            ? "organization"
            : undefined,
      rateLimited: calendar.code === "rate_limit",
    };
  }
  const source = calendar.provenance?.dataSource ?? "html-calendar";
  return {
    ok: true,
    via: "html",
    user: {
      githubUserId: calendar.profile.githubUserId ?? null,
      accountType: "User",
      profile: { ...calendar.profile, followers: null },
      days: calendar.days,
      // Explicitly null: HTML calendar does not observe typed breakdowns (#6).
      commits: null,
      pullRequests: null,
      reviews: null,
      issues: null,
      restricted: null,
      total: calendar.stats.total,
      dataSource: source,
      visibilityScope: "public-plus-anonymous-restricted",
      completeness: "calendar-only",
      languages: [],
    },
  };
}

/* ------------------------------------------------------------------ */
/* Stage 3: materialize (no 10k cap, provenance + eligibility safe)    */
/* ------------------------------------------------------------------ */

export async function upsertIndexedProfile(
  sql: Sql,
  user: GraphqlHydratedUser,
  today: string,
  source: string,
  signals?: Record<string, unknown> | null,
  observedAt = new Date().toISOString(),
): Promise<{
  indexed: boolean;
  isBot: boolean;
  botScore: number;
  eligibilityState: string;
  suppressed: boolean;
}> {
  await ensureIndexerSchema(sql);
  const lower = user.profile.login.toLowerCase();

  // Check existing state: honor owner suppression, operator overrides, and last-known-good provenance (#6, #15, #17)
  const existingRows = await sql<{
    suppressed: boolean | null;
    eligibility_override: EligibilityOverride;
    data_source: string | null;
    completeness: string | null;
    observed_at: string | Date | null;
    commits_12m: number | null;
    prs_12m: number | null;
    reviews_12m: number | null;
    issues_12m: number | null;
    restricted_12m: number | null;
    primary_languages: string[] | null;
  }>`
    select
      suppressed, eligibility_override, data_source, completeness, observed_at,
      commits_12m, prs_12m, reviews_12m, issues_12m, restricted_12m, primary_languages
    from board_profiles
    where username = ${lower}
       or (${user.githubUserId ?? null}::bigint is not null and github_user_id = ${user.githubUserId ?? null}::bigint)
    limit 1
  `.catch(() => []);
  const existing = existingRows[0];

  const claimSuppressed = await sql<{ suppressed: boolean }>`
    select suppressed from profile_claims
    where suppressed = true
      and (
        lower(username) = ${lower}
        or (${user.githubUserId ?? null}::bigint is not null and github_user_id = ${user.githubUserId ?? null}::bigint)
      )
    limit 1
  `.catch(() => []);

  const isSuppressed = Boolean(existing?.suppressed || claimSuppressed[0]?.suppressed);
  if (isSuppressed) {
    return {
      indexed: false,
      isBot: false,
      botScore: 0,
      eligibilityState: "suppressed",
      suppressed: true,
    };
  }

  const replaceDecision = canReplaceIndexedSnapshot({
    existingObservedAt: existing?.observed_at,
    existingSource: existing?.data_source,
    existingCompleteness: existing?.completeness,
    incomingSource: user.dataSource,
    incomingCompleteness: user.completeness,
    incomingDaysCount: user.days.length,
  });

  if (!replaceDecision.replaceCalendar) {
    return {
      indexed: false,
      isBot: false,
      botScore: 0,
      eligibilityState: "unavailable",
      suppressed: false,
    };
  }

  const mergedTyped = replaceDecision.preserveTypedCounts
    ? mergeTypedCounts(
        existing
          ? {
              commits: existing.commits_12m,
              pullRequestsOpened: existing.prs_12m,
              reviews: existing.reviews_12m,
              issues: existing.issues_12m,
              restricted: existing.restricted_12m,
            }
          : null,
        {
          commits: user.commits,
          pullRequestsOpened: user.pullRequests,
          reviews: user.reviews,
          issues: user.issues,
          restricted: user.restricted,
        },
        user.completeness,
      )
    : {
        commits: user.commits,
        pullRequestsOpened: user.pullRequests,
        reviews: user.reviews,
        issues: user.issues,
        restricted: user.restricted,
      };

  const distinctRepos =
    typeof signals?.distinctRepos === "number"
      ? signals.distinctRepos
      : typeof signals?.distinct_repos === "number"
        ? (signals.distinct_repos as number)
        : null;

  const verdict = assessEligibility({
    login: user.profile.login,
    accountType: user.accountType,
    days: user.days,
    commits: mergedTyped.commits,
    pullRequests: mergedTyped.pullRequestsOpened,
    reviews: mergedTyped.reviews,
    issues: mergedTyped.issues,
    distinctRepos,
    completeness: user.completeness,
    suppressed: false,
    override: existing?.eligibility_override ?? null,
  });

  const calendar = hydratedToCalendar(user, today, observedAt);
  const metrics = computeIndexedMetrics(calendar, today);
  const langNames =
    user.languages.length > 0
      ? user.languages.map((l) => l.language.toLowerCase())
      : (existing?.primary_languages ?? []);

  // No global 10,000-profile count(*) cap (#12)!
  await sql`
    insert into board_profiles (
      username, calendar_json, cached_today, updated_at,
      login_display, display_name, avatar_url, followers, github_user_id,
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
      commits_12m, prs_12m, reviews_12m, issues_12m, restricted_12m,
      source, bot_score, is_bot,
      eligibility_state, eligibility_reasons, eligibility_model_version,
      primary_languages, languages_observed_at, languages_evidence_source,
      indexed_at
    ) values (
      ${lower}, ${JSON.stringify(calendar)}::jsonb, ${today}, ${observedAt}::timestamptz,
      ${user.profile.login}, ${user.profile.name}, ${user.profile.avatarUrl},
      ${user.profile.followers}, ${user.githubUserId},
      ${user.dataSource}, ${user.visibilityScope}, ${user.completeness},
      ${observedAt}::timestamptz, ${METRIC_VERSION},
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
      ${mergedTyped.commits}, ${mergedTyped.pullRequestsOpened}, ${mergedTyped.reviews},
      ${mergedTyped.issues}, ${mergedTyped.restricted},
      ${source}, ${verdict.score}, ${verdict.isBot},
      ${verdict.state}, ${JSON.stringify(verdict.reasons)}::jsonb, ${verdict.modelVersion},
      ${langNames}, ${user.languages.length > 0 ? observedAt : null}::timestamptz,
      ${user.languages.length > 0 ? "graphql-public-repos" : null},
      ${observedAt}::timestamptz
    )
    on conflict (username) do update set
      calendar_json = excluded.calendar_json,
      cached_today = excluded.cached_today,
      updated_at = excluded.updated_at,
      login_display = excluded.login_display,
      display_name = excluded.display_name,
      avatar_url = excluded.avatar_url,
      followers = coalesce(excluded.followers, board_profiles.followers),
      github_user_id = coalesce(excluded.github_user_id, board_profiles.github_user_id),
      data_source = excluded.data_source,
      visibility_scope = excluded.visibility_scope,
      completeness = excluded.completeness,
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
      commits_12m = excluded.commits_12m,
      prs_12m = excluded.prs_12m,
      reviews_12m = excluded.reviews_12m,
      issues_12m = excluded.issues_12m,
      restricted_12m = excluded.restricted_12m,
      source = excluded.source,
      bot_score = excluded.bot_score,
      is_bot = excluded.is_bot,
      eligibility_state = excluded.eligibility_state,
      eligibility_reasons = excluded.eligibility_reasons,
      eligibility_model_version = excluded.eligibility_model_version,
      primary_languages = case
        when cardinality(excluded.primary_languages) > 0 then excluded.primary_languages
        else board_profiles.primary_languages
      end,
      languages_observed_at = coalesce(excluded.languages_observed_at, board_profiles.languages_observed_at),
      languages_evidence_source = coalesce(excluded.languages_evidence_source, board_profiles.languages_evidence_source),
      indexed_at = excluded.indexed_at
    where not board_profiles.suppressed
  `;

  // Sync authoritative daily activity fact rows for selected-day mode (#4)
  await syncDailyActivityRows(sql, lower, calendar.days);

  // Sync multi-label language evidence rows (#14)
  if (user.languages.length > 0) {
    await syncProfileLanguages(sql, lower, user.languages, "graphql-public-repos", observedAt);
  }

  invalidateBoardCache(sql);

  return {
    indexed: true,
    isBot: verdict.isBot,
    botScore: verdict.score,
    eligibilityState: verdict.state,
    suppressed: false,
  };
}

/** Upsert non-zero daily activity facts for fast SQL selected-day (?d=YYYY-MM-DD) ranking (#4). */
export async function syncDailyActivityRows(
  sql: Sql,
  username: string,
  days: Array<{ date: string; count: number }>,
): Promise<void> {
  const lower = username.toLowerCase();
  const nonZero = days.filter((d) => d.count > 0);
  if (nonZero.length === 0) return;
  try {
    const dates = nonZero.map((d) => d.date);
    const counts = nonZero.map((d) => d.count);
    await sql`
      insert into profile_daily_activity (username, activity_date, count)
      select ${lower}, d, c
      from unnest(${dates}::text[], ${counts}::int[]) as t(d, c)
      on conflict (username, activity_date) do update set
        count = excluded.count
    `;
  } catch {
    // Non-fatal if table absent on minimal legacy fixture
  }
}

export async function syncProfileLanguages(
  sql: Sql,
  username: string,
  languages: Array<{
    language: string;
    repoCount: number;
    totalStars: number;
    confidence: number;
  }>,
  evidenceSource: string,
  observedAt = new Date().toISOString(),
): Promise<void> {
  const lower = username.toLowerCase();
  try {
    await sql`delete from profile_languages where username = ${lower}`;
    for (const item of languages) {
      await sql`
        insert into profile_languages (
          username, language, repo_count, total_stars, confidence, evidence_source, observed_at
        ) values (
          ${lower}, ${item.language.toLowerCase()}, ${item.repoCount}, ${item.totalStars},
          ${item.confidence}, ${evidenceSource}, ${observedAt}::timestamptz
        )
        on conflict (username, language) do update set
          repo_count = excluded.repo_count,
          total_stars = excluded.total_stars,
          confidence = excluded.confidence,
          evidence_source = excluded.evidence_source,
          observed_at = excluded.observed_at
      `;
    }
  } catch {
    // Non-fatal
  }
}

/* ------------------------------------------------------------------ */
/* Atomic leasing, owner-checked settlement, and queue draining (#2,#3)*/
/* ------------------------------------------------------------------ */

export type QueueRow = {
  username: string;
  source: string;
  attempts: number;
  cycle_attempts: number;
  signals: Record<string, unknown> | string | null;
};

function parseSignals(raw: QueueRow["signals"]): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return raw;
}

/**
 * Atomically reap expired leases and claim pending candidates under `workerId`
 * using `FOR UPDATE SKIP LOCKED` inside an ACID transaction (#3).
 * Reserves up to `minRefreshShare` of `limit` for stale `refresh` candidates
 * so discovery bursts cannot starve stale indexed profiles (#7).
 */
export async function claimQueueLease(
  sql: Sql,
  input: {
    workerId: string;
    limit: number;
    leaseTtlMs?: number;
    minRefreshShare?: number;
    now?: Date;
  },
): Promise<{ claimed: QueueRow[]; reaped: number }> {
  await ensureIndexerSchema(sql);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const leaseExpiresIso = new Date(
    now.getTime() + (input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS),
  ).toISOString();
  const limit = Math.min(500, Math.max(1, input.limit));
  const refreshQuota = Math.max(
    1,
    Math.floor(limit * (input.minRefreshShare ?? getBudgetCaps().minRefreshShare)),
  );

  return sql.transaction(async (tx) => {
    // 1. Reap ONLY expired leases (never touch active leases belonging to live workers)
    const reapedRows = await tx<{ username: string }>`
      update candidate_queue set
        status = 'pending',
        lease_owner = null,
        lease_expires_at = null,
        next_attempt_at = ${nowIso}::timestamptz
      where status = 'processing'
        and (lease_expires_at is null or lease_expires_at <= ${nowIso}::timestamptz)
      returning username
    `;

    // 2. Claim reserved refresh slice atomically with FOR UPDATE SKIP LOCKED
    const refreshClaimed = await tx<QueueRow>`
      with picked as (
        select username from candidate_queue
        where status = 'pending'
          and source = 'refresh'
          and next_attempt_at <= ${nowIso}::timestamptz
        order by priority desc, next_attempt_at asc, discovered_at asc
        for update skip locked
        limit ${refreshQuota}
      )
      update candidate_queue cq set
        status = 'processing',
        claimed_at = ${nowIso}::timestamptz,
        lease_owner = ${input.workerId},
        lease_expires_at = ${leaseExpiresIso}::timestamptz
      from picked
      where cq.username = picked.username
      returning cq.username, cq.source, cq.attempts, cq.cycle_attempts, cq.signals
    `;

    // 3. Fill remaining limit from highest-priority pending candidates
    const remaining = Math.max(0, limit - refreshClaimed.length);
    const generalClaimed =
      remaining > 0
        ? await tx<QueueRow>`
            with picked as (
              select username from candidate_queue
              where status = 'pending'
                and next_attempt_at <= ${nowIso}::timestamptz
              order by priority desc, next_attempt_at asc, discovered_at asc
              for update skip locked
              limit ${remaining}
            )
            update candidate_queue cq set
              status = 'processing',
              claimed_at = ${nowIso}::timestamptz,
              lease_owner = ${input.workerId},
              lease_expires_at = ${leaseExpiresIso}::timestamptz
            from picked
            where cq.username = picked.username
            returning cq.username, cq.source, cq.attempts, cq.cycle_attempts, cq.signals
          `
        : [];

    return {
      claimed: [...refreshClaimed, ...generalClaimed],
      reaped: reapedRows.length,
    };
  });
}

/**
 * Owner-checked lease settlement (#2, #3).
 * Returns `false` if another worker reclaimed the lease (so a late worker can
 * NEVER overwrite the new owner's row!).
 */
export async function settleQueueLease(
  sql: Sql,
  input: {
    username: string;
    workerId: string;
    outcome:
      | "done"
      | "failed"
      | "not_found"
      | "organization"
      | "suppressed"
      | "excluded_bot";
    error?: string | null;
    retryAfterMs?: number | null;
    now?: Date;
  },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  if (input.outcome === "done") {
    const updated = await sql<{ username: string }>`
      update candidate_queue set
        status = 'done',
        cycle_attempts = 0,
        refresh_count = refresh_count + 1,
        attempts = attempts + 1,
        last_error = null,
        terminal_reason = null,
        lease_owner = null,
        lease_expires_at = null,
        processed_at = ${nowIso}::timestamptz
      where username = ${input.username}
        and status = 'processing'
        and lease_owner = ${input.workerId}
      returning username
    `;
    if (updated.length > 0) {
      await sql`
        update public_jobs set status = 'done', finished_at = ${nowIso}::timestamptz, result_note = 'indexed'
        where username = ${input.username} and status in ('queued', 'running')
      `.catch(() => {});
    }
    return updated.length > 0;
  }

  if (input.outcome === "failed") {
    // Compute jittered exponential backoff using current cycle_attempts
    const current = await sql<{ cycle_attempts: number }>`
      select cycle_attempts from candidate_queue
      where username = ${input.username} and lease_owner = ${input.workerId}
      limit 1
    `;
    if (current.length === 0) return false;
    const nextCycleAttempts = (current[0]?.cycle_attempts ?? 0) + 1;
    const backoffMs =
      input.retryAfterMs && input.retryAfterMs > 0
        ? input.retryAfterMs
        : computeRetryBackoffMs(nextCycleAttempts - 1);
    const nextAttemptIso = new Date(now.getTime() + backoffMs).toISOString();
    const nextStatus =
      nextCycleAttempts >= MAX_CYCLE_ATTEMPTS ? "failed" : "pending";

    const updated = await sql<{ username: string }>`
      update candidate_queue set
        status = ${nextStatus},
        cycle_attempts = ${nextCycleAttempts},
        attempts = attempts + 1,
        last_error = ${input.error ?? null},
        lease_owner = null,
        lease_expires_at = null,
        next_attempt_at = ${nextAttemptIso}::timestamptz,
        processed_at = ${nowIso}::timestamptz
      where username = ${input.username}
        and status = 'processing'
        and lease_owner = ${input.workerId}
      returning username
    `;
    return updated.length > 0;
  }

  // Terminal / excluded outcomes
  const statusMap = {
    not_found: "not_found",
    organization: "organization",
    suppressed: "suppressed",
    excluded_bot: "rejected",
  } as const;
  const terminalStatus = statusMap[input.outcome];
  const updated = await sql<{ username: string }>`
    update candidate_queue set
      status = ${terminalStatus},
      attempts = attempts + 1,
      last_error = ${input.error ?? null},
      terminal_reason = ${input.outcome},
      lease_owner = null,
      lease_expires_at = null,
      processed_at = ${nowIso}::timestamptz
    where username = ${input.username}
      and status = 'processing'
      and lease_owner = ${input.workerId}
    returning username
  `;
  if (updated.length > 0) {
    await sql`
      update public_jobs set status = 'done', finished_at = ${nowIso}::timestamptz, result_note = ${terminalStatus}
      where username = ${input.username} and status in ('queued', 'running')
    `.catch(() => {});
  }
  return updated.length > 0;
}

/** Release ONLY unsettled claims owned by `workerId` when budget/deadline expires (#3). */
export async function releaseWorkerLeases(
  sql: Sql,
  workerId: string,
  now = new Date(),
): Promise<number> {
  const nowIso = now.toISOString();
  const rows = await sql<{ username: string }>`
    update candidate_queue set
      status = 'pending',
      lease_owner = null,
      lease_expires_at = null,
      next_attempt_at = ${nowIso}::timestamptz
    where status = 'processing'
      and lease_owner = ${workerId}
    returning username
  `;
  return rows.length;
}

export type ProcessStats = {
  workerId: string;
  reaped: number;
  claimed: number;
  released: number;
  leaseLost: number;
  indexed: number;
  rejectedBot: number;
  suppressed: number;
  terminal: number;
  failed: number;
  viaGraphql: number;
  viaGraphql90d: number;
  viaHtml: number;
  pausedByBudget: boolean;
};

export async function processQueue(input?: {
  sql?: Sql;
  limit?: number;
  budgetMs?: number;
  deadlineAt?: number;
  workerId?: string;
  leaseTtlMs?: number;
  now?: Date;
  today?: string;
  hydrator?: (logins: string[]) => Promise<Map<string, HydrationResult>>;
}): Promise<ProcessStats> {
  const limit = Math.min(500, Math.max(1, input?.limit ?? 64));
  const now = input?.now ?? new Date();
  const today = input?.today ?? todayIso(now);
  const started = Date.now();
  const deadlineAt = input?.deadlineAt ?? started + (input?.budgetMs ?? 110_000);
  const workerId = input?.workerId ?? `worker-${crypto.randomUUID()}`;
  const sql = input?.sql ?? (await getSql());
  await ensureIndexerSchema(sql);

  const stats: ProcessStats = {
    workerId,
    reaped: 0,
    claimed: 0,
    released: 0,
    leaseLost: 0,
    indexed: 0,
    rejectedBot: 0,
    suppressed: 0,
    terminal: 0,
    failed: 0,
    viaGraphql: 0,
    viaGraphql90d: 0,
    viaHtml: 0,
    pausedByBudget: false,
  };

  // Respect background GitHub GraphQL budget / Retry-After pause (#7)
  if (!input?.hydrator && hasGithubToken()) {
    const budgetCheck = await canCallProviderForBackground(
      sql,
      "github-graphql",
      today,
      now.getTime(),
    );
    if (!budgetCheck.allowed) {
      stats.pausedByBudget = true;
      return stats;
    }
  }

  const { claimed, reaped } = await claimQueueLease(sql, {
    workerId,
    limit,
    leaseTtlMs: input?.leaseTtlMs,
    now,
  });
  stats.reaped = reaped;
  stats.claimed = claimed.length;
  if (claimed.length === 0) return stats;

  const controller = new AbortController();
  const msLeft = Math.max(500, deadlineAt - Date.now());
  const timer = setTimeout(() => controller.abort(), msLeft);

  const settle = async (row: QueueRow, result: HydrationResult) => {
    if (!result.ok) {
      if (result.terminal) {
        stats.terminal += 1;
        const ok = await settleQueueLease(sql, {
          username: row.username,
          workerId,
          outcome: result.terminal,
          error: result.error,
          now,
        });
        if (!ok) stats.leaseLost += 1;
      } else {
        stats.failed += 1;
        const ok = await settleQueueLease(sql, {
          username: row.username,
          workerId,
          outcome: "failed",
          error: result.error,
          retryAfterMs: result.retryAfterSec ? result.retryAfterSec * 1000 : null,
          now,
        });
        if (!ok) stats.leaseLost += 1;
      }
      return;
    }

    const upserted = await upsertIndexedProfile(
      sql,
      result.user,
      today,
      row.source,
      parseSignals(row.signals),
      now.toISOString(),
    );
    if (result.via === "graphql") stats.viaGraphql += 1;
    else if (result.via === "graphql-90d") stats.viaGraphql90d += 1;
    else stats.viaHtml += 1;

    if (upserted.suppressed) {
      stats.suppressed += 1;
      const ok = await settleQueueLease(sql, {
        username: row.username,
        workerId,
        outcome: "suppressed",
        error: "owner-suppressed",
        now,
      });
      if (!ok) stats.leaseLost += 1;
    } else if (upserted.isBot) {
      stats.rejectedBot += 1;
      const ok = await settleQueueLease(sql, {
        username: row.username,
        workerId,
        outcome: "excluded_bot",
        error: `${upserted.eligibilityState} (${upserted.botScore.toFixed(2)})`,
        now,
      });
      if (!ok) stats.leaseLost += 1;
    } else if (upserted.indexed) {
      stats.indexed += 1;
      const ok = await settleQueueLease(sql, {
        username: row.username,
        workerId,
        outcome: "done",
        now,
      });
      if (!ok) stats.leaseLost += 1;
    } else {
      stats.failed += 1;
      const ok = await settleQueueLease(sql, {
        username: row.username,
        workerId,
        outcome: "failed",
        error: "partial-or-unavailable-hydration",
        now,
      });
      if (!ok) stats.leaseLost += 1;
    }
  };

  try {
    const rlState = await getRateLimitState(sql, "github-graphql");
    const batchSize = recommendedBatchSize(rlState.timeoutStreak, DEFAULT_BATCH_SIZE);
    const soloConcurrency = recommendedSoloConcurrency(rlState.timeoutStreak);

    for (let i = 0; i < claimed.length; i += batchSize) {
      if (Date.now() >= deadlineAt || controller.signal.aborted) break;
      const batch = claimed.slice(i, i + batchSize);
      const logins = batch.map((r) => r.username);

      if (input?.hydrator) {
        const results = await input.hydrator(logins);
        for (const row of batch) {
          const r = results.get(row.username) ?? {
            ok: false as const,
            error: "missing-from-hydrator",
          };
          await settle(row, r);
        }
        continue;
      }

      const batchRes = await hydrateBatchGraphql(sql, logins, today, {
        usageDate: today,
        signal: controller.signal,
      }).catch(() => ({
        users: new Map<string, GraphqlHydratedUser>(),
        rateLimited: false,
        retryAfterSec: null,
      }));

      if (batchRes.rateLimited) {
        stats.pausedByBudget = true;
        break;
      }

      const hits = batch.filter((row) => batchRes.users.has(row.username));
      const misses = batch.filter((row) => !batchRes.users.has(row.username));

      await Promise.all(
        hits.map((row) =>
          settle(row, {
            ok: true,
            user: batchRes.users.get(row.username)!,
            via: "graphql",
          }),
        ),
      );

      let nextMiss = 0;
      const missWorker = async () => {
        while (nextMiss < misses.length) {
          const row = misses[nextMiss++];
          if (!row) return;
          if (Date.now() >= deadlineAt || controller.signal.aborted) return;
          const solo = await hydrateSolo(sql, row.username, today, {
            usageDate: today,
            signal: controller.signal,
          }).catch(
            (err): HydrationResult => ({
              ok: false,
              error: err instanceof Error ? err.message : "hydration failed",
            }),
          );
          if (!solo.ok && solo.rateLimited) {
            stats.pausedByBudget = true;
            controller.abort();
            return;
          }
          await settle(row, solo);
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(soloConcurrency, misses.length || 1) }, missWorker),
      );
    }
  } finally {
    clearTimeout(timer);
    // Return ONLY this worker's unsettled claims immediately (#3)
    stats.released = await releaseWorkerLeases(sql, workerId, now);
  }
  return stats;
}

/**
 * Re-enqueue stale indexed profiles back into `pending` (#2).
 * Prioritizes top-ranked profiles (6h SLA) and wider active index (48h SLA).
 */
export async function enqueueStaleRefresh(
  limit = 200,
  opts?: { sql?: Sql; slaMs?: number; now?: Date },
): Promise<number> {
  const sql = opts?.sql ?? (await getSql());
  await ensureIndexerSchema(sql);
  const now = opts?.now ?? new Date();
  const slaMs = opts?.slaMs ?? DEFAULT_REFRESH_SLA_MS;
  const cutoffIso = new Date(now.getTime() - slaMs).toISOString();

  const stale = await sql<{ username: string; github_user_id: number | null; score_12m: number }>`
    select username, github_user_id, score_12m from board_profiles
    where not suppressed
      and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
      and (observed_at is null or observed_at <= ${cutoffIso}::timestamptz)
    order by score_12m desc, observed_at asc nulls first
    limit ${limit}
  `;
  if (stale.length === 0) return 0;
  return enqueueCandidates(
    sql,
    stale.map((r, idx) => ({
      username: r.username,
      githubUserId: r.github_user_id,
      source: "refresh" as const,
      // Top-1,000 builders get boosted refresh priority
      priority: SOURCE_PRIORITY.refresh + (idx < 100 ? 150 : 0),
    })),
    { requeueStaleDone: true, refreshSlaMs: slaMs, now },
  );
}

export type IndexerRunStats = {
  runId: number | null;
  mode: "full" | "drain";
  discovered: Record<string, number>;
  enqueued: number;
  processed: ProcessStats | null;
  snapshotCaptured: boolean;
  deadlineReached: boolean;
  errors: string[];
};

let runInFlight: Promise<IndexerRunStats> | null = null;

/**
 * Full or drain pipeline run with ONE shared request deadline across discovery,
 * stale refresh, queue processing, and daily snapshot capture (#5, #7).
 */
export function runIndexer(input?: {
  kind?: string;
  mode?: "full" | "drain";
  clickHouseLimit?: number;
  followerPages?: number;
  processLimit?: number;
  budgetMs?: number;
  skipDiscovery?: boolean;
}): Promise<IndexerRunStats> {
  assertDurableProductionStorage();
  runInFlight ??= runIndexerOnce(input).finally(() => {
    runInFlight = null;
  });
  return runInFlight;
}

async function runIndexerOnce(input?: {
  kind?: string;
  mode?: "full" | "drain";
  clickHouseLimit?: number;
  followerPages?: number;
  processLimit?: number;
  budgetMs?: number;
  skipDiscovery?: boolean;
}): Promise<IndexerRunStats> {
  const sql = await getSql();
  await ensureIndexerSchema(sql);
  const mode = input?.skipDiscovery ? "drain" : (input?.mode ?? "full");
  const kind = input?.kind ?? (mode === "drain" ? "cron-drain" : "scheduled");
  const totalBudgetMs = Math.min(260_000, Math.max(10_000, input?.budgetMs ?? 180_000));
  const startedAt = Date.now();
  const totalDeadlineAt = startedAt + totalBudgetMs;
  // Cap discovery to at most 35% of the total request budget so queue drain always runs (#5)
  const discoveryDeadlineAt = startedAt + Math.floor(totalBudgetMs * 0.35);

  const runRows = await sql<{ id: number }>`
    insert into index_runs (kind) values (${kind}) returning id
  `;
  const runId = runRows[0]?.id ?? null;
  const stats: IndexerRunStats = {
    runId,
    mode,
    discovered: {},
    enqueued: 0,
    processed: null,
    snapshotCaptured: false,
    deadlineReached: false,
    errors: [],
  };

  const today = todayIso();

  try {
    // Always re-enqueue stale profiles BEFORE discovery so refresh is never starved (#7)
    stats.enqueued += await enqueueStaleRefresh(200, { sql }).catch(() => 0);

    if (mode === "full" && Date.now() < discoveryDeadlineAt) {
      const discoveryAbort = new AbortController();
      const discoveryTimer = setTimeout(
        () => discoveryAbort.abort(),
        Math.max(1_000, discoveryDeadlineAt - Date.now()),
      );

      try {
        // Lane 1: multi-lane ClickHouse (PRs, reviews, issues, single-repo, general)
        const ch = await discoverClickHouseLanes(sql, {
          limitPerLane: Math.max(
            50,
            Math.round((input?.clickHouseLimit ?? 500) / CLICKHOUSE_LANES.length),
          ),
          signal: discoveryAbort.signal,
          usageDate: today,
        });
        Object.assign(stats.discovered, ch.byLane);
        stats.errors.push(...ch.errors);
        stats.enqueued += await enqueueCandidates(sql, ch.candidates);

        // Lane 2: persisted follower-stratified sweep with recursive splitting
        if (!discoveryAbort.signal.aborted) {
          const fol = await discoverFollowerSweepCheckpointed(sql, {
            pagesPerRun: (input?.followerPages ?? 2) * 6,
            signal: discoveryAbort.signal,
            usageDate: today,
          });
          stats.discovered.followers = fol.candidates.length;
          stats.errors.push(...fol.errors);
          stats.enqueued += await enqueueCandidates(sql, fol.candidates);
        }

        // Lane 2b: language-stratified starred OSS repository maintainers
        if (!discoveryAbort.signal.aborted) {
          const eco = await discoverEcosystemMaintainersCheckpointed(sql, {
            pagesPerLanguage: 1,
            signal: discoveryAbort.signal,
            usageDate: today,
          });
          stats.discovered.ecosystemRepos = eco.candidates.length;
          stats.errors.push(...eco.errors);
          stats.enqueued += await enqueueCandidates(sql, eco.candidates);
        }

        // Lane 3: trending developers + repos (subject to daily treg spend cap)
        if (!discoveryAbort.signal.aborted) {
          const trend = await discoverTrendingCandidates(sql, {
            signal: discoveryAbort.signal,
            usageDate: today,
          }).catch((err) => {
            stats.errors.push(
              `trending: ${err instanceof Error ? err.message : "failed"}`,
            );
            return [] as Candidate[];
          });
          stats.discovered.trending = trend.length;
          stats.enqueued += await enqueueCandidates(sql, trend);
        }

        // Lane 4: hand-picked seeds stay indexed
        const seeds = seedCandidates();
        stats.discovered.seeds = seeds.length;
        stats.enqueued += await enqueueCandidates(sql, seeds);
      } finally {
        clearTimeout(discoveryTimer);
      }
    }

    if (Date.now() < totalDeadlineAt - 3_000) {
      stats.processed = await processQueue({
        sql,
        limit: input?.processLimit ?? 256,
        deadlineAt: totalDeadlineAt - 2_000,
        today,
      });
    } else {
      stats.deadlineReached = true;
    }

    if (Date.now() >= totalDeadlineAt - 2_500) {
      stats.deadlineReached = true;
    }

    // Capture idempotent daily metric & leaderboard snapshots (#13)
    if (Date.now() < totalDeadlineAt - 1_500) {
      const snap = await import("./snapshots.server")
        .then(({ captureDailySnapshots }) => captureDailySnapshots(sql, today))
        .catch(() => null);
      stats.snapshotCaptured = Boolean(snap?.ok);
    }

    if (runId !== null) {
      await sql`
        update index_runs set status = 'done', finished_at = now(),
          stats = ${JSON.stringify(stats)}::jsonb
        where id = ${runId}
      `;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "indexer failed";
    stats.errors.push(message);
    if (runId !== null) {
      await sql`
        update index_runs set status = 'failed', finished_at = now(),
          error = ${message}, stats = ${JSON.stringify(stats)}::jsonb
        where id = ${runId}
      `.catch(() => {});
    }
  }
  return stats;
}

export type IndexerStatus = {
  indexed: number;
  botsFiltered: number;
  suppressed: number;
  suspectedReview: number;
  queue: Record<string, number>;
  freshness: {
    lastObservedAt: string | null;
    staleOver6h: number;
    staleOver48h: number;
  };
  storage: {
    source: string;
    durable: boolean;
  };
  budget: DailyBudgetSummary | null;
  capacity: CapacityEstimate | null;
  lastRun: {
    id: number;
    kind: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
  } | null;
};

export async function getIndexerStatus(sqlOverride?: Sql): Promise<IndexerStatus> {
  const sql = sqlOverride ?? (await getSql());
  await ensureIndexerSchema(sql);
  const today = todayIso();
  const [counts, queueRows, lastRuns, budget] = await Promise.all([
    sql<{
      indexed: number;
      bots: number;
      suppressed: number;
      suspected: number;
      last_observed_at: string | Date | null;
      stale_6h: number;
      stale_48h: number;
    }>`
      select
        count(*) filter (where not suppressed and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive') and calendar_json is not null)::int as indexed,
        count(*) filter (where eligibility_state in ('known_automation', 'excluded_reviewed') or is_bot)::int as bots,
        count(*) filter (where suppressed)::int as suppressed,
        count(*) filter (where eligibility_state = 'suspected_automation')::int as suspected,
        max(coalesce(observed_at, indexed_at)) as last_observed_at,
        count(*) filter (
          where not suppressed
            and calendar_json is not null
            and coalesce(observed_at, indexed_at) < now() - interval '6 hours'
        )::int as stale_6h,
        count(*) filter (
          where not suppressed
            and calendar_json is not null
            and coalesce(observed_at, indexed_at) < now() - interval '48 hours'
        )::int as stale_48h
      from board_profiles
    `,
    sql<{ status: string; n: number }>`
      select status, count(*)::int as n from candidate_queue group by status
    `,
    sql<{
      id: number;
      kind: string;
      status: string;
      started_at: string | Date;
      finished_at: string | Date | null;
    }>`
      select id, kind, status, started_at, finished_at
      from index_runs order by started_at desc limit 1
    `,
    getDailyBudgetSummary(sql, today).catch(() => null),
  ]);

  const queue: Record<string, number> = {};
  for (const row of queueRows) queue[row.status] = row.n;
  const last = lastRuns[0];
  const iso = (v: string | Date | null | undefined) =>
    v instanceof Date ? v.toISOString() : v ? String(v) : null;
  const gqlUsage = budget?.providers["github-graphql"];
  const capacity = estimateDailyCapacity({
    observedRequests: gqlUsage?.requests ?? 0,
    observedCostPoints: gqlUsage?.costPoints ?? 0,
    observedAvgLatencyMs: gqlUsage?.avgLatencyMs ?? 0,
  });
  const diag = getDbDiagnostics();

  return {
    indexed: counts[0]?.indexed ?? 0,
    botsFiltered: counts[0]?.bots ?? 0,
    suppressed: counts[0]?.suppressed ?? 0,
    suspectedReview: counts[0]?.suspected ?? 0,
    queue,
    freshness: {
      lastObservedAt: iso(counts[0]?.last_observed_at),
      staleOver6h: counts[0]?.stale_6h ?? 0,
      staleOver48h: counts[0]?.stale_48h ?? 0,
    },
    storage: {
      source: diag.source,
      durable: diag.durable,
    },
    budget,
    capacity,
    lastRun: last
      ? {
          id: Number(last.id),
          kind: last.kind,
          status: last.status,
          startedAt: iso(last.started_at) ?? "",
          finishedAt: iso(last.finished_at),
        }
      : null,
  };
}
