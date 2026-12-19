import { createFileRoute } from "@tanstack/react-router";
import { jsonResponse } from "@/lib/github/http";

export const Route = createFileRoute("/api/digest/verify")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const token = new URL(request.url).searchParams.get("token")?.trim();
        if (!token) {
          return jsonResponse({ ok: false, error: "Missing verification token." }, 400, 0);
        }
        const { verifyDigestSubscription } = await import(
          "@/lib/github/digest.server"
        );
        const result = await verifyDigestSubscription(token);
        if (!result.ok) {
          return jsonResponse(
            { ok: false, error: "Verification token is invalid or already used." },
            404,
            0,
          );
        }
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Digest Verified · Cadence</title></head><body style="background:#0b0c0e;color:#ece9e2;font-family:system-ui,sans-serif;padding:48px;max-width:560px;margin:auto"><h1>Weekly digest verified</h1><p>Opt-in weekly recap delivery for <code>@${result.username ?? "your account"}</code> is confirmed. You can pause or unsubscribe at any time.</p><p><a href="/settings" style="color:#7ecfa5">Manage digest preferences</a></p></body></html>`,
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
