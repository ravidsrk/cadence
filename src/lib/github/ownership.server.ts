/**
 * Profile ownership verification, correction requests, and persistent
 * suppression (#17).
 *
 * Checks ownership server-side against immutable GitHub `databaseId` (survives
 * username renames!), supports public bio / Gist challenge verification (and
 * integrates with the existing auth foundation without creating a separate auth
 * stack), persists suppression across ALL write paths and rediscovery, and
 * invalidates public embed/calendar caches immediately.
 */
import crypto from "node:crypto";
import { getSql, invalidateBoardCache, type Sql } from "@/lib/db";
import { fetchGithubUserIdentity, invalidateProfileCaches } from "./fetch.server";
import { ensureIndexerSchema } from "./indexer.server";
import { enqueueBoundedUserJob } from "./jobs.server";
import { normalizeUsername } from "./username";

const CHALLENGE_TTL_MS = 30 * 60_000;

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function ownerSessionSecret(): string {
  return (
    process.env.BETTER_AUTH_SECRET ||
    process.env.CRON_SECRET ||
    "cadence-owner-verify-local-secret"
  );
}

/** Mint a signed short-lived proof token after server-side GitHub identity verification. */
export function signOwnershipProof(payload: {
  githubUserId: number;
  username: string;
  expMs: number;
}): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", ownerSessionSecret())
    .update(body)
    .digest("base64url");
  return `${body}.${sig}`;
}

export function verifyOwnershipProof(
  token: string,
  nowMs = Date.now(),
): { githubUserId: number; username: string } | null {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = crypto
    .createHmac("sha256", ownerSessionSecret())
    .update(body)
    .digest("base64url");
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
      githubUserId?: number;
      username?: string;
      expMs?: number;
    };
    if (
      typeof parsed.githubUserId !== "number" ||
      typeof parsed.username !== "string" ||
      typeof parsed.expMs !== "number" ||
      parsed.expMs <= nowMs
    ) {
      return null;
    }
    return { githubUserId: parsed.githubUserId, username: parsed.username };
  } catch {
    return null;
  }
}

/** Check whether a username or immutable GitHub user ID is suppressed across all surfaces (#17). */
export async function isProfileSuppressed(
  username: string,
  sqlOverride?: Sql,
  githubUserId?: number | null,
): Promise<boolean> {
  const clean = normalizeUsername(username);
  if (!clean) return false;
  const lower = clean.toLowerCase();
  try {
    const sql = sqlOverride ?? (await getSql());
    const rows = await sql<{ ok: boolean }>`
      select true as ok from board_profiles
      where suppressed = true
        and (
          username = ${lower}
          or (${githubUserId ?? null}::bigint is not null and github_user_id = ${githubUserId ?? null}::bigint)
        )
      union all
      select true as ok from profile_claims
      where suppressed = true
        and (
          lower(username) = ${lower}
          or (${githubUserId ?? null}::bigint is not null and github_user_id = ${githubUserId ?? null}::bigint)
        )
      limit 1
    `;
    return rows.length > 0;
  } catch {
    return false;
  }
}

/**
 * Step 1 of ownership verification: issue a short-lived challenge code bound to
 * the account's immutable GitHub numeric `databaseId`.
 */
export async function createOwnershipChallenge(
  rawUsername: string,
  opts?: {
    sql?: Sql;
    identityFetcher?: typeof fetchGithubUserIdentity;
    now?: Date;
  },
): Promise<
  | {
      ok: true;
      username: string;
      githubUserId: number;
      challengeCode: string;
      expiresAt: string;
      instructions: string;
    }
  | { ok: false; error: string }
> {
  const username = normalizeUsername(rawUsername);
  if (!username) return { ok: false, error: "Enter a valid GitHub username." };
  const fetcher = opts?.identityFetcher ?? fetchGithubUserIdentity;
  const identity = await fetcher(username);
  if (!identity) {
    return { ok: false, error: `Could not verify public GitHub user @${username}.` };
  }
  if (identity.type.toLowerCase() !== "user") {
    return {
      ok: false,
      error: "Ownership verification is available for individual GitHub user accounts.",
    };
  }

  const sql = opts?.sql ?? (await getSql());
  await ensureIndexerSchema(sql);
  const now = opts?.now ?? new Date();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
  const nonce = crypto.randomBytes(8).toString("hex");
  const challengeCode = `cadence-verify-${nonce}`;
  const tokenHash = sha256(`${identity.githubUserId}:${challengeCode}`);

  await sql`
    insert into ownership_challenges (
      token_hash, username, github_user_id, challenge_code, expires_at, created_at
    ) values (
      ${tokenHash}, ${identity.login.toLowerCase()}, ${identity.githubUserId},
      ${challengeCode}, ${expiresAt}::timestamptz, ${now.toISOString()}::timestamptz
    )
    on conflict (token_hash) do nothing
  `;

  return {
    ok: true,
    username: identity.login,
    githubUserId: identity.githubUserId,
    challengeCode,
    expiresAt,
    instructions: `Temporarily add "${challengeCode}" to your GitHub profile bio (or a public Gist description) and click Verify. You can remove it immediately after verification.`,
  };
}

