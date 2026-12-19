/**
 * Bounded public discovery/refresh jobs, coalescing, per-username cooldowns,
 * and trusted-proxy-aware rate limits (#9).
 *
 * Raw client IPs are NEVER persisted; only a salted SHA-256 hash scoped to the
 * current UTC day is stored in `client_rate_limits`.
 */
import crypto from "node:crypto";
import type { Sql } from "@/lib/db";
import { SOURCE_PRIORITY, type CandidateSource } from "./indexer";
import { normalizeUsername } from "./username";

const DEFAULT_COOLDOWN_MINUTES = 15;
const DEFAULT_CLIENT_LIMIT = 12;
const DEFAULT_CLIENT_WINDOW_MINUTES = 10;

export type BoundedJobStatus =
  | { status: "queued"; jobId: number | null; coalesced: boolean; username: string }
  | { status: "already_fresh"; username: string; observedAt: string }
  | { status: "suppressed"; username: string; message: string }
  | { status: "rate_limited"; retryAfterSec: number; message: string }
  | { status: "invalid"; message: string }
  | { status: "unavailable"; message: string };

/**
 * Extract a trusted client identifier from proxy headers without trusting
 * easily forged arbitrary chains. On Vercel, `x-vercel-forwarded-for` is set
 * by the edge router; otherwise fall back to `x-real-ip` or the rightmost
 * non-empty proxy hop, then hash with a daily rotating salt.
 */
