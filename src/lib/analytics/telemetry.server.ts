/**
 * Server-side privacy-aware funnel baseline, voluntary feedback intake, &
 * index-health reporting (#24, #25).
 */
import crypto from "node:crypto";
import { getSql, type Sql } from "@/lib/db";
import { getIndexerStatus } from "@/lib/github/indexer.server";
import {
  isAllowedEventName,
  sanitizeTelemetryMetadata,
  sanitizeTelemetryRoute,
  type TelemetryEventName,
} from "./events";

export const TELEMETRY_RETENTION_DAYS = 90;

export const ALLOWED_ROLE_BANDS = [
  "single-repo-maintainer",
  "multi-repo-maintainer",
  "reviewer-heavy",
  "individual-engineer",
  "community-organizer",
  "unspecified",
] as const;

export const ALLOWED_FEEDBACK_THEMES = [
  "card_reliability",
  "private_count_confusion",
  "review_recognition",
  "streak_pressure",
  "weekly_recap_value",
  "watchlist_value",
  "willingness_to_pay",
  "counter_evidence",
] as const;

export const ALLOWED_SURFACES = [
  "profile",
  "skyline_3d",
  "weekly_recap",
  "leaderboard",
  "compare_watchlist",
  "readme_embeds",
] as const;

/**
 * 30-day rotating anonymous cohort bucket key (e.g. `2026-12`) so multi-day
 * returning cohorts can be measured within a 14-day window without persisting
 * long-lived cross-month identifiers or raw IPs (#24).
 */
