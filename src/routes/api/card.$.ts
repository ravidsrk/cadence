import { createFileRoute } from "@tanstack/react-router";
import { parseYearParam, svgResponse } from "@/lib/github/http";
import { todayIso } from "@/lib/github/load";
import { usernameFromSvgSplat } from "@/lib/github/username";

export const Route = createFileRoute("/api/card/$")({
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
        const view = url.searchParams.get("view") === "2d" ? "2d" : "3d";
        const formatPreset =
          url.searchParams.get("format") === "square" ? "square" : "landscape";
        const snapshotDate = url.searchParams.get("snapshot");
        const [{ loadCalendarForEmbed }, { shareCardSvg }] = await Promise.all([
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
          shareCardSvg(result.calendar, {
            view,
            format: formatPreset,
            stale: result.stale,
            observedAt: result.observedAt,
            metricVersion: result.metricVersion,
            snapshotDate: result.snapshotDate,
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