/**
 * Step 2: verify the challenge code against the live public GitHub bio (or
 * public Gist) AND match immutable `githubUserId` server-side.
 */
export async function completeOwnershipChallenge(
  input: {
    username: string;
    challengeCode: string;
    gistUrl?: string;
  },
  opts?: {
    sql?: Sql;
    identityFetcher?: typeof fetchGithubUserIdentity;
    gistTextFetcher?: (url: string, expectedLogin: string) => Promise<string | null>;
    now?: Date;
  },
): Promise<
  | {
      ok: true;
      githubUserId: number;
      username: string;
      proofToken: string;
      suppressed: boolean;
    }
  | { ok: false; error: string }
> {
  const username = normalizeUsername(input.username);
  if (!username) return { ok: false, error: "Invalid username." };
  const code = input.challengeCode.trim();
  if (!/^cadence-verify-[a-f0-9]{16}$/.test(code)) {
    return { ok: false, error: "Invalid challenge code format." };
  }

  const fetcher = opts?.identityFetcher ?? fetchGithubUserIdentity;
  const identity = await fetcher(username);
  if (!identity) {
    return { ok: false, error: `GitHub user @${username} could not be fetched.` };
  }

  const sql = opts?.sql ?? (await getSql());
  await ensureIndexerSchema(sql);
  const now = opts?.now ?? new Date();
  const tokenHash = sha256(`${identity.githubUserId}:${code}`);

  const rows = await sql<{
    github_user_id: number;
    expires_at: string | Date;
    consumed_at: string | Date | null;
  }>`
    select github_user_id, expires_at, consumed_at
    from ownership_challenges
    where token_hash = ${tokenHash}
      and github_user_id = ${identity.githubUserId}
    limit 1
  `;
  const row = rows[0];
  if (!row) {
    return { ok: false, error: "No matching verification challenge found for this GitHub ID." };
  }
  const expiresMs =
    row.expires_at instanceof Date
      ? row.expires_at.getTime()
      : Date.parse(String(row.expires_at));
  if (expiresMs <= now.getTime()) {
    return { ok: false, error: "Challenge expired. Start a new verification challenge." };
  }

  let matched = Boolean(identity.bio && identity.bio.includes(code));
  let verifiedVia = "github-bio";

  if (!matched && input.gistUrl) {
    const gistFetcher =
      opts?.gistTextFetcher ??
      (async (url: string, expectedLogin: string) => {
        const m = url
          .trim()
          .match(/^https:\/\/gist\.github\.com\/([a-zA-Z0-9-]+)\/([a-f0-9]+)$/i);
        if (!m || m[1]!.toLowerCase() !== expectedLogin.toLowerCase()) return null;
        const res = await fetch(`https://api.github.com/gists/${m[2]}`, {
          headers: { Accept: "application/vnd.github+json", "User-Agent": "CadenceVerify/1.0" },
          signal: AbortSignal.timeout(8_000),
        }).catch(() => null);
        if (!res?.ok) return null;
        const json = (await res.json()) as {
          owner?: { id?: number; login?: string };
          description?: string;
          files?: Record<string, { content?: string }>;
        };
        if (json.owner?.id !== identity.githubUserId) return null;
        const parts = [
          json.description ?? "",
          ...Object.values(json.files ?? {}).map((f) => f.content ?? ""),
        ];
        return parts.join("\n");
      });
    const text = await gistFetcher(input.gistUrl, identity.login);
    if (text && text.includes(code)) {
      matched = true;
      verifiedVia = "github-gist";
    }
  }

  if (!matched) {
    return {
      ok: false,
      error: `Challenge code "${code}" was not found in @${identity.login}'s public GitHub bio or owned Gist.`,
    };
  }

  await sql`
    update ownership_challenges
    set consumed_at = ${now.toISOString()}::timestamptz
    where token_hash = ${tokenHash}
  `;

  const claimRows = await sql<{ suppressed: boolean }>`
    insert into profile_claims (
      github_user_id, username, verified_via, verified_at, updated_at
    ) values (
      ${identity.githubUserId}, ${identity.login.toLowerCase()}, ${verifiedVia},
      ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz
    )
    on conflict (github_user_id) do update set
      username = excluded.username,
      verified_via = excluded.verified_via,
      verified_at = excluded.verified_at,
      updated_at = excluded.updated_at
    returning suppressed
  `;

  const proofToken = signOwnershipProof({
    githubUserId: identity.githubUserId,
    username: identity.login.toLowerCase(),
    expMs: now.getTime() + 2 * 60 * 60_000,
  });

  return {
    ok: true,
    githubUserId: identity.githubUserId,
    username: identity.login,
    proofToken,
    suppressed: Boolean(claimRows[0]?.suppressed),
  };
}

