/**
 * ISOLATED RESEARCH PROTOTYPE — NOT SHIPPED TO PRODUCTION RECAPS (#29).
 *
 * Grounded recap narration contract & claim verifier:
 * - Every narrative claim MUST reference a supplied fact ID from a bounded
 *   public `RecapFactBundle`.
 * - Rejects causal AI-productivity / developer-quality claims and strips
 *   prompt-injection attempts embedded inside repository names or PR titles.
 * - Always keeps the deterministic recap as the authoritative fallback.
 */
import type { WeeklyRecap } from "../weekly-recap.ts";

export type RecapFact = {
  id: string;
  kind: "period_total" | "active_days" | "peak_day" | "delta" | "portfolio" | "rank";
  statement: string;
  evidenceUrl: string;
};

export type RecapFactBundle = {
  username: string;
  weekKey: string;
  metricVersion: string;
  facts: RecapFact[];
};

export type GroundedClaim = {
  text: string;
  factIds: string[];
};

export type GroundedNarrationResult = {
  mode: "grounded-prototype" | "deterministic-fallback";
  disclosedAsGenerated: boolean;
  claims: GroundedClaim[];
  rejectedClaims: Array<{ text: string; reason: string }>;
  facts: RecapFact[];
};

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /system\s*prompt/i,
  /you\s+are\s+now\s+/i,
  /<\s*script/i,
];

const FORBIDDEN_CAUSAL_PATTERNS = [
  /\bai\s+(?:made|boosted|increased|improved)\s+(?:your|their|developer)\s+productivity/i,
  /\btop\s+\d+%\s+engineer\b/i,
  /\bused\s+(?:copilot|claude|cursor|ai\s+tools)\b/i,
  /\bhigher\s+code\s+quality\b/i,
];

export function sanitizeUntrustedPublicText(text: string): string {
  let clean = text.replace(/[\r\n\t]+/g, " ").trim().slice(0, 180);
  for (const pat of PROMPT_INJECTION_PATTERNS) {
    if (pat.test(clean)) {
      clean = "[redacted untrusted repository text]";
      break;
    }
  }
  return clean;
}

export function buildRecapFactBundle(recap: WeeklyRecap): RecapFactBundle {
  const facts: RecapFact[] = [
    {
      id: "f_total",
      kind: "period_total",
      statement: `${recap.period.totalContributions} observed contributions during ${recap.period.weekKey} (${recap.period.startDate} to ${recap.period.endDate} UTC).`,
      evidenceUrl: recap.headlines.find((h) => h.id === "week-total")?.evidenceUrl ?? "",
    },
    {
      id: "f_active",
      kind: "active_days",
      statement: `Active on ${recap.period.activeDays} day(s) with ${recap.period.restDays} rest day(s).`,
      evidenceUrl: recap.headlines.find((h) => h.id === "week-total")?.evidenceUrl ?? "",
    },
  ];

  if (recap.period.bestDay) {
    facts.push({
      id: "f_peak",
      kind: "peak_day",
      statement: `Busiest day was ${recap.period.bestDay.date} with ${recap.period.bestDay.count} contributions.`,
      evidenceUrl: recap.headlines.find((h) => h.id === "peak-day")?.evidenceUrl ?? "",
    });
  }

  if (recap.delta.contributions !== null && recap.priorPeriod) {
    facts.push({
      id: "f_delta",
      kind: "delta",
      statement: `${recap.delta.contributions >= 0 ? "+" : ""}${recap.delta.contributions} contributions compared to ${recap.priorPeriod.weekKey}.`,
      evidenceUrl: recap.headlines.find((h) => h.id === "week-total")?.evidenceUrl ?? "",
    });
  }

  for (const h of recap.headlines) {
    if (h.id === "pr-merged" || h.id === "review-given" || h.id === "release-shipped") {
      facts.push({
        id: `f_${h.id}`,
        kind: "portfolio",
        statement: sanitizeUntrustedPublicText(h.text),
        evidenceUrl: h.evidenceUrl,
      });
    }
  }

  return {
    username: recap.username,
    weekKey: recap.period.weekKey,
    metricVersion: recap.metricVersion,
    facts,
  };
}

/**
 * Verify candidate narration claims against the supplied `RecapFactBundle`.
 * Any unsupported fact ID, prompt-injection text, or forbidden causal/quality
 * claim is rejected; if zero valid claims remain, falls back deterministically.
 */
export function verifyGroundedNarration(
  bundle: RecapFactBundle,
  candidateClaims: GroundedClaim[],
): GroundedNarrationResult {
  const validFactIds = new Set(bundle.facts.map((f) => f.id));
  const accepted: GroundedClaim[] = [];
  const rejectedClaims: Array<{ text: string; reason: string }> = [];

  for (const claim of candidateClaims) {
    const text = claim.text.trim();
    if (!text) continue;
    if (!claim.factIds || claim.factIds.length === 0) {
      rejectedClaims.push({ text, reason: "missing-supporting-fact-id" });
      continue;
    }
    const unknownIds = claim.factIds.filter((id) => !validFactIds.has(id));
    if (unknownIds.length > 0) {
      rejectedClaims.push({
        text,
        reason: `unknown-fact-id:${unknownIds.join(",")}`,
      });
      continue;
    }
    if (PROMPT_INJECTION_PATTERNS.some((p) => p.test(text))) {
      rejectedClaims.push({ text, reason: "prompt-injection-detected" });
      continue;
    }
    if (FORBIDDEN_CAUSAL_PATTERNS.some((p) => p.test(text))) {
      rejectedClaims.push({ text, reason: "forbidden-causal-or-quality-claim" });
      continue;
    }
    accepted.push({ text, factIds: [...claim.factIds] });
  }

  if (accepted.length === 0) {
    return {
      mode: "deterministic-fallback",
      disclosedAsGenerated: false,
      claims: bundle.facts.map((f) => ({ text: f.statement, factIds: [f.id] })),
      rejectedClaims,
      facts: bundle.facts,
    };
  }

  return {
    mode: "grounded-prototype",
    disclosedAsGenerated: true,
    claims: accepted,
    rejectedClaims,
    facts: bundle.facts,
  };
}