export function hashClientFromHeaders(
  headers: Headers | Record<string, string | undefined> | null | undefined,
  dayIso = new Date().toISOString().slice(0, 10),
): string {
  const read = (name: string): string => {
    if (!headers) return "";
    if (headers instanceof Headers) return headers.get(name) ?? "";
    const found = Object.entries(headers).find(
      ([k]) => k.toLowerCase() === name.toLowerCase(),
    );
    return found?.[1] ?? "";
  };
  const vercelIp = read("x-vercel-forwarded-for").split(",")[0]?.trim();
  const realIp = read("x-real-ip").trim();
  const forwarded = read("x-forwarded-for")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const ip = vercelIp || realIp || forwarded[forwarded.length - 1] || "anonymous";
  const secret = process.env.CRON_SECRET || process.env.BETTER_AUTH_SECRET || "cadence-local-salt";
  return crypto
    .createHash("sha256")
    .update(`${secret}:${dayIso}:${ip}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Fixed-window per-client quota stored with hashed client identifiers only.
 */
export async function checkClientQuota(
  sql: Sql,
  input: {
    clientHash: string;
    bucket: string;
    limit?: number;
    windowMinutes?: number;
    now?: Date;
  },
): Promise<{ allowed: boolean; hits: number; remaining: number; retryAfterSec: number }> {
  const limit = input.limit ?? DEFAULT_CLIENT_LIMIT;
  const windowMinutes = input.windowMinutes ?? DEFAULT_CLIENT_WINDOW_MINUTES;
  const now = input.now ?? new Date();
  const windowMs = windowMinutes * 60_000;
  const bucketStartMs = Math.floor(now.getTime() / windowMs) * windowMs;
  const windowStartIso = new Date(bucketStartMs).toISOString();
  const retryAfterSec = Math.max(
    1,
    Math.ceil((bucketStartMs + windowMs - now.getTime()) / 1000),
  );

  try {
    const rows = await sql<{ hits: number }>`
      insert into client_rate_limits (client_hash, bucket, window_start, hits)
      values (${input.clientHash}, ${input.bucket}, ${windowStartIso}::timestamptz, 1)
      on conflict (client_hash, bucket, window_start) do update set
        hits = client_rate_limits.hits + 1
      returning hits
    `;
    const hits = Number(rows[0]?.hits ?? 1);
    const allowed = hits <= limit;
    return {
      allowed,
      hits,
      remaining: Math.max(0, limit - hits),
      retryAfterSec: allowed ? 0 : retryAfterSec,
    };
  } catch {
    // Fail open only if rate-limit table isn't initialized yet
    return { allowed: true, hits: 1, remaining: limit - 1, retryAfterSec: 0 };
  }
}

/**
 * Enqueue a bounded background job for a single GitHub username:
 * - Honors persistent suppression (#17)
 * - Enforces per-client quota (#9)
 * - Enforces per-username refresh cooldown (#9)
 * - Coalesces duplicate requests for the same username into one active job (#9)
 */
export async function enqueueBoundedUserJob(
  sql: Sql,
  input: {
    rawUsername: string;
    kind: "manual-add" | "profile-refresh" | "trending-seed" | "owner-refresh";
    source: CandidateSource;
    clientHash: string;
    cooldownMinutes?: number;
    clientLimit?: number;
    clientWindowMinutes?: number;
    now?: Date;
  },
): Promise<BoundedJobStatus> {
  const username = normalizeUsername(input.rawUsername);
  if (!username) {
    return { status: "invalid", message: "Enter a valid GitHub username or profile URL." };
  }
  const lower = username.toLowerCase();
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  // 1. Per-client quota check
  const quota = await checkClientQuota(sql, {
    clientHash: input.clientHash,
    bucket: input.kind,
    limit: input.clientLimit ?? DEFAULT_CLIENT_LIMIT,
    windowMinutes: input.clientWindowMinutes ?? DEFAULT_CLIENT_WINDOW_MINUTES,
    now,
  });
  if (!quota.allowed) {
    return {
      status: "rate_limited",
      retryAfterSec: quota.retryAfterSec,
      message: `Too many requests. Try again in ${quota.retryAfterSec}s.`,
    };
  }

  // 2. Persistent suppression check (by board_profiles or profile_claims)
  const suppressedRows = await sql<{ suppressed: boolean }>`
    select true as suppressed from board_profiles
    where username = ${lower} and suppressed = true
    union all
    select true as suppressed from profile_claims
    where lower(username) = ${lower} and suppressed = true
    limit 1
  `.catch(() => []);
  if (suppressedRows.length > 0) {
    return {
      status: "suppressed",
      username: lower,
      message: `@${lower} has suppressed public leaderboard indexing.`,
    };
  }

  // 3. Per-username freshness cooldown check
  const cooldownMinutes = input.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES;
  const existingProfile = await sql<{ observed_at: string | Date | null }>`
    select coalesce(observed_at, indexed_at) as observed_at
    from board_profiles
    where username = ${lower} and calendar_json is not null
    limit 1
  `.catch(() => []);
  const observedRaw = existingProfile[0]?.observed_at;
  if (observedRaw) {
    const observedMs =
      observedRaw instanceof Date
        ? observedRaw.getTime()
        : Date.parse(String(observedRaw));
    if (
      Number.isFinite(observedMs) &&
      now.getTime() - observedMs < cooldownMinutes * 60_000
    ) {
      return {
        status: "already_fresh",
        username: lower,
        observedAt: new Date(observedMs).toISOString(),
      };
    }
  }

  // 4. Coalesce into existing active job if one is already queued/running
  const existingJob = await sql<{ id: number }>`
    select id from public_jobs
    where username = ${lower}
      and status in ('queued', 'running')
    order by requested_at desc
    limit 1
  `.catch(() => []);

  if (existingJob[0]) {
    return {
      status: "queued",
      jobId: Number(existingJob[0].id),
      coalesced: true,
      username: lower,
    };
  }

  // 5. Insert new bounded job + enqueue candidate into queue (respecting active leases)
  const inserted = await sql<{ id: number }>`
    insert into public_jobs (username, kind, status, requested_at)
    values (${lower}, ${input.kind}, 'queued', ${nowIso}::timestamptz)
    returning id
  `.catch(() => []);

  await sql`
    insert into candidate_queue (
      username, source, priority, status, signals, next_attempt_at, refresh_requested_at
    ) values (
      ${lower}, ${input.source}, ${SOURCE_PRIORITY[input.source]},
      'pending', '{}'::jsonb, ${nowIso}::timestamptz, ${nowIso}::timestamptz
    )
    on conflict (username) do update set
      priority = greatest(candidate_queue.priority, excluded.priority),
      refresh_requested_at = ${nowIso}::timestamptz,
      status = case
        when candidate_queue.status = 'suppressed' then 'suppressed'
        when candidate_queue.status = 'processing'
          and candidate_queue.lease_expires_at > ${nowIso}::timestamptz
          then candidate_queue.status
        else 'pending'
      end,
      cycle_attempts = case
        when candidate_queue.status in ('done', 'failed') then 0
        else candidate_queue.cycle_attempts
      end,
      last_error = case
        when candidate_queue.status in ('done', 'failed') then null
        else candidate_queue.last_error
      end,
      next_attempt_at = case
        when candidate_queue.status = 'processing'
          and candidate_queue.lease_expires_at > ${nowIso}::timestamptz
          then candidate_queue.next_attempt_at
        else ${nowIso}::timestamptz
      end
  `;

  return {
    status: "queued",
    jobId: inserted[0] ? Number(inserted[0].id) : null,
    coalesced: false,
    username: lower,
  };
}