/**
 * Verified owner action: suppress or unsuppress indexing (#17).
 * Persists suppression on immutable `github_user_id` AND login, marks the queue
 * row `suppressed`, writes an audit log entry, and invalidates public caches.
 */
export async function setProfileSuppression(
  input: {
    proofToken: string;
    targetUsername: string;
    suppressed: boolean;
    reason?: string;
  },
  opts?: { sql?: Sql; now?: Date },
): Promise<{ ok: true; suppressed: boolean; username: string } | { ok: false; error: string }> {
  const now = opts?.now ?? new Date();
  const proof = verifyOwnershipProof(input.proofToken, now.getTime());
  if (!proof) {
    return { ok: false, error: "Ownership verification expired or invalid. Verify again." };
  }
  const target = normalizeUsername(input.targetUsername)?.toLowerCase();
  if (!target || target !== proof.username.toLowerCase()) {
    return { ok: false, error: "Cannot change suppression settings for another user." };
  }

  const sql = opts?.sql ?? (await getSql());
  await ensureIndexerSchema(sql);
  const nowIso = now.toISOString();
  const reason = input.reason?.trim().slice(0, 240) || "owner-request";

  await sql.transaction(async (tx) => {
    await tx`
      insert into profile_claims (
        github_user_id, username, verified_via, verified_at,
        suppressed, suppressed_at, suppression_reason, updated_at
      ) values (
        ${proof.githubUserId}, ${target}, 'verified-session', ${nowIso}::timestamptz,
        ${input.suppressed}, ${input.suppressed ? nowIso : null}::timestamptz,
        ${input.suppressed ? reason : null}, ${nowIso}::timestamptz
      )
      on conflict (github_user_id) do update set
        username = excluded.username,
        suppressed = excluded.suppressed,
        suppressed_at = excluded.suppressed_at,
        suppression_reason = excluded.suppression_reason,
        updated_at = excluded.updated_at
    `;

    // Update any existing board_profiles row matching either immutable ID or login (handles renames!)
    await tx`
      update board_profiles set
        suppressed = ${input.suppressed},
        suppressed_at = ${input.suppressed ? nowIso : null}::timestamptz,
        suppression_reason = ${input.suppressed ? reason : null},
        eligibility_state = case
          when ${input.suppressed} then 'suppressed'
          else 'eligible'
        end,
        github_user_id = coalesce(github_user_id, ${proof.githubUserId})
      where username = ${target} or github_user_id = ${proof.githubUserId}
    `;

    // Update candidate_queue so rediscovery NEVER re-indexes a suppressed user (#17)
    if (input.suppressed) {
      await tx`
        insert into candidate_queue (
          username, source, priority, status, terminal_reason, github_user_id, processed_at
        ) values (
          ${target}, 'manual', 0, 'suppressed', 'owner-suppressed',
          ${proof.githubUserId}, ${nowIso}::timestamptz
        )
        on conflict (username) do update set
          status = 'suppressed',
          terminal_reason = 'owner-suppressed',
          lease_owner = null,
          lease_expires_at = null,
          github_user_id = coalesce(excluded.github_user_id, candidate_queue.github_user_id),
          processed_at = ${nowIso}::timestamptz
      `;
    } else {
      await tx`
        update candidate_queue set
          status = 'pending',
          terminal_reason = null,
          cycle_attempts = 0,
          next_attempt_at = ${nowIso}::timestamptz
        where (username = ${target} or github_user_id = ${proof.githubUserId})
          and status = 'suppressed'
      `;
    }

    await tx`
      insert into eligibility_audit_log (
        username, github_user_id, previous_state, next_state, actor, reason, created_at
      ) values (
        ${target}, ${proof.githubUserId},
        ${input.suppressed ? "eligible" : "suppressed"},
        ${input.suppressed ? "suppressed" : "eligible"},
        ${`owner:${proof.githubUserId}`},
        ${reason},
        ${nowIso}::timestamptz
      )
    `.catch(() => {});
  });

  invalidateProfileCaches(target);
  invalidateBoardCache(sql);
  return { ok: true, suppressed: input.suppressed, username: target };
}

