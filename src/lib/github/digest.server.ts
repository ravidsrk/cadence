/**
 * Opt-in weekly digest subscriptions, deterministic preview, one-click
 * unsubscribe, and strictly idempotent delivery (#21).
 *
 * Guarantees:
 * - Zero outbound delivery without explicit subscription + verified destination.
 * - Preview renders from the exact deterministic `WeeklyRecap` pipeline.
 * - Unsubscribe takes effect immediately before the next send.
 * - `(subscription_id, week_key)` primary key prevents duplicate sends.
 * - Digest preferences NEVER alter public leaderboard eligibility.
 */
import crypto from "node:crypto";
import { getSql, type Sql } from "@/lib/db";
import type { WeeklyRecap } from "./weekly-recap";
import { normalizeUsername } from "./username";

export type DigestDeliveryPayload = {
  subscriptionId: number;
  username: string;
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

  const rows = await sql<{ id: number }>`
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
): Promise<{ ok: boolean; subscriptionId: number | null }> {
  const sql = sqlOverride ?? (await getSql());
  const hash = sha256(verificationToken.trim());
  const rows = await sql<{ id: number }>`
    update digest_subscriptions set
      verified = true,
      verified_at = now(),
      verification_token_hash = null
    where verification_token_hash = ${hash}
      and unsubscribed_at is null
    returning id
  `;
  return {
    ok: rows.length > 0,
    subscriptionId: rows[0] ? Number(rows[0].id) : null,
  };
}

export async function unsubscribeDigestByToken(
  unsubscribeToken: string,
  sqlOverride?: Sql,
): Promise<{ ok: boolean; username: string | null }> {
  const sql = sqlOverride ?? (await getSql());
  const hash = sha256(unsubscribeToken.trim());
  const rows = await sql<{ username: string }>`
    update digest_subscriptions set
      paused = true,
      unsubscribed_at = now()
    where unsubscribe_token_hash = ${hash}
    returning username
  `;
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
  const subs = await sql<{
    id: number;
    username: string;
    destination_masked: string;
    verified: boolean;
    paused: boolean;
    unsubscribed_at: string | Date | null;
    include_rank: boolean;
    include_portfolio: boolean;
  }>`
    select
      id, username, destination_masked, verified, paused, unsubscribed_at,
      include_rank, include_portfolio
    from digest_subscriptions
    where id = ${input.subscriptionId}
    limit 1
  `;
  const sub = subs[0];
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

  const res = await adapter.send({
    subscriptionId: sub.id,
    username: sub.username,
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
