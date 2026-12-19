/**
 * Durable README embed & snapshot delivery with suppression checks and
 * last-good Postgres fallback during upstream GitHub outages (#17, #22).
 */
import { getSql, type Sql } from "@/lib/db";
import { fetchCalendar } from "./fetch.server";
import { isProfileSuppressed } from "./ownership.server";
import { METRIC_VERSION } from "./provenance";
import { isGithubFnError, type CalendarPayload, type GithubFnError } from "./types";
import { isValidIsoDate } from "./username";

export type EmbedCalendarResult =
  | {
      ok: true;
      calendar: CalendarPayload;
      stale: boolean;
      observedAt: string;
      snapshotDate: string | null;
      metricVersion: string;
    }
  | {
      ok: false;
      status: number;
      code: GithubFnError["code"] | "suppressed";
      error: string;
    };

async function readLastGoodCalendarFromDb(
  sql: Sql,
  username: string,
): Promise<{
  calendar: CalendarPayload;
  observedAt: string;
  metricVersion: string;
} | null> {
  try {
    const rows = await sql<{
      calendar_json: CalendarPayload | string | null;
      observed_at: string | Date | null;
      metric_version: string | null;
    }>`
      select calendar_json, coalesce(observed_at, indexed_at, updated_at) as observed_at, metric_version
      from board_profiles
      where username = ${username.toLowerCase()}
        and not suppressed
        and calendar_json is not null
      limit 1
    `;
    const row = rows[0];
    if (!row?.calendar_json) return null;
    const cal =
      typeof row.calendar_json === "string"
        ? (JSON.parse(row.calendar_json) as CalendarPayload)
        : row.calendar_json;
    if (!cal || !Array.isArray(cal.days) || cal.days.length === 0) return null;
    const obs =
      row.observed_at instanceof Date
        ? row.observed_at.toISOString()
        : row.observed_at
          ? String(row.observed_at)
          : new Date().toISOString();
    return {
      calendar: {
        ...cal,
        provenance: {
          dataSource: "snapshot",
          visibilityScope: cal.provenance?.visibilityScope ?? "unknown",
          completeness: cal.provenance?.completeness ?? "calendar-only",
          observedAt: obs,
          metricVersion: row.metric_version ?? METRIC_VERSION,
          stale: true,
        },
      },
      observedAt: obs,
      metricVersion: row.metric_version ?? METRIC_VERSION,
    };
  } catch {
    return null;
  }
}

/**
 * Load a calendar for SVG badges, heatmaps, cards, or JSON APIs:
 * 1. Honors persistent suppression (returns HTTP 410 no-store).
 * 2. When `?snapshot=YYYY-MM-DD` is requested, serves the stored snapshot clipped
 *    to that date if available.
 * 3. On upstream GitHub outage/rate-limit, serves last-good stored snapshot
 *    labeled `stale: true` so README embeds keep rendering (#22).
 */
export async function loadCalendarForEmbed(
  input: {
    username: string;
    today: string;
    year?: number;
    snapshotDate?: string | null;
  },
  opts?: {
    sql?: Sql;
    liveFetcher?: typeof fetchCalendar;
  },
): Promise<EmbedCalendarResult> {
  const sql = opts?.sql ?? (await getSql());
  const suppressed = await isProfileSuppressed(input.username, sql);
  if (suppressed) {
    return {
      ok: false,
      status: 410,
      code: "suppressed",
      error: "This profile has suppressed public Cadence embeds.",
    };
  }

  const snapshotDate =
    input.snapshotDate && isValidIsoDate(input.snapshotDate)
      ? input.snapshotDate
      : null;

  // Dated snapshot request prefers stored snapshot clipped to snapshotDate for reproducibility
  if (snapshotDate && !input.year) {
    const stored = await readLastGoodCalendarFromDb(sql, input.username);
    if (stored) {
      const clippedDays = stored.calendar.days.filter((d) => d.date <= snapshotDate);
      if (clippedDays.length > 0) {
        return {
          ok: true,
          calendar: {
            ...stored.calendar,
            days: clippedDays,
            range: {
              from: clippedDays[0]!.date,
              to: clippedDays[clippedDays.length - 1]!.date,
            },
          },
          stale: false,
          observedAt: stored.observedAt,
          snapshotDate,
          metricVersion: stored.metricVersion,
        };
      }
    }
  }

  const fetcher = opts?.liveFetcher ?? fetchCalendar;
  const live = await fetcher({
    username: input.username,
    today: snapshotDate ?? input.today,
    year: input.year,
  });

  if (!isGithubFnError(live)) {
    return {
      ok: true,
      calendar: live,
      stale: false,
      observedAt: live.provenance?.observedAt ?? new Date().toISOString(),
      snapshotDate,
      metricVersion: live.provenance?.metricVersion ?? METRIC_VERSION,
    };
  }

  // Only fall back to last-good DB snapshot on transient upstream outage/rate-limit (not 404/org)
  if ((live.code === "rate_limit" || live.code === "unavailable") && !input.year) {
    const fallback = await readLastGoodCalendarFromDb(sql, input.username);
    if (fallback) {
      return {
        ok: true,
        calendar: fallback.calendar,
        stale: true,
        observedAt: fallback.observedAt,
        snapshotDate,
        metricVersion: fallback.metricVersion,
      };
    }
  }

  const status =
    live.code === "not_found"
      ? 404
      : live.code === "organization"
        ? 422
        : live.code === "rate_limit"
          ? 429
          : 503;

  return {
    ok: false,
    status,
    code: live.code,
    error: live.error,
  };
}
