import crypto from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { assertDurableProductionStorage, getSql } from "@/lib/db";
import { jsonResponse } from "@/lib/github/http";
import { todayIso } from "@/lib/github/load";
import { SITE_ORIGIN } from "@/lib/site";

function isAuthorizedCron(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const header = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  const given = header.slice(prefix.length).trim();
  if (given.length !== secret.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}

async function handleDigestCron(request: Request): Promise<Response> {
  if (!isAuthorizedCron(request)) {
    return jsonResponse({ error: "Unauthorized" }, 401, 0);
  }
  try {
    assertDurableProductionStorage();
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : "Durable Postgres required" },
      503,
      0,
    );
  }

  const url = new URL(request.url);
  const sql = await getSql();
  const { getDigestPilotStatus, runWeeklyDigestBatch } = await import(
    "@/lib/github/digest.server"
  );

  if (url.searchParams.get("status") === "1") {
    const status = await getDigestPilotStatus(sql);
    return jsonResponse(status, 200, 0);
  }

  const dryRun = url.searchParams.get("dryRun") === "1";
  const weekKey = url.searchParams.get("week") ?? undefined;
  const limitRaw = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.round(limitRaw))) : 50;
  const today = todayIso();

  const { loadCalendarForEmbed } = await import("@/lib/github/embed-delivery.server");
  const result = await runWeeklyDigestBatch(sql, {
    today,
    weekKey,
    limit,
    dryRun,
    siteOrigin: SITE_ORIGIN,
    calendarLoader: async (username) => {
      const loaded = await loadCalendarForEmbed({ username, today }, { sql });
      return loaded.ok ? loaded.calendar : null;
    },
  });

  return jsonResponse({ ok: true, dryRun, ...result }, 200, 0);
}

/**
 * Operator-only idempotent weekly digest delivery endpoint (#21).
 * Defaults to dry-run unless `CADENCE_DIGEST_DELIVERY_ENABLED=true` + `RESEND_API_KEY`.
 */
export const Route = createFileRoute("/api/cron/send-digests")({
  server: {
    handlers: {
      GET: ({ request }) => handleDigestCron(request),
      POST: ({ request }) => handleDigestCron(request),
    },
  },
});
