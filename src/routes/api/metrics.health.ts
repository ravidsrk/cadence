import { createFileRoute } from "@tanstack/react-router";
import { jsonResponse } from "@/lib/github/http";

/**
 * Operator baseline dashboard combining aggregate activation/return/sharing
 * funnel counts with index freshness and latency health (#24).
 * Protected by `CRON_SECRET`.
 */
export const Route = createFileRoute("/api/metrics/health")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const secret = process.env.CRON_SECRET?.trim();
        if (!secret) {
          return jsonResponse({ error: "CRON_SECRET is not configured" }, 503, 0);
        }
        if ((request.headers.get("authorization") ?? "") !== `Bearer ${secret}`) {
          return jsonResponse({ error: "Unauthorized" }, 401, 0);
        }
        const params = new URL(request.url).searchParams;
        const windowDays = Number(params.get("days") ?? 14);
        const { computeFunnelBaseline } = await import(
          "@/lib/analytics/telemetry.server"
        );
        const report = await computeFunnelBaseline({
          windowDays: Number.isFinite(windowDays) ? windowDays : 14,
        });
        return jsonResponse(report, 200, 0);
      },
    },
  },
});
