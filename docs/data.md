# Data, provenance, and privacy

Cadence reads public GitHub data only and never asks visitors for private repository permissions. To power fast server-ranked leaderboards, daily rank-history snapshots, and outage-resilient README embeds, Cadence stores **public indexed profile metrics and snapshots** in PostgreSQL (and uses an embedded PGLite fallback for local development/preview).

## Data sources and field-level provenance

Every stored observation carries explicit provenance metadata (`dataSource`, `visibilityScope`, `completeness`, `observedAt`, `metricVersion`):

- **Batched GitHub GraphQL (`graphql` / `graphql-90d`)** — Primary indexer path hydrating daily contribution calendars, follower counts, immutable GitHub numeric `databaseId`, public repository primary languages, and typed totals (`totalCommitContributions`, `totalPullRequestContributions` [PRs opened], `totalPullRequestReviewContributions`, `totalIssueContributions`, `restrictedContributionsCount`).
- **GitHub Contribution Calendar HTML (`html-calendar`) & JSON Mirror (`jogruber-mirror`)** — Fallback path when GraphQL is unavailable. Unavailable typed breakdowns are stored as `null` (never fabricated zeros) and never overwrite complete GraphQL totals already on file.
- **Daily Commit & Merged PR Split** — Public GitHub search scoped to `is:public` / sanitized before caching so private repository names, commit messages, and PR titles never leak.
- **Discovery Lanes (`query v2`)** — Multi-lane ClickHouse GH Archive public event stream (PRs, reviews, issues, single-repo specialists, general), checkpointed follower-stratified search (including sub-1,000 follower partitions), GitHub Trending, and organic lookups. Push events are used strictly as discovery signals, never equated with commit totals.

## What stays strictly in this browser

- **Private watchlists (`/compare`)** are stored only in `localStorage` (`cadence:private-watchlist:v1`). They are never sent in shared URLs, public APIs, or telemetry.
- **Recent profile shortcut & view preference** are stored in `localStorage`. Clear site data to remove them.

## Telemetry and DNT

Cadence uses a minimal, privacy-aware first-party event allowlist (`profile_view`, `day_inspect`, `compare_view`, `export_success`, `recap_view`) to measure activation and return baselines. It honors `DNT: 1` / `Sec-GPC: 1`, stores zero raw IPs, emails, tokens, commit text, or watchlist membership, and prunes events after 90 days.

## Ownership verification and persistent suppression

Any developer can verify profile ownership at `/settings` (bound server-side to their immutable GitHub numeric `databaseId`, surviving username renames) to:
- Request a bounded refresh
- Appeal an automation classification or submit a data correction
- **Suppress public indexing** — persists across all write paths and rediscovery lanes, removes the account from `/board` and `/api/v1/*`, and returns HTTP `410` (`no-store`) on public embed/badge endpoints.

## Time zones and visibility limits

- Heatmap days follow GitHub's contribution calendar; weekly recaps use ISO-8601 Mon–Sun UTC weeks.
- Anonymous restricted counts appear on the contribution calendar only when a user enables GitHub's *"Include private contributions on my profile"* setting.
- Public archives omit private repositories. Ranks apply strictly to the eligible indexed population observed at the stated timestamp and metric version.
