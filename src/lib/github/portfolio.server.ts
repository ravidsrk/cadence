/**
 * Bounded, cached on-demand public contribution portfolio loader (#18).
 *
 * Fetches public PRs opened, PRs merged, PR reviews submitted, issues, and
 * recent public releases with independent timestamps and explicit completeness
 * labels. Never exposes private repository names or private activity.
 */
import {
  sanitizePublicPortfolioItems,
  summarizePortfolioRole,
  type ContributionPortfolio,
  type PortfolioItem,
} from "./portfolio";
import type { DataCompleteness } from "./provenance";

const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 150;
const portfolioCache = new Map<
  string,
  { at: number; value: ContributionPortfolio }
>();

function isoMinusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

type SearchIssueResult = {
  total_count?: number;
  incomplete_results?: boolean;
  items?: Array<{
    number?: number;
    title?: string;
    html_url?: string;
    state?: string;
    created_at?: string;
    updated_at?: string;
    closed_at?: string | null;
    pull_request?: { merged_at?: string | null };
    repository_url?: string;
  }>;
};

type PublicEventItem = {
  id?: string;
  type?: string;
  public?: boolean;
  created_at?: string;
  repo?: { name?: string };
  payload?: {
    action?: string;
    release?: {
      tag_name?: string;
      name?: string;
      html_url?: string;
    };
  };
};

