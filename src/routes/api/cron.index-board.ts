import { createFileRoute } from "@tanstack/react-router";
import { assertDurableProductionStorage, getDbDiagnostics } from "@/lib/db";
import { jsonResponse } from "@/lib/github/http";

function authorizeCron(request: Request): Response | null {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return jsonResponse({ error: "CRON_SECRET is not configured" }, 503, 0);
  }
  const auth = request.headers.get("authorization") ?? "";
  if (auth !== `Bearer ${secret}`) {
    return jsonResponse({ error: "Unauthorized" }, 401, 0);
  }
  try {
    assertDurableProductionStorage();
  } catch (err) {
    return jsonResponse(
      {
        error:
          err instanceof Error
            ? err.message
            : "Durable Postgres storage is required in production",
        storage: getDbDiagnostics(),
      },
      503,
      0,
    );
  }
  return null;
}

function parseCronOptions(request: Request) {
  const params = new URL(request.url).searchParams;
  const num = (key: string, fallback: number, max: number) => {
    const raw = Number(params.get(key));
    return Number.isFinite(raw) && raw > 0
      ? Math.min(max, Math.round(raw))
      : fallback;
  };
  const modeParam = params.get("mode");
  const mode: "full" | "drain" =
    modeParam === "drain" || params.get("skipDiscovery") === "1"
      ? "drain"
      : "full";
  return {
    mode,
    clickHouseLimit: num("clickHouseLimit", 500, 1000),
    followerPages: num("followerPages", 2, 10),
    processLimit: num("processLimit", 256, 500),
    budgetMs: num("budgetMs", 220_000, 260_000),
    skipDiscovery: mode === "drain",
  };
}

/**
 * Scheduled leaderboard indexer with split drain/full cadence (#5, #7):
 * - Vercel Cron (`vercel.json`) runs `?mode=drain` every 30 min and `?mode=full` every 3h
 *   inside `/api/cron/[...].func` (`maxDuration: 300`).
 * - Refuses unauthenticated requests (401) and ephemeral PGLite in production (503).
 */
export const Route = createFileRoute("/api/cron/index-board")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const authErr = authorizeCron(request);
        if (authErr) return authErr;
        const opts = parseCronOptions(request);
        const { runIndexer } = await import("@/lib/github/indexer.server");
        const stats = await runIndexer({
          kind: opts.mode === "drain" ? "cron-drain" : "cron-full",
          ...opts,
        });
        return jsonResponse({ ok: stats.errors.length === 0, ...stats }, 200, 0);
      },
      GET: async ({ request }) => {
        const authErr = authorizeCron(request);
        if (authErr) return authErr;
        const params = new URL(request.url).searchParams;
        if (params.get("status") === "1") {
          const { getIndexerStatus } = await import(
            "@/lib/github/indexer.server"
          );
          return jsonResponse(await getIndexerStatus(), 200, 0);
        }
        const opts = parseCronOptions(request);
        const { runIndexer } = await import("@/lib/github/indexer.server");
        const stats = await runIndexer({
          kind: opts.mode === "drain" ? "cron-drain" : "cron-full",
          ...opts,
        });
        return jsonResponse({ ok: stats.errors.length === 0, ...stats }, 200, 0);
      },
    },
  },
});
