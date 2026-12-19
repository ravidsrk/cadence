import { createFileRoute } from "@tanstack/react-router";
import { isAllowedEventName } from "@/lib/analytics/events";
import { jsonResponse } from "@/lib/github/http";
import { hashClientFromHeaders } from "@/lib/github/jobs.server";

/**
 * Privacy-aware first-party telemetry ingest (#24).
 * Honors Do-Not-Track (`DNT: 1`), rejects disallowed event names, and stores
 * zero PII, raw IPs, tokens, emails, commit messages, or watchlist membership.
 */
export const Route = createFileRoute("/api/telemetry")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (request.headers.get("dnt") === "1" || request.headers.get("sec-gpc") === "1") {
          return jsonResponse({ recorded: false, reason: "dnt-respected" }, 200, 0);
        }
        const body = (await request.json().catch(() => null)) as {
          eventName?: unknown;
          route?: string;
          metadata?: Record<string, unknown>;
        } | null;
        if (!body || !isAllowedEventName(body.eventName)) {
          return jsonResponse({ error: "Unsupported telemetry event." }, 400, 0);
        }
        const { recordTelemetryEvent } = await import(
          "@/lib/analytics/telemetry.server"
        );
        const sessionHash = hashClientFromHeaders(request.headers);
        await recordTelemetryEvent({
          eventName: body.eventName,
          sessionHash,
          route: body.route,
          metadata: body.metadata,
        });
        return jsonResponse({ recorded: true }, 200, 0);
      },
    },
  },
});
