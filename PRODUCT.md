# Product Context: Cadence

## What It Is

Cadence (`git-cadence.grok.me`) is a public GitHub shipping intelligence observatory. It transforms any public developer's contribution history into an interactive 3D isometric skyline, an accessible 2D heatmap calendar, a versioned `v1` 0–100 Composite Cadence Score across four weighted pillars (35 Consistency, 25 Streak Durability, 25 Log Output, 15 Anti-Spike Rhythm), an optional Weekly Sustainable Rhythm view, source-linked weekly & annual recaps, public collaboration portfolios, private browser-local watchlists, and an authoritative server-ranked leaderboard.

## Who It Serves

- **Open-source maintainers and software engineers** who want to inspect, revisit weekly, benchmark, and reliably share their shipping and review rhythm in GitHub READMEs, portfolios, and social posts.
- **Developer communities** comparing collective shipping and review rhythm across public GitHub ecosystems with explicit membership and opt-out controls.

## Core Surfaces

- **Dashboard (`/` and `/$username` / `/u/$username`)**: 3D/2D contribution skyline with keyboard, reduced-motion, and data-table accessibility, daily public commits vs merged PRs, 4-pillar score, Weekly Sustainable Rhythm, 30-day public Contribution Portfolio, and snapshot rank history.
- **Weekly & Annual Recaps (`/$username/week` and `/$username/$year`)**: Deterministic source-linked weekly change summaries with comparable prior weeks and annual shipping summaries.
- **Leaderboard (`/board`)**: Server-ranked SQL leaderboard across `7D`, `30D`, `90D`, `12M`, single-day mode (`?d=YYYY-MM-DD`), and multi-label public-repository language cohorts (`cohorts-v2`), paginated with stable keyset cursors and compact 28-day sparkline rows (no global 10,000-profile cap).
- **Compare & Private Watchlist (`/compare` and `/compare/$a/$b`)**: Side-by-side 4-pillar comparison, dual 3D skylines, local-browser private watchlists, and evidence-based suggested nearby peers.
- **Coverage & Benchmark (`/coverage`)**: Live index population, freshness percentiles, discovery channel counts, held-out known-positive recall benchmark, and unindexed account lookup/enqueue.
- **Controls & Digests (`/settings`)**: Immutable-GitHub-ID ownership verification, bounded refresh requests, automation appeals/corrections, persistent indexing suppression, and opt-in verified weekly digests with deterministic preview and one-click unsubscribe.
- **Pilot Community Boards (`/communities`)**: Opt-in collective activity views with explicit documented membership.
- **Versioned API & Durable Embeds (`/api/v1/leaderboard`, `/api/v1/profiles/$username`, `/api/badge/$`, `/api/card/$`, `/api/heatmap/$`)**: Authoritative JSON/CSV snapshots, strong `ETag`/304 headers, last-good Postgres fallback badging, and a least-privilege static GitHub Actions exporter.

## Scope & Integrity Boundaries

Leaderboard ranks describe a defined eligible indexed population at an observation time and metric version—never an exhaustive ranking of all GitHub accounts. The Cadence score describes observed contribution rhythm only and never measures code quality, employer performance, or causal AI productivity. Research-gated prototypes (experimental collaboration graph scoring and grounded AI narration) remain isolated outside production ranking and deterministic recaps.
