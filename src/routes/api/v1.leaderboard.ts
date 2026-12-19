import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import {
  parseBoardArchetype,
  parseBoardCohort,
  parseBoardSort,
  parseBoardWindow,
} from "@/lib/github/board";
import { csvResponse, jsonResponse } from "@/lib/github/http";
import { checkClientQuota, hashClientFromHeaders } from "@/lib/github/jobs.server";
import { isValidIsoDate } from "@/lib/github/username";

function escapeCsvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * Versioned read-only Leaderboard Snapshot API & CSV export (#27).
 * Reuses the exact same authoritative SQL ranking contract as `/board` with
 * zero per-row GitHub requests, strong ETag/304 validators, and caller quotas.
 */
export const Route = createFileRoute("/api/v1/leaderboard")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const sql = await getSql();
        const clientHash = hashClientFromHeaders(request.headers);
        const quota = await checkClientQuota(sql, {
          clientHash,
          bucket: "api-v1-leaderboard",
          limit: 120,
          windowMinutes: 10,
        });
        if (!quota.allowed) {
          return jsonResponse(
            {
              error: "Rate limit exceeded for public leaderboard API.",
              code: "rate_limit",
              retry_after_sec: quota.retryAfterSec,
            },
            429,
            0,
            { extraHeaders: { "Retry-After": String(quota.retryAfterSec) } },
          );
        }

        const params = new URL(request.url).searchParams;
        const sort = parseBoardSort(params.get("sort") ?? params.get("s"));
        const window = parseBoardWindow(params.get("window") ?? params.get("w"));
        const cohort = parseBoardCohort(params.get("cohort") ?? params.get("c"));
        const archetype = parseBoardArchetype(params.get("archetype") ?? params.get("a"));
        const rawDate = params.get("date") ?? params.get("d");
        const date = rawDate && isValidIsoDate(rawDate) ? rawDate : undefined;
        const q = params.get("q")?.trim() || undefined;
        const cursor = params.get("cursor") || undefined;
        const limitRaw = Number(params.get("limit") ?? 50);
        const limit = Number.isFinite(limitRaw)
          ? Math.min(200, Math.max(1, Math.round(limitRaw)))
          : 50;
        const offsetRaw = Number(params.get("offset") ?? 0);
        const offset =
          !cursor && Number.isFinite(offsetRaw)
            ? Math.max(0, Math.round(offsetRaw))
            : 0;
        const format = params.get("format")?.toLowerCase() === "csv" ? "csv" : "json";

        const { loadBoard } = await import("@/lib/github/board.server");
        const board = await loadBoard(
          {
            sort,
            window,
            date,
            cohort,
            archetype,
            q,
            limit,
            offset,
            cursor,
            includeIndexerStatus: false,
          },
          sql,
        );

        if (format === "csv") {
          const header = [
            "rank",
            "username",
            "display_name",
            "window",
            "sort",
            "score",
            "total_contributions",
            "active_days",
            "consistency_ratio",
            "current_streak",
            "longest_streak",
            "peak_day_count",
            "peak_day_date",
            "momentum_delta_pct",
            "archetype",
            "languages",
            "observed_at",
            "data_source",
            "completeness",
            "metric_version",
          ].join(",");
          const lines = board.entries.map((e) =>
            [
              e.rank,
              e.username,
              e.profile?.name ?? "",
              board.window,
              board.sort,
              e.score.total,
              e.total,
              e.activeDays,
              Number(e.consistency.toFixed(4)),
              e.streak,
              e.longest,
              e.bestDay?.count ?? 0,
              e.bestDay?.date ?? "",
              e.momentumDelta ?? "",
              e.archetype.id,
              (e.languages ?? []).join("|"),
              e.observedAt ?? "",
              e.dataSource ?? "",
              e.completeness ?? "",
              board.metricVersion,
            ]
              .map(escapeCsvCell)
              .join(","),
          );
          return csvResponse(
            [header, ...lines].join("\n") + "\n",
            `cadence-leaderboard-${board.window}-${board.cohort || "all"}-${board.today}.csv`,
            180,
            {
              request,
              extraHeaders: {
                "X-Cadence-Metric-Version": board.metricVersion,
                "X-Cadence-Data-As-Of": board.asOf,
              },
            },
          );
        }

        return jsonResponse(
          {
            api_version: "v1",
            data_as_of: board.asOf,
            today_utc: board.today,
            metric_version: board.metricVersion,
            cohort_version: board.cohortVersion,
            window: board.window,
            sort: board.sort,
            selected_date: board.date,
            cohort: board.cohort || "all",
            population_total: board.populationTotal,
            filtered_total: board.total,
            limit: board.limit,
            offset: board.offset,
            has_more: board.hasMore,
            next_cursor: board.nextCursor,
            completeness: "indexed-population-only",
            entries: board.entries.map((e) => ({
              rank: e.rank,
              username: e.username,
              display_name: e.profile?.name ?? null,
              avatar_url: e.profile?.avatarUrl ?? null,
              score: e.score,
              total: e.total,
              active_days: e.activeDays,
              consistency: Number(e.consistency.toFixed(4)),
              streak: e.streak,
              longest_streak: e.longest,
              best_day: e.bestDay,
              selected_day_count: e.selectedDayCount ?? null,
              momentum_delta: e.momentumDelta,
              archetype: e.archetype.id,
              languages: e.languages ?? [],
              recent_counts_28d: e.recentCounts ?? [],
              rank_delta: e.rankDelta ?? null,
              provenance: {
                observed_at: e.observedAt ?? null,
                data_source: e.dataSource ?? null,
                completeness: e.completeness ?? null,
                eligibility_state: e.eligibilityState ?? null,
              },
            })),
          },
          200,
          180,
          {
            request,
            extraHeaders: {
              "X-Cadence-Metric-Version": board.metricVersion,
              "X-Cadence-Data-As-Of": board.asOf,
            },
          },
        );
      },
    },
  },
});
