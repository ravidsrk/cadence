import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { jsonResponse } from "@/lib/github/http";
import { checkClientQuota, hashClientFromHeaders } from "@/lib/github/jobs.server";
import { METRIC_VERSION } from "@/lib/github/provenance";

/**
 * Versioned read-only indexed profile summary & rank history endpoint (#27).
 * Never performs upstream GitHub calls; honors suppression and reports
 * unknown accounts explicitly as `unindexed` rather than rank 0 (#11).
 */
export const Route = createFileRoute("/api/v1/profiles/$username")({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const sql = await getSql();
        const clientHash = hashClientFromHeaders(request.headers);
        const quota = await checkClientQuota(sql, {
          clientHash,
          bucket: "api-v1-profiles",
          limit: 180,
          windowMinutes: 10,
        });
        if (!quota.allowed) {
          return jsonResponse(
            {
              error: "Rate limit exceeded.",
              code: "rate_limit",
              retry_after_sec: quota.retryAfterSec,
            },
            429,
            0,
            { extraHeaders: { "Retry-After": String(quota.retryAfterSec) } },
          );
        }

        const [{ lookupIndexedProfileStatus }, { loadProfileHistory }] =
          await Promise.all([
            import("@/lib/github/board.server"),
            import("@/lib/github/snapshots.server"),
          ]);
        const lookup = await lookupIndexedProfileStatus(params.username, sql);

        if (lookup.status === "invalid") {
          return jsonResponse({ error: lookup.message, code: "invalid_username" }, 400, 0);
        }
        if (lookup.status === "suppressed") {
          return jsonResponse(
            {
              api_version: "v1",
              status: "suppressed",
              username: lookup.username,
              message: lookup.message,
            },
            410,
            0,
          );
        }
        if (lookup.status === "unindexed") {
          return jsonResponse(
            {
              api_version: "v1",
              status: "unindexed",
              username: lookup.username,
              rank_12m: null,
              metric_version: METRIC_VERSION,
              message: lookup.message,
            },
            404,
            0,
          );
        }
        if (lookup.status === "excluded") {
          return jsonResponse(
            {
              api_version: "v1",
              status: "excluded",
              username: lookup.username,
              eligibility_state: lookup.eligibilityState,
              reasons: lookup.reasons,
              rank_12m: null,
              metric_version: METRIC_VERSION,
            },
            200,
            120,
            { request },
          );
        }

        const history = await loadProfileHistory(sql, lookup.username, 60);
        return jsonResponse(
          {
            api_version: "v1",
            status: "indexed",
            username: lookup.username,
            metric_version: lookup.metricVersion,
            rank_12m: lookup.rank12m,
            population_total: lookup.populationTotal,
            score_12m: lookup.score12m,
            total_12m: lookup.total12m,
            languages: lookup.languages,
            provenance: {
              observed_at: lookup.observedAt,
              data_source: lookup.dataSource,
              completeness: lookup.completeness,
              eligibility_state: lookup.eligibilityState,
            },
            history,
          },
          200,
          180,
          { request },
        );
      },
    },
  },
});
