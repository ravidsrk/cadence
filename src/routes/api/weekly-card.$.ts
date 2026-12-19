import { createFileRoute } from "@tanstack/react-router";
import { svgResponse } from "@/lib/github/http";
import { todayIso } from "@/lib/github/load";
import { usernameFromSvgSplat } from "@/lib/github/username";

export const Route = createFileRoute("/api/weekly-card/$")({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const username = usernameFromSvgSplat(params._splat);
        if (!username) {
          return new Response("Invalid username", {
            status: 400,
            headers: { "Cache-Control": "no-store" },
          });
        }
        const url = new URL(request.url);
        const weekKey = url.searchParams.get("w") ?? undefined;
        const snapshotDate = url.searchParams.get("snapshot");
        const today = snapshotDate || todayIso();
        const [{ loadCalendarForEmbed }, { buildWeeklyRecap, weeklyRecapCardSvg }] =
          await Promise.all([
            import("@/lib/github/embed-delivery.server"),
            import("@/lib/github/weekly-recap"),
          ]);
        const result = await loadCalendarForEmbed({
          username,
          today,
          snapshotDate,
        });
        if (!result.ok) {
          return new Response(result.error, {
            status: result.status,
            headers: { "Cache-Control": "no-store" },
          });
        }
        const recap = buildWeeklyRecap({
          calendar: result.calendar,
          today: result.snapshotDate ?? todayIso(),
          weekKey,
        });
        return svgResponse(
          weeklyRecapCardSvg(recap),
          result.stale ? 60 : 300,
          200,
          {
            request,
            extraHeaders: {
              "X-Cadence-Metric-Version": result.metricVersion,
              "X-Cadence-Observed-At": result.observedAt,
              ...(result.stale ? { "X-Cadence-Stale": "true" } : {}),
            },
          },
        );
      },
    },
  },
});
