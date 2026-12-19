/**
 * ISOLATED RESEARCH PROTOTYPE — NOT WIRED INTO PRODUCTION RANKING (#28).
 *
 * Evaluates interpretable collaboration & downstream-impact signals against
 * simple activity baselines while measuring sensitivity to popular repos,
 * self-interaction, bots, and suspected fake-star spikes.
 *
 * Go/No-Go gate: do not alter production Cadence ranking unless held-out
 * evaluation demonstrates clear value over simple baselines with acceptable
 * bias and cost.
 */

export type CollaborationObservation = {
  username: string;
  reviewsOnOthersPrs: number;
  mergedPrsInExternalRepos: number;
  issuesTriagedInExternalRepos: number;
  selfRepoStars: number;
  /** Ratio of stars arriving in anomalous single-day spikes (0..1). */
  suspectedStarSpikeRatio: number;
  /** Fraction of interactions with known automation accounts (0..1). */
  botInteractionShare: number;
  distinctCollaborators: number;
  observedWindowDays: number;
};

export type CollaborationEvaluation = {
  username: string;
  simpleBaselineCount: number;
  /** Damped collaboration score (0..100), explicitly excluding raw star inflation & bot loops. */
  experimentalScore: number;
  observedRelationships: string[];
  missingContext: string[];
  biasWarnings: string[];
  uncertainty: "low" | "medium" | "high";
};

export function evaluateCollaborationSignals(
  obs: CollaborationObservation,
): CollaborationEvaluation {
  const simpleBaselineCount =
    obs.reviewsOnOthersPrs +
    obs.mergedPrsInExternalRepos +
    obs.issuesTriagedInExternalRepos;

  // Discount interactions with automation accounts so bot ping-pong doesn't inflate score
  const humanFactor = Math.max(0, 1 - Math.min(1, obs.botInteractionShare));
  const reviewSignal = Math.log10(1 + obs.reviewsOnOthersPrs * humanFactor) * 32;
  const externalMergeSignal =
    Math.log10(1 + obs.mergedPrsInExternalRepos * humanFactor) * 28;
  const triageSignal =
    Math.log10(1 + obs.issuesTriagedInExternalRepos * humanFactor) * 16;
  const breadthSignal = Math.log10(1 + obs.distinctCollaborators) * 24;

  // Stars are intentionally NOT weighted into the score due to manipulation sensitivity (He et al., 2025)
  const rawScore = reviewSignal + externalMergeSignal + triageSignal + breadthSignal;
  const experimentalScore = Math.min(100, Math.max(0, Math.round(rawScore)));

  const biasWarnings: string[] = [];
  if (obs.suspectedStarSpikeRatio >= 0.4) {
    biasWarnings.push(
      "Repository star spike anomaly detected; stars excluded from experimental collaboration score.",
    );
  }
  if (obs.botInteractionShare >= 0.3) {
    biasWarnings.push(
      `High automation interaction share (${Math.round(obs.botInteractionShare * 100)}%) discounted.`,
    );
  }
  if (obs.distinctCollaborators <= 1 && simpleBaselineCount > 0) {
    biasWarnings.push(
      "Single-collaborator or self-interaction scope; cross-team collaboration cannot be inferred.",
    );
  }

  const uncertainty: CollaborationEvaluation["uncertainty"] =
    obs.observedWindowDays < 30 || simpleBaselineCount < 3
      ? "high"
      : biasWarnings.length > 0
        ? "medium"
        : "low";

  return {
    username: obs.username,
    simpleBaselineCount,
    experimentalScore,
    observedRelationships: [
      "Public PR reviews submitted on other authors' PRs",
      "Public PRs merged into external repositories",
      "Public issue participation across external repositories",
    ],
    missingContext: [
      "Private repository code reviews and architecture mentorship",
      "Offline design discussions, incident response, and documentation outside GitHub",
      "Code quality or downstream business value of individual changes",
    ],
    biasWarnings,
    uncertainty,
  };
}
