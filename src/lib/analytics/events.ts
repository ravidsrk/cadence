/**
 * Privacy-aware first-party product measurement contract (#24).
 *
 * Explicitly defines:
 * - Activated visitor = successful `profile_view` plus at least one intentional
 *   `day_inspect`, `compare_view`, or `export_success` event in the same session.
 * - Strict allowlist of event names and metadata keys so tokens, commit text,
 *   raw emails, raw IPs, and private watchlist membership can NEVER be logged.
 */

export const ALLOWED_TELEMETRY_EVENTS = [
  "profile_view",
  "day_inspect",
  "compare_view",
  "export_success",
  "recap_view",
  "board_view",
  "coverage_view",
  "feedback_submit",
] as const;

export type TelemetryEventName = (typeof ALLOWED_TELEMETRY_EVENTS)[number];

export type AcquisitionCohort =
  | "direct"
  | "github"
  | "search"
  | "social"
  | "other";

const ALLOWED_META_KEYS = new Set([
  "surface",
  "window",
  "format",
  "view",
  "cohort",
  "acquisitionCohort",
  "helpful",
  "roleBand",
  "theme",
  "consent",
  "retentionDays",
]);

export type TelemetryInput = {
  eventName: TelemetryEventName;
  route?: string;
  metadata?: Record<string, string | number | boolean>;
};

export function isAllowedEventName(raw: unknown): raw is TelemetryEventName {
  return (
    typeof raw === "string" &&
    (ALLOWED_TELEMETRY_EVENTS as readonly string[]).includes(raw)
  );
}

/**
 * Derive a coarse acquisition cohort from referrer hostname only (never stores
 * full referrer URLs, query parameters, or tokens).
 */
export function classifyReferrerCohort(
  referrer: string | null | undefined,
  currentHost?: string | null,
): AcquisitionCohort {
  if (!referrer || !referrer.trim()) return "direct";
  try {
    const host = new URL(referrer).hostname.toLowerCase();
    if (currentHost && host === currentHost.toLowerCase()) return "direct";
    if (host === "github.com" || host.endsWith(".github.com") || host.endsWith(".github.io")) {
      return "github";
    }
    if (
      host.includes("google.") ||
      host.includes("bing.com") ||
      host.includes("duckduckgo.com") ||
      host.includes("kagi.com") ||
      host.includes("search.brave.com")
    ) {
      return "search";
    }
    if (
      host === "x.com" ||
      host.endsWith(".x.com") ||
      host === "twitter.com" ||
      host === "t.co" ||
      host.includes("bsky.app") ||
      host.includes("mastodon.") ||
      host.includes("news.ycombinator.com") ||
      host.includes("reddit.com") ||
      host.includes("linkedin.com")
    ) {
      return "social";
    }
    return "other";
  } catch {
    return "other";
  }
}

/**
 * Strip disallowed keys and redact anything resembling a token, email, or
 * private identifier before writing to storage (#24).
 */
export function sanitizeTelemetryMetadata(
  raw: Record<string, unknown> | undefined | null,
): Record<string, string | number | boolean> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOWED_META_KEYS.has(k)) continue;
    if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      out[k] = v;
    } else if (typeof v === "string") {
      const cleaned = v.trim().slice(0, 64);
      // Reject emails, bearer tokens, or URLs with credentials
      if (/@/.test(cleaned) || /ghp_|github_pat_|bearer\s|https?:\/\//i.test(cleaned)) {
        continue;
      }
      out[k] = cleaned;
    }
  }
  return out;
}

export function sanitizeTelemetryRoute(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  // Normalize dynamic profile paths so visitor browsing history is aggregated by surface type
  const path = raw.split("?", 1)[0]?.trim().slice(0, 120) ?? "";
  if (!path.startsWith("/")) return null;
  if (
    path === "/" ||
    path.startsWith("/board") ||
    path.startsWith("/docs") ||
    path.startsWith("/coverage") ||
    path.startsWith("/communities") ||
    path.startsWith("/settings")
  ) {
    return path;
  }
  if (path.startsWith("/compare")) return "/compare";
  if (path.endsWith("/week")) return "/:username/week";
  return "/:username";
}
