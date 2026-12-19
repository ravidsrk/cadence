/**
 * Server-side privacy-aware funnel baseline & index-health reporting (#24).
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

export function hashRotatingSession(rawSessionKey: string, weekKey: string): string {
  const secret = process.env.CRON_SECRET || process.env.BETTER_AUTH_SECRET || "cadence-telemetry-salt";
  return crypto
    .createHash("sha256")
    .update(`${secret}:${weekKey}:${rawSessionKey}`)
    .digest("hex")
    .slice(0, 24);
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
  retentionDays: number;
  definitions: {
    activatedVisitor: string;
    returningCohort: string;
    successfulShare: string;
  };
  sampleSizeSessions: number;
  totalsByEvent: Record<string, number>;
  activatedSessions: number;
  activationRate: number;
  returningSessions: number;
  returnRate: number;
  exportSuccessCount: number;
  indexHealth: Awaited<ReturnType<typeof getIndexerStatus>> | null;
};

export async function computeFunnelBaseline(
  opts?: { windowDays?: number; sql?: Sql; includeIndexHealth?: boolean },
): Promise<FunnelBaselineReport> {
  const windowDays = Math.min(90, Math.max(1, opts?.windowDays ?? 14));
  const sql = opts?.sql ?? (await getSql());

  const [byEvent, sessionSummary, indexHealth] = await Promise.all([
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
    opts?.includeIndexHealth === false
      ? Promise.resolve(null)
      : getIndexerStatus(sql).catch(() => null),
  ]);

  const totalsByEvent: Record<string, number> = {};
  for (const row of byEvent) totalsByEvent[row.event_name] = Number(row.n);

  const totalSessions = Number(sessionSummary[0]?.total_sessions ?? 0);
  const activatedSessions = Number(sessionSummary[0]?.activated_sessions ?? 0);
  const returningSessions = Number(sessionSummary[0]?.returning_sessions ?? 0);

  return {
    generatedAt: new Date().toISOString(),
    windowDays,
    retentionDays: TELEMETRY_RETENTION_DAYS,
    definitions: {
      activatedVisitor:
        "Session with at least one successful profile_view plus an intentional day_inspect, compare_view, or export_success.",
      returningCohort:
        "Activated session active on 2+ distinct UTC days within the reporting window.",
      successfulShare:
        "Completed export_success event (SVG/PNG/CSV/badge/embed copy or download).",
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
    indexHealth,
  };
}
