import { createFileRoute } from "@tanstack/react-router";
import { jsonResponse, parseYearParam } from "@/lib/github/http";
import { todayIso } from "@/lib/github/load";
import { normalizeUsername } from "@/lib/github/username";

export const Route = createFileRoute("/api/calendar/$username")({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const username = normalizeUsername(params.username);
        if (!username) {
          return jsonResponse({ error: "Invalid username" }, 400, 0);
        }
        const url = new URL(request.url);
        const year = parseYearParam(url.searchParams.get("year"));
        const snapshotDate = url.searchParams.get("snapshot");
        const { loadCalendarForEmbed } = await import(
          "@/lib/github/embed-delivery.server"
        );
        const result = await loadCalendarForEmbed({
          username,
          today: todayIso(),
          year,
          snapshotDate,
        });
        if (!result.ok) {
          return jsonResponse(
            { error: result.error, code: result.code },
            result.status,
            0,
          );
        }
        return jsonResponse(
          {
            username: result.calendar.profile.login,
            profile: result.calendar.profile,
            range: result.calendar.range,
            stats: result.calendar.stats,
            days: result.calendar.days,
            provenance: {
              dataSource: result.calendar.provenance?.dataSource ?? "unknown",
              visibilityScope:
                result.calendar.provenance?.visibilityScope ?? "unknown",
              completeness:
                result.calendar.provenance?.completeness ?? "calendar-only",
              observedAt: result.observedAt,
              metricVersion: result.metricVersion,
              stale: result.stale,
              snapshotDate: result.snapshotDate,
            },
          },
          200,
          result.stale ? 60 : 180,
          { request },
        );
      },
    },
  },
});