export function currentCohortSaltBucket(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function hashRotatingSession(rawSessionKey: string, bucket = currentCohortSaltBucket()): string {
  const secret =
    process.env.CRON_SECRET ||
    process.env.BETTER_AUTH_SECRET ||
    "cadence-telemetry-salt";
  return crypto
    .createHash("sha256")
    .update(`${secret}:${bucket}:${rawSessionKey}`)
    .digest("hex")
    .slice(0, 24);
}

/** Extract a rotating 30-day cohort session hash from request headers (never stores raw IP). */
export function sessionHashFromRequestHeaders(
  headers: Headers | Record<string, string | undefined> | undefined,
  now = new Date(),
): string {
  const read = (name: string): string => {
    if (!headers) return "";
    if (headers instanceof Headers) return headers.get(name) ?? "";
    return headers[name] ?? headers[name.toLowerCase()] ?? "";
  };
  const trustedIp =
    read("x-vercel-forwarded-for").split(",")[0]?.trim() ||
    read("cf-connecting-ip").trim() ||
    read("x-real-ip").trim() ||
    read("x-forwarded-for").split(",")[0]?.trim() ||
    "anonymous";
  const uaFamily = read("user-agent").slice(0, 48);
  return hashRotatingSession(`${trustedIp}|${uaFamily}`, currentCohortSaltBucket(now));
}

export async function recordTelemetryEvent(
  input: {
    eventName: TelemetryEventName;
    sessionHash?: string | null;
    route?: string | null;
    metadata?: Record<string, unknown>;
    now?: Date;
  },
  sqlOverride?: Sql,
): Promise<{ recorded: boolean }> {
  if (!isAllowedEventName(input.eventName)) return { recorded: false };
  const sql = sqlOverride ?? (await getSql());
  const safeMeta = sanitizeTelemetryMetadata(input.metadata);
  const safeRoute = sanitizeTelemetryRoute(input.route);
  const nowIso = (input.now ?? new Date()).toISOString();

  await sql`
    insert into telemetry_events (event_name, session_hash, route, metadata, created_at)
    values (
      ${input.eventName},
      ${input.sessionHash ?? null},
      ${safeRoute},
      ${JSON.stringify(safeMeta)}::jsonb,
      ${nowIso}::timestamptz
    )
  `;
  return { recorded: true };
}

export async function submitMaintainerFeedback(
  input: {
    roleBand?: string;
    helpful: boolean;
    preferredSurface?: string;
    themes?: string[];
    interviewConsent?: boolean;
    note?: string;
  },
  sqlOverride?: Sql,
): Promise<{ ok: true; id: number }> {
  const sql = sqlOverride ?? (await getSql());
  const roleBand = (ALLOWED_ROLE_BANDS as readonly string[]).includes(input.roleBand ?? "")
    ? input.roleBand!
    : "unspecified";
  const preferredSurface = (ALLOWED_SURFACES as readonly string[]).includes(
    input.preferredSurface ?? "",
  )
    ? input.preferredSurface!
    : "profile";
  const themes = (input.themes ?? [])
    .filter((t): t is string => (ALLOWED_FEEDBACK_THEMES as readonly string[]).includes(t))
    .slice(0, 8);
  // Strip emails / tokens from optional freeform note to avoid collecting unintended PII
  const rawNote = (input.note ?? "").trim().slice(0, 600);
  const safeNote = rawNote
    ? rawNote
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
        .replace(/\b(?:ghp|gho|github_pat|re)_[A-Za-z0-9_]+\b/g, "[redacted-token]")
    : null;

  const rows = await sql<{ id: number }>`
    insert into maintainer_feedback (
      role_band, helpful, preferred_surface, themes, interview_consent, note
    ) values (
      ${roleBand},
      ${Boolean(input.helpful)},
      ${preferredSurface},
      ${themes}::text[],
      ${Boolean(input.interviewConsent)},
      ${safeNote}
    )
    returning id
  `;

  await recordTelemetryEvent(
    {
      eventName: "feedback_submit",
      route: "/settings",
      metadata: {
        helpful: Boolean(input.helpful),
        roleBand,
        surface: preferredSurface,
        consent: Boolean(input.interviewConsent),
        ...(themes[0] ? { theme: themes[0] } : {}),
      },
    },
    sql,
  ).catch(() => {});

  return { ok: true, id: Number(rows[0]?.id ?? 0) };
}

export async function pruneExpiredTelemetry(
  sql: Sql,
  retentionDays = TELEMETRY_RETENTION_DAYS,
): Promise<number> {
  const rows = await sql<{ id: number }>`
    delete from telemetry_events
    where created_at < now() - (${retentionDays}::text || ' days')::interval
    returning id
  `;
  return rows.length;
}

export type FunnelBaselineReport = {
  generatedAt: string;
  windowDays: number;
  dateRange: { from: string; to: string };
  retentionDays: number;
  definitions: {
    activatedVisitor: string;
    returningCohort: string;
    successfulShare: string;
  };
  consentAndRetention: {
    honorsDnt: boolean;
    honorsGpc: boolean;
    supportsLocalOptOut: boolean;
    sessionSaltRotation: string;
    retentionDays: number;
    piiCollected: false;
  };
  sampleSizeSessions: number;
  totalsByEvent: Record<string, number>;
  activatedSessions: number;
  activationRate: number;
  returningSessions: number;
  returnRate: number;
  exportSuccessCount: number;
  acquisitionCohorts: Record<string, number>;
  missingness: {
    eventsWithoutSession: number;
    sessionsWithoutAcquisitionCohort: number;
    daysWithObservedEvents: number;
    incompleteBaselineWindow: boolean;
  };
  voluntaryFeedback: {
    totalSubmissions: number;
    helpfulRate: number;
    optedInInterviewCount: number;
    themes: Record<string, number>;
    roleBands: Record<string, number>;
  };
  experimentsRef: string;
  indexHealth: Awaited<ReturnType<typeof getIndexerStatus>> | null;
};

export async function computeFunnelBaseline(
  opts?: { windowDays?: number; sql?: Sql; includeIndexHealth?: boolean },
): Promise<FunnelBaselineReport> {
  const windowDays = Math.min(90, Math.max(1, opts?.windowDays ?? 14));
  const sql = opts?.sql ?? (await getSql());
  const now = new Date();
  const fromDate = new Date(now.getTime() - windowDays * 86400_000);

  const [byEvent, sessionSummary, cohortRows, missingRows, feedbackRows, feedbackThemeRows, indexHealth] =
    await Promise.all([
      sql<{ event_name: string; n: number }>`
        select event_name, count(*)::int as n
        from telemetry_events
        where created_at >= now() - (${windowDays}::text || ' days')::interval
        group by event_name
      `.catch(() => []),
      sql<{
        total_sessions: number;
        activated_sessions: number;
        returning_sessions: number;
      }>`
        with per_session as (
          select
            session_hash,
            bool_or(event_name = 'profile_view') as viewed_profile,
            bool_or(event_name in ('day_inspect', 'compare_view', 'export_success')) as had_intent,
            count(distinct date_trunc('day', created_at)) as distinct_days
          from telemetry_events
          where session_hash is not null
            and created_at >= now() - (${windowDays}::text || ' days')::interval
          group by session_hash
        )
        select
          count(*)::int as total_sessions,
          count(*) filter (where viewed_profile and had_intent)::int as activated_sessions,
          count(*) filter (where viewed_profile and had_intent and distinct_days >= 2)::int as returning_sessions
        from per_session
      `.catch(() => [{ total_sessions: 0, activated_sessions: 0, returning_sessions: 0 }]),
      sql<{ cohort: string; n: number }>`
        select
          coalesce(nullif(metadata->>'acquisitionCohort', ''), 'missing') as cohort,
          count(distinct session_hash)::int as n
        from telemetry_events
        where session_hash is not null
          and created_at >= now() - (${windowDays}::text || ' days')::interval
        group by 1
      `.catch(() => []),
      sql<{ no_session: number; active_days: number }>`
        select
          count(*) filter (where session_hash is null)::int as no_session,
          count(distinct date_trunc('day', created_at))::int as active_days
        from telemetry_events
        where created_at >= now() - (${windowDays}::text || ' days')::interval
      `.catch(() => [{ no_session: 0, active_days: 0 }]),
      sql<{ total: number; helpful: number; consented: number; role_band: string }>`
        select
          role_band,
          count(*)::int as total,
          count(*) filter (where helpful)::int as helpful,
          count(*) filter (where interview_consent)::int as consented
        from maintainer_feedback
        where created_at >= now() - (${windowDays}::text || ' days')::interval
        group by role_band
      `.catch(() => []),
      sql<{ theme: string; n: number }>`
        select t as theme, count(*)::int as n
        from maintainer_feedback, unnest(themes) as t
        where created_at >= now() - (${windowDays}::text || ' days')::interval
        group by t
      `.catch(() => []),
      opts?.includeIndexHealth === false
        ? Promise.resolve(null)
        : getIndexerStatus(sql).catch(() => null),
    ]);

  const totalsByEvent: Record<string, number> = {};
  for (const row of byEvent) totalsByEvent[row.event_name] = Number(row.n);

  const acquisitionCohorts: Record<string, number> = {};
  for (const row of cohortRows) acquisitionCohorts[row.cohort] = Number(row.n);

  const totalSessions = Number(sessionSummary[0]?.total_sessions ?? 0);
  const activatedSessions = Number(sessionSummary[0]?.activated_sessions ?? 0);
  const returningSessions = Number(sessionSummary[0]?.returning_sessions ?? 0);

  let feedbackTotal = 0;
  let feedbackHelpful = 0;
  let feedbackConsented = 0;
  const roleBands: Record<string, number> = {};
  for (const r of feedbackRows) {
    const t = Number(r.total ?? 0);
    feedbackTotal += t;
    feedbackHelpful += Number(r.helpful ?? 0);
    feedbackConsented += Number(r.consented ?? 0);
    roleBands[r.role_band] = t;
  }
  const themes: Record<string, number> = {};
  for (const r of feedbackThemeRows) themes[r.theme] = Number(r.n);

  const daysWithObservedEvents = Number(missingRows[0]?.active_days ?? 0);

  return {
    generatedAt: now.toISOString(),
    windowDays,
    dateRange: {
      from: fromDate.toISOString().slice(0, 10),
      to: now.toISOString().slice(0, 10),
    },
    retentionDays: TELEMETRY_RETENTION_DAYS,
    definitions: {
      activatedVisitor:
        "Session with at least one successful profile_view plus an intentional day_inspect, compare_view, or export_success.",
      returningCohort:
        "Activated session active on 2+ distinct UTC days within the reporting window.",
      successfulShare:
        "Completed export_success event (SVG/PNG/CSV/badge/embed copy or download).",
    },
    consentAndRetention: {
      honorsDnt: true,
      honorsGpc: true,
      supportsLocalOptOut: true,
      sessionSaltRotation: "monthly-30d-bucket",
      retentionDays: TELEMETRY_RETENTION_DAYS,
      piiCollected: false,
    },
    sampleSizeSessions: totalSessions,
    totalsByEvent,
    activatedSessions,
    activationRate:
      totalSessions > 0 ? Number((activatedSessions / totalSessions).toFixed(4)) : 0,
    returningSessions,
    returnRate:
      activatedSessions > 0
        ? Number((returningSessions / activatedSessions).toFixed(4))
        : 0,
    exportSuccessCount: totalsByEvent.export_success ?? 0,
    acquisitionCohorts,
    missingness: {
      eventsWithoutSession: Number(missingRows[0]?.no_session ?? 0),
      sessionsWithoutAcquisitionCohort: acquisitionCohorts.missing ?? 0,
      daysWithObservedEvents,
      incompleteBaselineWindow: daysWithObservedEvents < windowDays,
    },
    voluntaryFeedback: {
      totalSubmissions: feedbackTotal,
      helpfulRate:
        feedbackTotal > 0 ? Number((feedbackHelpful / feedbackTotal).toFixed(4)) : 0,
      optedInInterviewCount: feedbackConsented,
      themes,
      roleBands,
    },
    experimentsRef: "docs/analytics/experiments.md",
    indexHealth,
  };
}
