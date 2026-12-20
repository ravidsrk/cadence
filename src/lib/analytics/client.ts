/**
 * Privacy-first client telemetry emitter (#24).
 *
 * - Strictly honors browser DNT (`navigator.doNotTrack === "1"`),
 *   Global Privacy Control (`navigator.globalPrivacyControl === true`),
 *   and an explicit local opt-out toggle in `/settings`.
 * - Never sends usernames, private watchlists, tokens, emails, or commit text.
 * - Uses coarse referrer cohort only and fire-and-forget `sendBeacon`/`fetch`.
 */
import {
  classifyReferrerCohort,
  sanitizeTelemetryMetadata,
  sanitizeTelemetryRoute,
  type TelemetryEventName,
} from "./events";

const OPT_OUT_STORAGE_KEY = "cadence:telemetry-opt-out";
const sentDedupe = new Map<string, number>();

export function isTelemetryOptedOut(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
    if (nav.doNotTrack === "1" || nav.globalPrivacyControl === true) return true;
    return window.localStorage.getItem(OPT_OUT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setTelemetryOptOut(optOut: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (optOut) {
      window.localStorage.setItem(OPT_OUT_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(OPT_OUT_STORAGE_KEY);
    }
  } catch {
    // ignore storage quota / private-mode restrictions
  }
}

export function trackEvent(
  eventName: TelemetryEventName,
  metadata?: Record<string, string | number | boolean>,
  opts?: { dedupeKey?: string; dedupeMs?: number },
): void {
  if (typeof window === "undefined" || isTelemetryOptedOut()) return;

  const dedupeKey = opts?.dedupeKey ?? `${eventName}:${window.location.pathname}`;
  const dedupeMs = opts?.dedupeMs ?? 5_000;
  const now = Date.now();
  const prev = sentDedupe.get(dedupeKey);
  if (prev && now - prev < dedupeMs) return;
  sentDedupe.set(dedupeKey, now);

  const acquisitionCohort = classifyReferrerCohort(
    document.referrer,
    window.location.hostname,
  );
  const payload = JSON.stringify({
    eventName,
    route: sanitizeTelemetryRoute(window.location.pathname) ?? "/",
    metadata: sanitizeTelemetryMetadata({
      ...metadata,
      acquisitionCohort,
    }),
  });

  try {
    if (typeof navigator.sendBeacon === "function") {
      const blob = new Blob([payload], { type: "application/json" });
      if (navigator.sendBeacon("/api/telemetry", blob)) return;
    }
    void fetch("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Never impact UX on telemetry error
  }
}