function repoFromUrl(repoUrl: string | undefined, htmlUrl: string): string {
  if (repoUrl) {
    const m = repoUrl.match(/\/repos\/([^/]+\/[^/]+)$/);
    if (m?.[1]) return m[1];
  }
  const m = htmlUrl.match(/github\.com\/([^/]+\/[^/]+)\//);
  return m?.[1] ?? "repository";
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "CadencePortfolio/1.0",
  };
  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN)?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function fetchGithubJson<T>(url: string): Promise<{ status: number; body: T | null }> {
  try {
    const res = await fetch(url, {
      headers: githubHeaders(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { status: res.status, body: null };
    return { status: res.status, body: (await res.json()) as T };
  } catch {
    return { status: 503, body: null };
  }
}

export async function fetchContributionPortfolio(input: {
  username: string;
  today: string;
  windowDays?: number;
}): Promise<ContributionPortfolio> {
  const username = input.username.trim();
  const windowDays = Math.min(90, Math.max(7, input.windowDays ?? 30));
  const from = isoMinusDays(input.today, windowDays - 1);
  const to = input.today;
  const cacheKey = `portfolio:v1:${username.toLowerCase()}:${from}:${to}`;
  const hit = portfolioCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.value;
  }

  // Strictly scope every GitHub Search query to `is:public` so private repo data can NEVER leak (#18)
  const mergedQ = `is:public is:pr is:merged author:${username} merged:${from}..${to}`;
  const openedQ = `is:public is:pr author:${username} created:${from}..${to}`;
  const reviewedQ = `is:public is:pr reviewed-by:${username} -author:${username} updated:${from}..${to}`;
  const issuesQ = `is:public is:issue author:${username} created:${from}..${to}`;

  const searchUrl = (q: string, perPage = 10) =>
    `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${perPage}`;

  const [mergedRes, openedRes, reviewRes, issueRes, eventsRes] =
    await Promise.all([
      fetchGithubJson<SearchIssueResult>(searchUrl(mergedQ, 10)),
      fetchGithubJson<SearchIssueResult>(searchUrl(openedQ, 8)),
      fetchGithubJson<SearchIssueResult>(searchUrl(reviewedQ, 10)),
      fetchGithubJson<SearchIssueResult>(searchUrl(issuesQ, 8)),
      fetchGithubJson<PublicEventItem[]>(
        `https://api.github.com/users/${encodeURIComponent(username)}/events/public?per_page=30`,
      ),
    ]);

  const notes: string[] = [];
  let anyFailed = false;
  let anyCapped = false;

  const checkSearch = (
    res: { status: number; body: SearchIssueResult | null },
    label: string,
  ): number | null => {
    if (res.status === 403 || res.status === 429) {
      anyFailed = true;
      notes.push(`${label} search was rate-limited by GitHub.`);
      return null;
    }
    if (res.status >= 400 || !res.body) {
      anyFailed = true;
      notes.push(`${label} search was temporarily unavailable.`);
      return null;
    }
    const count = res.body.total_count ?? res.body.items?.length ?? 0;
    if (res.body.incomplete_results || count > 1000) {
      anyCapped = true;
      notes.push(`${label} results were capped by GitHub Search.`);
    }
    return count;
  };

  const prsMerged = checkSearch(mergedRes, "Merged PR");
  const prsOpened = checkSearch(openedRes, "Opened PR");
  const reviewsSubmitted = checkSearch(reviewRes, "PR review");
  const issuesParticipated = checkSearch(issueRes, "Issue");

  const rawItems: PortfolioItem[] = [];
  const mergedUrls = new Set<string>();

  for (const item of mergedRes.body?.items ?? []) {
    const url = item.html_url ?? "";
    if (!url) continue;
    mergedUrls.add(url);
    rawItems.push({
      id: `pr_merged:${url}`,
      kind: "pr_merged",
      title: (item.title ?? "Merged pull request").slice(0, 140),
      repo: repoFromUrl(item.repository_url, url),
      htmlUrl: url,
      occurredAt:
        item.pull_request?.merged_at ??
        item.closed_at ??
        item.updated_at ??
        `${to}T00:00:00Z`,
      number: item.number ?? null,
      state: "merged",
    });
  }

  for (const item of openedRes.body?.items ?? []) {
    const url = item.html_url ?? "";
    // Avoid duplicating the exact same PR in both opened & merged list rows (#18)
    if (!url || mergedUrls.has(url)) continue;
    rawItems.push({
      id: `pr_opened:${url}`,
      kind: "pr_opened",
      title: (item.title ?? "Pull request").slice(0, 140),
      repo: repoFromUrl(item.repository_url, url),
      htmlUrl: url,
      occurredAt: item.created_at ?? `${to}T00:00:00Z`,
      number: item.number ?? null,
      state: item.state ?? "open",
    });
  }

  for (const item of reviewRes.body?.items ?? []) {
    const url = item.html_url ?? "";
    if (!url) continue;
    rawItems.push({
      id: `review:${url}`,
      kind: "review",
      title: (item.title ?? "Reviewed pull request").slice(0, 140),
      repo: repoFromUrl(item.repository_url, url),
      htmlUrl: url,
      occurredAt: item.updated_at ?? item.created_at ?? `${to}T00:00:00Z`,
      number: item.number ?? null,
      state: "reviewed",
    });
  }

  for (const item of issueRes.body?.items ?? []) {
    const url = item.html_url ?? "";
    if (!url) continue;
    rawItems.push({
      id: `issue:${url}`,
      kind: "issue",
      title: (item.title ?? "Issue").slice(0, 140),
      repo: repoFromUrl(item.repository_url, url),
      htmlUrl: url,
      occurredAt: item.created_at ?? `${to}T00:00:00Z`,
      number: item.number ?? null,
      state: item.state ?? "open",
    });
  }

  let releasesPublished: number | null = null;
  if (eventsRes.status < 400 && Array.isArray(eventsRes.body)) {
    let relCount = 0;
    for (const ev of eventsRes.body) {
      if (ev.public === false) continue;
      if (ev.type !== "ReleaseEvent") continue;
      const dateStr = (ev.created_at ?? "").slice(0, 10);
      if (dateStr < from || dateStr > to) continue;
      relCount += 1;
      const htmlUrl =
        ev.payload?.release?.html_url ??
        (ev.repo?.name ? `https://github.com/${ev.repo.name}/releases` : "");
      if (htmlUrl) {
        rawItems.push({
          id: `release:${ev.id ?? htmlUrl}`,
          kind: "release",
          title: (
            ev.payload?.release?.name ||
            ev.payload?.release?.tag_name ||
            "Release published"
          ).slice(0, 140),
          repo: ev.repo?.name ?? "repository",
          htmlUrl,
          occurredAt: ev.created_at ?? `${to}T00:00:00Z`,
          state: "published",
        });
      }
    }
    releasesPublished = relCount;
  } else {
    anyFailed = true;
    notes.push("Public events feed was unavailable for recent releases.");
  }

  const counts = {
    prsOpened,
    prsMerged,
    reviewsSubmitted,
    issuesParticipated,
    releasesPublished,
  };

  const completeness: DataCompleteness = anyFailed
    ? "partial"
    : anyCapped
      ? "capped"
      : "complete";

  const value: ContributionPortfolio = {
    username,
    windowDays,
    from,
    to,
    observedAt: new Date().toISOString(),
    completeness,
    notes,
    counts,
    roleSummary: summarizePortfolioRole(counts),
    items: sanitizePublicPortfolioItems(rawItems).slice(0, 32),
  };

  portfolioCache.delete(cacheKey);
  portfolioCache.set(cacheKey, { at: Date.now(), value });
  if (portfolioCache.size > CACHE_MAX) {
    const oldest = portfolioCache.keys().next().value;
    if (oldest !== undefined) portfolioCache.delete(oldest);
  }
  return value;
}
