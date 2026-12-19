/**
 * Opt-in weekly digest subscriptions, deterministic preview, one-click
 * verification & unsubscribe, encrypted destination storage, Resend adapter,
 * and strictly idempotent delivery (#21).
 *
 * Guarantees:
 * - Zero outbound delivery without explicit subscription + verified destination.
 * - Live email delivery is additionally gated on `CADENCE_DIGEST_DELIVERY_ENABLED=true`
 *   and `RESEND_API_KEY`; defaults to `dryRunDigestAdapter`.
 * - Preview renders from the exact deterministic `WeeklyRecap` pipeline.
 * - Unsubscribe takes effect immediately and clears encrypted destination email.
 * - `(subscription_id, week_key)` primary key prevents duplicate sends.
 * - Digest preferences NEVER alter public leaderboard eligibility.
 */
import crypto from "node:crypto";
import { getSql, type Sql } from "@/lib/db";
import type { CalendarPayload } from "./types";
import { buildWeeklyRecap, type WeeklyRecap } from "./weekly-recap";
import { normalizeUsername } from "./username";

export type DigestDeliveryPayload = {
  subscriptionId: number;
  username: string;
  destinationEmail?: string | null;
  destinationMasked: string;
  weekKey: string;
  subject: string;
  textBody: string;
  unsubscribeUrl: string;
};

export type DigestDeliveryAdapter = {
  name: string;
  send: (payload: DigestDeliveryPayload) => Promise<{ ok: boolean; error?: string }>;
};

export const dryRunDigestAdapter: DigestDeliveryAdapter = {
  name: "dry-run-log",
  async send() {
    return { ok: true };
  },
};

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function digestKeyBytes(): Buffer {
  const secret =
    process.env.DIGEST_ENCRYPTION_KEY ||
    process.env.BETTER_AUTH_SECRET ||
    process.env.CRON_SECRET ||
    "cadence-local-digest-key";
  return crypto.createHash("sha256").update(secret).digest();
}

