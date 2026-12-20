import { ELIGIBILITY_MODEL_VERSION } from "./provenance.ts";
import type { DayCount } from "./types.ts";

export type EligibilityState =
  | "eligible"
  | "known_automation"
  | "suspected_automation"
  | "inactive"
  | "unavailable"
  | "human_reviewed"
  | "excluded_reviewed"
  | "suppressed";

export type EligibilityOverride = "human_reviewed" | "excluded_reviewed" | null;

export type EligibilityAssessment = {
  state: EligibilityState;
  /** True when the account should appear on public leaderboards. */
  eligibleForRanking: boolean;
  /** True only for high-precision automatic exclusions or explicit operator/owner actions. */
  autoExcluded: boolean;
  /** Backwards-compatible boolean (true only when excluded as automation). */
  isBot: boolean;
  /** Internal heuristic signal strength 0..1 (not a calibrated probability). */
  signalStrength: number;
  /** Backwards-compatible alias for signalStrength. */
  score: number;
  reasons: string[];
  modelVersion: string;
};

/** Exact well-known GitHub automation accounts (no substring false positives). */
const KNOWN_BOT_EXACT = new Set([
  "dependabot",
  "dependabot-preview",
  "renovate",
  "renovate-bot",
  "github-actions",
  "codecov",
  "codecov-io",
  "codecov-commenter",
  "mergify",
  "allcontributors",
  "greenkeeper",
  "imgbot",
  "snyk-bot",
  "semantic-release-bot",
  "pre-commit-ci",
  "bors",
  "kodiakhq",
  "stale",
  "depfu",
  "pyup-bot",
  "copilot",
  "copilot-swe-agent",
  "web-flow",
  "ghost",
]);

/** Only unambiguous suffix patterns — never matches ordinary surnames like "talbot" or "abbot". */
const EXPLICIT_BOT_APP_SUFFIX = /\[bot\]$/i;
const DASHED_BOT_SUFFIX = /(?:^|[-_])bot$/i;
const KNOWN_CI_PREFIXES = [
  "dependabot-",
  "renovate-",
  "github-actions",
  "snyk-",
  "mergify-",
  "semantic-release",
  "allcontributors",
  "greenkeeper-",
  "imgbot",
  "codecov-",
];

/**
 * Unambiguous known automation login (GitHub App `[bot]` suffix or verified
 * well-known CI account). Safe for automatic exclusion without false positives
 * on human names like `talbot`, `abbot`, `cabot`, or `botanist`.
 */
