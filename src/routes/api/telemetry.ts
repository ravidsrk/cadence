import { createFileRoute } from "@tanstack/react-router";
import { isAllowedEventName } from "@/lib/analytics/events";
import { jsonResponse } from "@/lib/github/http";

/**
 * Privacy-aware first-party telemetry ingest (#24).
 * Honors Do-Not-Track (`DNT: 1`) and Global Privacy Control (`Sec-GPC: 1`),
 * rejects disallowed event names, uses a 30-day rotating anonymous session hash
 * so multi-day return rates can be measured without long-lived tracking IDs,
 * and stores zero PII, raw IPs, tokens, emails, commit messages, or watchlists.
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
        const { recordTelemetryEvent, sessionHashFromRequestHeaders } = await import(
          "@/lib/analytics/telemetry.server"
        );
        const sessionHash = sessionHashFromRequestHeaders(request.headers);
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