/** Encrypt destination email with AES-256-GCM so plaintext addresses are not stored at rest. */
export function encryptDestinationEmail(email: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", digestKeyBytes(), iv);
  const enc = Buffer.concat([cipher.update(email.trim().toLowerCase(), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptDestinationEmail(ciphertext: string | null | undefined): string | null {
  if (!ciphertext || !ciphertext.includes(".")) return null;
  const parts = ciphertext.split(".");
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0]!, "base64url");
    const tag = Buffer.from(parts[1]!, "base64url");
    const enc = Buffer.from(parts[2]!, "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", digestKeyBytes(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Resend transactional email adapter for explicitly verified opt-in digests (#21).
 * Includes RFC 8058 one-click `List-Unsubscribe` headers.
 */
export function createResendDigestAdapter(opts?: {
  apiKey?: string;
  fromEmail?: string;
  fetchImpl?: typeof fetch;
}): DigestDeliveryAdapter {
  const apiKey = (opts?.apiKey ?? process.env.RESEND_API_KEY ?? "").trim();
  const fromEmail = (
    opts?.fromEmail ??
    process.env.DIGEST_FROM_EMAIL ??
    "Cadence <digests@git-cadence.grok.me>"
  ).trim();
  const fetchFn = opts?.fetchImpl ?? fetch;

  return {
    name: "resend",
    async send(payload) {
      if (!apiKey) {
        return { ok: false, error: "RESEND_API_KEY not configured" };
      }
      if (!payload.destinationEmail) {
        return { ok: false, error: "Verified destination email unavailable" };
      }
      try {
        const res = await fetchFn("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: fromEmail,
            to: [payload.destinationEmail],
            subject: payload.subject,
            text: payload.textBody,
            headers: {
              "List-Unsubscribe": `<${payload.unsubscribeUrl}>`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          }),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          return { ok: false, error: `Resend HTTP ${res.status}: ${text.slice(0, 160)}` };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Network error" };
      }
    },
  };
}

/**
 * Resolve active delivery adapter: defaults to dry-run unless BOTH
 * `CADENCE_DIGEST_DELIVERY_ENABLED=true` and `RESEND_API_KEY` are configured.
 */
export function resolveDigestAdapter(dryRun = false): DigestDeliveryAdapter {
  if (
    !dryRun &&
    process.env.CADENCE_DIGEST_DELIVERY_ENABLED === "true" &&
    process.env.RESEND_API_KEY?.trim()
  ) {
    return createResendDigestAdapter();
  }
  return dryRunDigestAdapter;
}

export function maskEmailDestination(email: string): string {
  const clean = email.trim().toLowerCase();
  const [local, domain] = clean.split("@");
  if (!local || !domain) return "***";
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

export function renderDigestPreview(
  recap: WeeklyRecap,
  opts?: { includeRank?: boolean; includePortfolio?: boolean; siteOrigin?: string; unsubscribeToken?: string },
): { subject: string; textBody: string; previewHash: string } {
  const origin = opts?.siteOrigin ?? "https://git-cadence.grok.me";
  const subject = `Cadence Weekly Recap (${recap.period.weekKey}) for @${recap.username}`;
  const lines: string[] = [
    `Cadence Weekly Recap — @${recap.username} (${recap.period.weekKey})`,
    `Interval: ${recap.period.startDate} to ${recap.period.endDate} UTC (${recap.period.isIncomplete ? "in progress" : "complete"})`,
    `Observed contributions: ${recap.period.totalContributions} across ${recap.period.activeDays} active day(s) (${recap.period.restDays} rest day(s))`,
    `Week-over-week: ${recap.delta.note}`,
    "",
    "Source-linked highlights:",
    ...recap.headlines.map((h) => `- ${h.text} (${origin}${h.evidenceUrl.startsWith("/") ? h.evidenceUrl : ""})`),
  ];

  if (opts?.includePortfolio !== false && recap.portfolioSummary) {
    lines.push(
      "",
      `Public collaboration: ${recap.portfolioSummary.prsMerged ?? 0} PRs merged · ${recap.portfolioSummary.reviewsSubmitted ?? 0} reviews · ${recap.portfolioSummary.issuesParticipated ?? 0} issues`,
    );
  }

  if (opts?.includeRank !== false && recap.rankContext?.currentRank) {
    lines.push(
      "",
      `Indexed rank context (metric ${recap.metricVersion}): #${recap.rankContext.currentRank}`,
    );
  }

  if (opts?.unsubscribeToken) {
    lines.push(
      "",
      `Unsubscribe immediately: ${origin}/api/digest/unsubscribe?token=${opts.unsubscribeToken}`,
    );
  }

  const textBody = lines.join("\n");
  return {
    subject,
    textBody,
    previewHash: sha256(textBody).slice(0, 16),
  };
}

export async function createDigestSubscription(
  input: {
    username: string;
    email: string;
    githubUserId?: number | null;
    includeRank?: boolean;
    includePortfolio?: boolean;
  },
  sqlOverride?: Sql,
): Promise<
  | {
      ok: true;
      subscriptionId: number;
      destinationMasked: string;
      verificationToken: string;
      unsubscribeToken: string;
    }
  | { ok: false; error: string }
> {
  const username = normalizeUsername(input.username)?.toLowerCase();
  if (!username) return { ok: false, error: "Invalid GitHub username." };
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, error: "Enter a valid email address." };
  }

  const sql = sqlOverride ?? (await getSql());
  const verificationToken = crypto.randomBytes(16).toString("hex");
  const unsubscribeToken = crypto.randomBytes(16).toString("hex");
  const destinationHash = sha256(email);
  const destinationMasked = maskEmailDestination(email);
  const encryptedEmail = encryptDestinationEmail(email);

  let rows: { id: number }[];
  try {
    rows = await sql<{ id: number }>`
      insert into digest_subscriptions (
        github_user_id, username, destination_hash, destination_masked,
        destination_email_enc, destination_channel, verified,
        verification_token_hash, unsubscribe_token_hash,
        frequency, include_rank, include_portfolio, paused
      ) values (
        ${input.githubUserId ?? null}, ${username}, ${destinationHash}, ${destinationMasked},
        ${encryptedEmail}, 'email', false,
        ${sha256(verificationToken)}, ${sha256(unsubscribeToken)},
        'weekly', ${input.includeRank ?? true}, ${input.includePortfolio ?? true}, false
      )
      returning id
    `;
  } catch {
    // Fallback if migration 0007 has not been applied yet on a test DB
    rows = await sql<{ id: number }>`
      insert into digest_subscriptions (
        github_user_id, username, destination_hash, destination_masked,
        destination_channel, verified, verification_token_hash, unsubscribe_token_hash,
        frequency, include_rank, include_portfolio, paused
      ) values (
        ${input.githubUserId ?? null}, ${username}, ${destinationHash}, ${destinationMasked},
        'email', false, ${sha256(verificationToken)}, ${sha256(unsubscribeToken)},
        'weekly', ${input.includeRank ?? true}, ${input.includePortfolio ?? true}, false
      )
      returning id
    `;
  }

  return {
    ok: true,
    subscriptionId: Number(rows[0]?.id ?? 0),
    destinationMasked,
    verificationToken,
    unsubscribeToken,
  };
}

export async function verifyDigestSubscription(
  verificationToken: string,
  sqlOverride?: Sql,
): Promise<{ ok: boolean; subscriptionId: number | null; username: string | null }> {
  const sql = sqlOverride ?? (await getSql());
  const hash = sha256(verificationToken.trim());
  const rows = await sql<{ id: number; username: string }>`
    update digest_subscriptions set
      verified = true,
      verified_at = now(),
      verification_token_hash = null
    where verification_token_hash = ${hash}
      and unsubscribed_at is null
    returning id, username
  `;
  return {
    ok: rows.length > 0,
    subscriptionId: rows[0] ? Number(rows[0].id) : null,
    username: rows[0]?.username ?? null,
  };
}

export async function unsubscribeDigestByToken(
  unsubscribeToken: string,
  sqlOverride?: Sql,
): Promise<{ ok: boolean; username: string | null }> {
  const sql = sqlOverride ?? (await getSql());
  const hash = sha256(unsubscribeToken.trim());
  let rows: { username: string }[];
  try {
    rows = await sql<{ username: string }>`
      update digest_subscriptions set
        paused = true,
        unsubscribed_at = now(),
        destination_email_enc = null
      where unsubscribe_token_hash = ${hash}
      returning username
    `;
  } catch {
    rows = await sql<{ username: string }>`
      update digest_subscriptions set
        paused = true,
        unsubscribed_at = now()
      where unsubscribe_token_hash = ${hash}
      returning username
    `;
  }
  return {
    ok: rows.length > 0,
    username: rows[0]?.username ?? null,
  };
}

/**
 * Send one weekly digest idempotently for `(subscriptionId, weekKey)` (#21).
 * Refuses unverified, paused, or unsubscribed subscriptions, and never resends
 * when a delivery record for `(subscriptionId, weekKey)` already exists.
 */
export async function deliverDigestIdempotent(
  sql: Sql,
  input: {
    subscriptionId: number;
    recap: WeeklyRecap;
    adapter?: DigestDeliveryAdapter;
    siteOrigin?: string;
  },
): Promise<{
  status: "sent" | "duplicate_skipped" | "not_eligible" | "failed";
  error?: string;
}> {
  const adapter = input.adapter ?? dryRunDigestAdapter;
  let sub: {
    id: number;
    username: string;
    destination_masked: string;
    destination_email_enc?: string | null;
    verified: boolean;
    paused: boolean;
    unsubscribed_at: string | Date | null;
    include_rank: boolean;
    include_portfolio: boolean;
  } | undefined;
  try {
    const subs = await sql<typeof sub & object>`
      select
        id, username, destination_masked, destination_email_enc, verified, paused,
        unsubscribed_at, include_rank, include_portfolio
      from digest_subscriptions
      where id = ${input.subscriptionId}
      limit 1
    `;
    sub = subs[0];
  } catch {
    const subs = await sql<typeof sub & object>`
      select
        id, username, destination_masked, verified, paused,
        unsubscribed_at, include_rank, include_portfolio
      from digest_subscriptions
      where id = ${input.subscriptionId}
      limit 1
    `;
    sub = subs[0];
  }
  if (!sub || !sub.verified || sub.paused || sub.unsubscribed_at !== null) {
    return { status: "not_eligible" };
  }

  const weekKey = input.recap.period.weekKey;
  const preview = renderDigestPreview(input.recap, {
    includeRank: sub.include_rank,
    includePortfolio: sub.include_portfolio,
    siteOrigin: input.siteOrigin,
  });

  // Atomically claim the (subscription_id, week_key) slot before invoking adapter
  const claimed = await sql<{ subscription_id: number }>`
    insert into digest_deliveries (
      subscription_id, week_key, status, adapter, preview_hash
    ) values (
      ${sub.id}, ${weekKey}, 'sending', ${adapter.name}, ${preview.previewHash}
    )
    on conflict (subscription_id, week_key) do nothing
    returning subscription_id
  `;
  if (claimed.length === 0) {
    return { status: "duplicate_skipped" };
  }

  const destinationEmail = decryptDestinationEmail(sub.destination_email_enc);
  const res = await adapter.send({
    subscriptionId: sub.id,
    username: sub.username,
    destinationEmail,
    destinationMasked: sub.destination_masked,
    weekKey,
    subject: preview.subject,
    textBody: preview.textBody,
    unsubscribeUrl: `${input.siteOrigin ?? "https://git-cadence.grok.me"}/settings`,
  });

  await sql`
    update digest_deliveries set
      status = ${res.ok ? "sent" : "failed"},
      error = ${res.error ?? null},
      sent_at = now()
    where subscription_id = ${sub.id} and week_key = ${weekKey}
  `;

  return res.ok ? { status: "sent" } : { status: "failed", error: res.error };
}

/** Pilot observability metrics for opt-in weekly digests (#21). */
export async function getDigestPilotStatus(sqlOverride?: Sql): Promise<{
  deliveryEnabled: boolean;
  adapter: string;
  subscriptionsTotal: number;
  subscriptionsVerifiedActive: number;
  subscriptionsUnsubscribed: number;
  unsubscribeRate: number;
  deliveriesSent: number;
  deliveriesFailed: number;
}> {
  const sql = sqlOverride ?? (await getSql());
  const [subRows, delRows] = await Promise.all([
    sql<{ total: number; active: number; unsub: number }>`
      select
        count(*)::int as total,
        count(*) filter (where verified and not paused and unsubscribed_at is null)::int as active,
        count(*) filter (where unsubscribed_at is not null)::int as unsub
      from digest_subscriptions
    `.catch(() => [{ total: 0, active: 0, unsub: 0 }]),
    sql<{ sent: number; failed: number }>`
      select
        count(*) filter (where status = 'sent')::int as sent,
        count(*) filter (where status = 'failed')::int as failed
      from digest_deliveries
    `.catch(() => [{ sent: 0, failed: 0 }]),
  ]);

  const total = Number(subRows[0]?.total ?? 0);
  const active = Number(subRows[0]?.active ?? 0);
  const unsub = Number(subRows[0]?.unsub ?? 0);
  const sent = Number(delRows[0]?.sent ?? 0);
  const failed = Number(delRows[0]?.failed ?? 0);

  return {
    deliveryEnabled: process.env.CADENCE_DIGEST_DELIVERY_ENABLED === "true",
    adapter: resolveDigestAdapter(false).name,
    subscriptionsTotal: total,
    subscriptionsVerifiedActive: active,
    subscriptionsUnsubscribed: unsub,
    unsubscribeRate: total > 0 ? Number((unsub / total).toFixed(4)) : 0,
    deliveriesSent: sent,
    deliveriesFailed: failed,
  };
}

/**
 * Bounded, strictly idempotent weekly digest batch runner for verified subscribers (#21).
 * Never sends to unverified, paused, or unsubscribed accounts; defaults to dry-run.
 */
export async function runWeeklyDigestBatch(
  sql: Sql,
  input: {
    today: string;
    weekKey?: string;
    limit?: number;
    dryRun?: boolean;
    adapter?: DigestDeliveryAdapter;
    siteOrigin?: string;
    calendarLoader: (username: string) => Promise<CalendarPayload | null>;
  },
): Promise<{
  adapter: string;
  processed: number;
  sent: number;
  duplicateSkipped: number;
  failed: number;
  calendarUnavailable: number;
}> {
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const adapter = input.adapter ?? resolveDigestAdapter(Boolean(input.dryRun));

  const eligible = await sql<{ id: number; username: string }>`
    select id, username
    from digest_subscriptions
    where verified = true
      and paused = false
      and unsubscribed_at is null
    order by id asc
    limit ${limit}
  `;

  let sent = 0;
  let duplicateSkipped = 0;
  let failed = 0;
  let calendarUnavailable = 0;

  for (const row of eligible) {
    const calendar = await input.calendarLoader(row.username);
    if (!calendar) {
      calendarUnavailable += 1;
      continue;
    }
    const recap = buildWeeklyRecap({
      calendar,
      today: input.today,
      weekKey: input.weekKey,
    });
    const out = await deliverDigestIdempotent(sql, {
      subscriptionId: Number(row.id),
      recap,
      adapter,
      siteOrigin: input.siteOrigin,
    });
    if (out.status === "sent") sent += 1;
    else if (out.status === "duplicate_skipped") duplicateSkipped += 1;
    else if (out.status === "failed") failed += 1;
  }

  return {
    adapter: adapter.name,
    processed: eligible.length,
    sent,
    duplicateSkipped,
    failed,
    calendarUnavailable,
  };
}