export function isKnownAutomationLogin(login: string): boolean {
  const lower = login.trim().toLowerCase();
  if (!lower) return false;
  if (EXPLICIT_BOT_APP_SUFFIX.test(lower)) return true;
  if (KNOWN_BOT_EXACT.has(lower)) return true;
  return KNOWN_CI_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Weak naming hint (e.g. `-bot` or `_bot` suffix). Treated strictly as a
 * supporting review signal, NEVER sufficient on its own to exclude an account.
 */
export function hasBotLikeLoginHint(login: string): boolean {
  const lower = login.trim().toLowerCase();
  if (!lower) return false;
  if (isKnownAutomationLogin(lower)) return true;
  return DASHED_BOT_SUFFIX.test(lower);
}

/**
 * Calibrated eligibility assessment (#15).
 *
 * Rules enforced by design:
 * - No account is excluded solely for high output, a naming substring,
 *   unavailable data, or inactivity.
 * - Missing/HTML-fallback typed totals (`null`) never trigger commit-firehose
 *   rules and never certify an account as human or bot.
 * - Borderline heuristics become `suspected_automation` (reviewable, stays
 *   visible with neutral disclosure) rather than silent exclusion.
 * - Automatic exclusion (`known_automation`) requires either an official bot
 *   account type / `[bot]` identity OR stacked independent non-human patterns
 *   with >= 2 signals and signalStrength >= 0.85.
 */
export function assessEligibility(input: {
  login: string;
  accountType?: "User" | "Bot" | "Organization" | string | null;
  days: DayCount[];
  commits?: number | null;
  pullRequests?: number | null;
  reviews?: number | null;
  issues?: number | null;
  distinctRepos?: number | null;
  completeness?: "complete" | "partial" | "calendar-only" | "capped" | "unavailable";
  suppressed?: boolean;
  override?: EligibilityOverride;
}): EligibilityAssessment {
  const base = { modelVersion: ELIGIBILITY_MODEL_VERSION };

  if (input.suppressed) {
    return {
      ...base,
      state: "suppressed",
      eligibleForRanking: false,
      autoExcluded: true,
      isBot: false,
      signalStrength: 0,
      score: 0,
      reasons: ["owner-suppressed"],
    };
  }

  if (input.override === "human_reviewed") {
    return {
      ...base,
      state: "human_reviewed",
      eligibleForRanking: true,
      autoExcluded: false,
      isBot: false,
      signalStrength: 0,
      score: 0,
      reasons: ["operator-human-reviewed"],
    };
  }

  if (input.override === "excluded_reviewed") {
    return {
      ...base,
      state: "excluded_reviewed",
      eligibleForRanking: false,
      autoExcluded: true,
      isBot: true,
      signalStrength: 1,
      score: 1,
      reasons: ["operator-excluded-reviewed"],
    };
  }

  if (
    input.accountType?.toLowerCase() === "bot" ||
    isKnownAutomationLogin(input.login)
  ) {
    return {
      ...base,
      state: "known_automation",
      eligibleForRanking: false,
      autoExcluded: true,
      isBot: true,
      signalStrength: 1,
      score: 1,
      reasons: [
        input.accountType?.toLowerCase() === "bot"
          ? "github-bot-type"
          : "known-automation-login",
      ],
    };
  }

  if (input.completeness === "unavailable" || input.days.length === 0) {
    return {
      ...base,
      state: "unavailable",
      eligibleForRanking: false,
      autoExcluded: false,
      isBot: false,
      signalStrength: 0,
      score: 0,
      reasons: ["unavailable-calendar-data"],
    };
  }

  const days = [...input.days].sort((a, b) => a.date.localeCompare(b.date));
  const total = days.reduce((s, d) => s + d.count, 0);
  if (total === 0) {
    return {
      ...base,
      state: "inactive",
      eligibleForRanking: true,
      autoExcluded: false,
      isBot: false,
      signalStrength: 0,
      score: 0,
      reasons: ["no-observed-contributions"],
    };
  }

  const reasons: string[] = [];
  let signalStrength = 0;

  if (hasBotLikeLoginHint(input.login)) {
    signalStrength += 0.25;
    reasons.push("dashed-bot-login-hint");
  }

  const active = days.filter((d) => d.count > 0);
  const activeRatio = active.length / days.length;
  const best = Math.max(...days.map((d) => d.count));

  // Signal 1: machine-regular constant cadence (e.g. cron job running 365/365)
  if (active.length >= 90) {
    const mean = total / active.length;
    const variance =
      active.reduce((s, d) => s + (d.count - mean) ** 2, 0) / active.length;
    const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
    if (activeRatio >= 0.98 && cv < 0.15 && mean <= 12) {
      signalStrength += 0.5;
      reasons.push("constant-cron-cadence");
    }

    const modeCount = new Map<number, number>();
    for (const d of active) {
      modeCount.set(d.count, (modeCount.get(d.count) ?? 0) + 1);
    }
    const modeShare = Math.max(...modeCount.values()) / active.length;
    if (activeRatio >= 0.95 && modeShare >= 0.92) {
      signalStrength += 0.45;
      reasons.push("identical-daily-count");
    }
  }

  // Signal 2: extreme single-day bulk dump (e.g. scripted history import)
  if (total >= 2_000 && best / total >= 0.7 && active.length <= 10) {
    signalStrength += 0.35;
    reasons.push("extreme-bulk-dump");
  } else if (total >= 500 && best / total >= 0.5) {
    signalStrength += 0.2;
    reasons.push("single-day-concentration");
  }

  // Signal 3: verified commit-only firehose (ONLY when typed GraphQL counts are known!)
  const typedKnown =
    input.commits !== null &&
    input.commits !== undefined &&
    input.pullRequests !== null &&
    input.pullRequests !== undefined &&
    input.reviews !== null &&
    input.reviews !== undefined &&
    input.issues !== null &&
    input.issues !== undefined;

  const collab = typedKnown
    ? (input.pullRequests ?? 0) + (input.reviews ?? 0) + (input.issues ?? 0)
    : null;

  if (typedKnown && (input.commits ?? 0) >= 8_000 && collab === 0) {
    signalStrength += 0.45;
    reasons.push("commit-only-firehose");
    if (
      input.distinctRepos !== null &&
      input.distinctRepos !== undefined &&
      input.distinctRepos <= 1
    ) {
      signalStrength += 0.25;
      reasons.push("single-repo-firehose");
    }
  }

  // Exculpatory human collaboration & ecosystem diversity evidence
  if (collab !== null) {
    if (collab >= 50) signalStrength = Math.max(0, signalStrength - 0.4);
    else if (collab >= 10) signalStrength = Math.max(0, signalStrength - 0.2);
  }
  if ((input.distinctRepos ?? 0) >= 5) {
    signalStrength = Math.max(0, signalStrength - 0.2);
  }

  signalStrength = Math.min(1, Number(signalStrength.toFixed(3)));

  // Automatic exclusion requires stacked independent behavioral signals (>= 0.85 and >= 2 reasons)
  const autoExcluded = signalStrength >= 0.85 && reasons.length >= 2;
  if (autoExcluded) {
    return {
      ...base,
      state: "known_automation",
      eligibleForRanking: false,
      autoExcluded: true,
      isBot: true,
      signalStrength,
      score: signalStrength,
      reasons,
    };
  }

  if (signalStrength >= 0.45) {
    return {
      ...base,
      state: "suspected_automation",
      eligibleForRanking: true,
      autoExcluded: false,
      isBot: false,
      signalStrength,
      score: signalStrength,
      reasons,
    };
  }

  return {
    ...base,
    state: "eligible",
    eligibleForRanking: true,
    autoExcluded: false,
    isBot: false,
    signalStrength,
    score: signalStrength,
    reasons,
  };
}

export function isEligibleState(state: string | null | undefined): boolean {
  return (
    state === "eligible" ||
    state === "human_reviewed" ||
    state === "suspected_automation" ||
    state === "inactive"
  );
}
