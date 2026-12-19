import { createFileRoute } from "@tanstack/react-router";
import { parseYearParam, svgResponse } from "@/lib/github/http";
import { todayIso } from "@/lib/github/load";
import { usernameFromSvgSplat } from "@/lib/github/username";

export const Route = createFileRoute("/api/heatmap/$")({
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
        const year = parseYearParam(url.searchParams.get("year"));
        const view = url.searchParams.get("view") === "3d" ? "3d" : "2d";
        const snapshotDate = url.searchParams.get("snapshot");
        const [{ loadCalendarForEmbed }, { heatmapSvg, skylineSvg }] =
          await Promise.all([
            import("@/lib/github/embed-delivery.server"),
            import("@/lib/github/svg"),
          ]);
        const result = await loadCalendarForEmbed({
          username,
          today: todayIso(),
          year,
          snapshotDate,
        });
        if (!result.ok) {
          return new Response(result.error, {
            status: result.status,
            headers: { "Cache-Control": "no-store" },
          });
        }
        return svgResponse(
          view === "3d"
            ? skylineSvg(result.calendar.days, {
                width: 840,
                height: 210,
                stale: result.stale,
                observedAt: result.observedAt,
                username: result.calendar.profile.login,
              })
            : heatmapSvg(result.calendar.days, {
                stale: result.stale,
                observedAt: result.observedAt,
                username: result.calendar.profile.login,
              }),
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
