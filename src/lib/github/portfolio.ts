/**
 * Pure contribution portfolio data model & role breakdown (#18).
 *
 * Explicitly distinguishes PRs opened, PRs merged, reviews submitted, issues
 * opened/closed, and releases — never double-counting a PR opened and merged
 * as identical calendar events, and never exposing private repository names.
 */
import type { DataCompleteness } from "./provenance.ts";

export type PortfolioItemKind =
  | "pr_merged"
  | "pr_opened"
  | "review"
  | "issue"
  | "release";

export type PortfolioItem = {
  id: string;
  kind: PortfolioItemKind;
  title: string;
  repo: string;
  htmlUrl: string;
  occurredAt: string; // ISO timestamp
  number?: number | null;
  state?: string | null;
};

export type PortfolioCounts = {
  prsOpened: number | null;
  prsMerged: number | null;
  reviewsSubmitted: number | null;
  issuesParticipated: number | null;
  releasesPublished: number | null;
};

export type PortfolioRoleSummary = {
  primaryRole: "Reviewer" | "Maintainer" | "Builder" | "Triager" | "Balanced";
  highlights: string[];
};

export type ContributionPortfolio = {
  username: string;
  windowDays: number;
  from: string;
  to: string;
  observedAt: string;
  completeness: DataCompleteness;
  notes: string[];
  counts: PortfolioCounts;
  roleSummary: PortfolioRoleSummary;
  items: PortfolioItem[];
};

const PUBLIC_GITHUB_URL_RE = /^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+\//;

/** Ensure zero private repository items or malformed URLs enter public output (#18). */
export function sanitizePublicPortfolioItems(items: PortfolioItem[]): PortfolioItem[] {
  const seen = new Set<string>();
  const out: PortfolioItem[] = [];
  for (const item of items) {
    if (!item.htmlUrl || !PUBLIC_GITHUB_URL_RE.test(item.htmlUrl)) continue;
    const dedupeKey = `${item.kind}:${item.htmlUrl}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(item);
  }
  return out.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
}

/**
 * Derive an interpretable role summary from observed public activity without
 * penalizing reviewers or maintainers who have lower raw commit totals (#18).
 */
export function summarizePortfolioRole(counts: PortfolioCounts): PortfolioRoleSummary {
  const merged = counts.prsMerged ?? 0;
  const opened = counts.prsOpened ?? 0;
  const reviews = counts.reviewsSubmitted ?? 0;
  const issues = counts.issuesParticipated ?? 0;
  const releases = counts.releasesPublished ?? 0;

  const highlights: string[] = [];
  if (reviews > 0) {
    highlights.push(`${reviews} public PR review${reviews === 1 ? "" : "s"} submitted`);
  }
  if (merged > 0) {
    highlights.push(`${merged} public PR${merged === 1 ? "" : "s"} merged`);
  }
  if (opened > 0 && opened !== merged) {
    highlights.push(`${opened} public PR${opened === 1 ? "" : "s"} opened`);
  }
  if (issues > 0) {
    highlights.push(`${issues} public issue${issues === 1 ? "" : "s"} opened or triaged`);
  }
  if (releases > 0) {
    highlights.push(`${releases} public release${releases === 1 ? "" : "s"} shipped`);
  }

  let primaryRole: PortfolioRoleSummary["primaryRole"] = "Balanced";
  if (reviews >= Math.max(5, merged * 1.25)) {
    primaryRole = "Reviewer";
  } else if (releases >= 2 || (reviews >= 3 && issues >= 5)) {
    primaryRole = "Maintainer";
  } else if (issues >= Math.max(6, merged * 1.5)) {
    primaryRole = "Triager";
  } else if (merged + opened > 0) {
    primaryRole = "Builder";
  }

  if (highlights.length === 0) {
    highlights.push("No public PR, review, issue, or release events observed in this window.");
  }

  return { primaryRole, highlights };
}
