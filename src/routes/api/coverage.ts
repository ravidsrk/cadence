import { createFileRoute } from "@tanstack/react-router";
import { jsonResponse } from "@/lib/github/http";

/**
 * Public Coverage, Freshness & Held-Out Recall Benchmark API (#11).
 */
export const Route = createFileRoute("/api/coverage")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const params = new URL(request.url).searchParams;
        const lookup = params.get("lookup")?.trim();
        const { loadCoverageReport, lookupIndexedProfileStatus } = await import(
          "@/lib/github/board.server"
        );
        if (lookup) {
          const result = await lookupIndexedProfileStatus(lookup);
          return jsonResponse(result, result.status === "invalid" ? 400 : 200, 30, {
            request,
          });
        }
        const report = await loadCoverageReport();
        return jsonResponse(report, 200, 120, { request });
      },
    },
  },
});
