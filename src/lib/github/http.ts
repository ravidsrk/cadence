import type { GithubFnError } from "./types";

export function apiErrorStatus(code: GithubFnError["code"]): number {
  if (code === "not_found") return 404;
  if (code === "organization") return 422;
  if (code === "rate_limit") return 429;
  return 503;
}

/** Deterministic 128-bit content ETag (browser + server safe, zero Node builtins). */
export function computeEtag(body: string): string {
  let h1 = 0xdeadbeef ^ body.length;
  let h2 = 0x41c6ce57 ^ body.length;
  let h3 = 0x9e3779b9 ^ body.length;
  let h4 = 0x85ebca6b ^ body.length;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
    h3 = Math.imul(h3 ^ (ch + i), 2246822519);
    h4 = Math.imul(h4 ^ (ch ^ (i & 255)), 3266489917);
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `"${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}"`;
}

export function matchesIfNoneMatch(request: Request | undefined, etag: string): boolean {
  if (!request) return false;
  const header = request.headers.get("if-none-match");
  if (!header) return false;
  return header
    .split(",")
    .map((s) => s.trim().replace(/^W\//, ""))
    .some((candidate) => candidate === "*" || candidate === etag);
}

export function svgResponse(
  body: string,
  cacheSeconds = 300,
  status = 200,
  opts?: {
    request?: Request;
    staleWhileRevalidate?: number;
    extraHeaders?: Record<string, string>;
  },
) {
  const isCacheable = status >= 200 && status < 300 && cacheSeconds > 0;
  const etag = isCacheable ? computeEtag(body) : null;
  const swr = opts?.staleWhileRevalidate ?? 3600;
  const cacheControl = isCacheable
    ? `public, max-age=${cacheSeconds}, stale-while-revalidate=${swr}`
    : "no-store";

  const headers: Record<string, string> = {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Cache-Control": cacheControl,
    "Access-Control-Allow-Origin": "*",
    ...(etag ? { ETag: etag } : {}),
    ...(opts?.extraHeaders ?? {}),
  };

  if (etag && matchesIfNoneMatch(opts?.request, etag)) {
    return new Response(null, { status: 304, headers });
  }

  return new Response(body, { status, headers });
}

export function jsonResponse(
  body: unknown,
  status = 200,
  cacheSeconds = 180,
  opts?: {
    request?: Request;
    staleWhileRevalidate?: number;
    extraHeaders?: Record<string, string>;
  },
) {
  const serialized = JSON.stringify(body);
  const isCacheable = status >= 200 && status < 300 && cacheSeconds > 0;
  const etag = isCacheable ? computeEtag(serialized) : null;
  const swr = opts?.staleWhileRevalidate ?? 600;
  const cacheControl = isCacheable
    ? `public, max-age=${cacheSeconds}, stale-while-revalidate=${swr}`
    : "no-store";

  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": cacheControl,
    "Access-Control-Allow-Origin": "*",
    ...(etag ? { ETag: etag } : {}),
    ...(opts?.extraHeaders ?? {}),
  };

  if (etag && matchesIfNoneMatch(opts?.request, etag)) {
    return new Response(null, { status: 304, headers });
  }

  return new Response(serialized, { status, headers });
}

export function csvResponse(
  body: string,
  filename: string,
  cacheSeconds = 180,
  opts?: { request?: Request; extraHeaders?: Record<string, string> },
) {
  const etag = cacheSeconds > 0 ? computeEtag(body) : null;
  const headers: Record<string, string> = {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control":
      cacheSeconds > 0
        ? `public, max-age=${cacheSeconds}, stale-while-revalidate=600`
        : "no-store",
    "Access-Control-Allow-Origin": "*",
    ...(etag ? { ETag: etag } : {}),
    ...(opts?.extraHeaders ?? {}),
  };
  if (etag && matchesIfNoneMatch(opts?.request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}

export function parseYearParam(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const year = Number(raw);
  const maxYear = Math.max(2026, new Date().getUTCFullYear());
  if (!Number.isInteger(year) || year < 2008 || year > maxYear) return undefined;
  return year;
}
