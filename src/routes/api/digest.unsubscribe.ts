import { createFileRoute } from "@tanstack/react-router";
import { jsonResponse } from "@/lib/github/http";

export const Route = createFileRoute("/api/digest/unsubscribe")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const token = new URL(request.url).searchParams.get("token")?.trim();
        if (!token) {
          return jsonResponse({ ok: false, error: "Missing unsubscribe token." }, 400, 0);
        }
        const { unsubscribeDigestByToken } = await import(
          "@/lib/github/digest.server"
        );
        const result = await unsubscribeDigestByToken(token);
        if (!result.ok) {
          return jsonResponse(
            { ok: false, error: "Subscription token was not recognized." },
            404,
            0,
          );
        }
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Unsubscribed · Cadence</title></head><body style="background:#0b0c0e;color:#ece9e2;font-family:system-ui,sans-serif;padding:48px;max-width:560px;margin:auto"><h1>Unsubscribed</h1><p>Weekly digest delivery for <code>@${result.username}</code> has been disabled immediately.</p><p><a href="/" style="color:#7ecfa5">Return to Cadence</a></p></body></html>`,
          {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          },
        );
      },
    },
  },
});