/**
 * Verified owner action: submit an automation appeal or data correction request (#15, #17).
 */
export async function submitCorrectionRequest(
  input: {
    proofToken: string;
    targetUsername: string;
    kind: "automation_appeal" | "language_cohort" | "stale_data" | "other";
    details: string;
  },
  opts?: { sql?: Sql; now?: Date },
): Promise<{ ok: true; requestId: number } | { ok: false; error: string }> {
  const now = opts?.now ?? new Date();
  const proof = verifyOwnershipProof(input.proofToken, now.getTime());
  if (!proof) {
    return { ok: false, error: "Ownership verification expired or invalid." };
  }
  const target = normalizeUsername(input.targetUsername)?.toLowerCase();
  if (!target || target !== proof.username.toLowerCase()) {
    return { ok: false, error: "Cannot submit corrections for another user." };
  }
  const details = input.details.trim().slice(0, 1000);
  if (details.length < 5) {
    return { ok: false, error: "Please include brief details for your correction request." };
  }
  const sql = opts?.sql ?? (await getSql());
  await ensureIndexerSchema(sql);
  const rows = await sql<{ id: number }>`
    insert into correction_requests (
      github_user_id, username, kind, details, status, created_at
    ) values (
      ${proof.githubUserId}, ${target}, ${input.kind}, ${details},
      'open', ${now.toISOString()}::timestamptz
    )
    returning id
  `;
  return { ok: true, requestId: Number(rows[0]?.id ?? 0) };
}

/** Verified owner action: request a bounded refresh with cooldown (#17). */
export async function requestOwnerRefresh(
  input: {
    proofToken: string;
    targetUsername: string;
    clientHash: string;
  },
  opts?: { sql?: Sql; now?: Date },
) {
  const now = opts?.now ?? new Date();
  const proof = verifyOwnershipProof(input.proofToken, now.getTime());
  if (!proof) {
    return { ok: false as const, error: "Ownership verification expired or invalid." };
  }
  const target = normalizeUsername(input.targetUsername)?.toLowerCase();
  if (!target || target !== proof.username.toLowerCase()) {
    return { ok: false as const, error: "Cannot request refresh for another user." };
  }
  const sql = opts?.sql ?? (await getSql());
  await ensureIndexerSchema(sql);
  const job = await enqueueBoundedUserJob(sql, {
    rawUsername: target,
    kind: "owner-refresh",
    source: "refresh",
    clientHash: input.clientHash,
    cooldownMinutes: 15,
    now,
  });
  return { ok: true as const, job };
}

/** Operator override for eligibility review (#15). */
export async function applyOperatorEligibilityOverride(
  sql: Sql,
  input: {
    username: string;
    override: "human_reviewed" | "excluded_reviewed" | null;
    actor: string;
    reason: string;
  },
): Promise<boolean> {
  const lower = input.username.trim().toLowerCase();
  const nextState =
    input.override === "human_reviewed"
      ? "human_reviewed"
      : input.override === "excluded_reviewed"
        ? "excluded_reviewed"
        : "eligible";
  const isBot = input.override === "excluded_reviewed";
  const updated = await sql<{ username: string; eligibility_state: string }>`
    update board_profiles set
      eligibility_override = ${input.override},
      eligibility_state = case when suppressed then 'suppressed' else ${nextState} end,
      eligibility_reviewed_at = now(),
      is_bot = ${isBot}
    where username = ${lower}
    returning username, eligibility_state
  `;
  if (updated.length === 0) return false;
  await sql`
    insert into eligibility_audit_log (
      username, next_state, actor, reason, created_at
    ) values (
      ${lower}, ${nextState}, ${input.actor}, ${input.reason}, now()
    )
  `.catch(() => {});
  return true;
}
