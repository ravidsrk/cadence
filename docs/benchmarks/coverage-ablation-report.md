# Live Discovery Coverage & Held-Out Recall Ablation Report (#11)

- **Evaluated at:** 2026-12-20T07:50:32.022Z
- **Benchmark manifest:** `benchmark-2026-10-v1` (curated 2026-10-20, 6 tuning / 14 frozen held-out)
- **Query version:** `v3` · **Metric version:** `v1`
- **Reproduce:** `GITHUB_TOKEN="$(gh auth token)" node scripts/run-coverage-ablation.mjs`

> **Scope disclosure:** Known-positive recall over a curated, stratified benchmark across high/low followers, languages, and single/multi-repo maintainers. This is NOT an estimate of all-GitHub recall.

## 1. Live Discovery Channel Yield

| Channel | Raw discovered | Unique handles | Latency (ms) | Notes |
| --- | ---: | ---: | ---: | --- |
| ClickHouse GH Archive (5 independent lanes) | 2394 | 1721 | 31700 | clickhouse-maintainers=400, clickhouse-prs=397, clickhouse-reviews=400, clickhouse-issues=400, clickhouse-single-repo=400, clickhouse=397 |
| Checkpointed GitHub Follower Sweep (GraphQL Search, 100/page) | 411 | 411 | 25007 | bounded 12-page sweep across 5 partition visits |
| Starred OSS Repository Maintainers (6 languages, owners + committers) | 806 | 789 | 35004 | typescript=221, python=251, rust=213, go=121 |
| GitHub Trending Developers & Repositories | 60 | 51 | 23302 | daily + weekly across all/ts/py/rust/go |
| Bootstrap Seed Roster (BOARD_SEEDS) | 16 | 16 | 0 | Initial bootstrap roster (separated in organic-only ablation below) |

## 2. Source Ablation Matrix (Frozen Held-Out Split, n = 14)

| Ablation | Unique candidates | Cross-source dupes | Tuning Recall | Held-Out Recall | Missed Held-Out Accounts |
| --- | ---: | ---: | ---: | ---: | --- |
| ClickHouse 6-lanes only (incl. starred OSS maintainers) | 1721 | 0 | 0/6 (0%) | **1/14 (7%)** | `@dtolnay`, `@evanw`, `@rich-harris`, `@yyx990803`, `@gaearon`, `@tannerlinsley`, `@shadcn`, `@rauchg`, `@karpathy`, `@ravidsrk`, `@jonhoo`, `@hynek`, `@dominikh` |
| Follower sweep only (12 pages @ 100/page) | 411 | 0 | 6/6 (100%) | **10/14 (71%)** | `@ravidsrk`, `@charliermarsh`, `@hynek`, `@dominikh` |
| Starred OSS repo maintainers only (6 languages, 2 pages/lang) | 789 | 0 | 2/6 (33%) | **3/14 (21%)** | `@dtolnay`, `@evanw`, `@rich-harris`, `@gaearon`, `@tannerlinsley`, `@shadcn`, `@rauchg`, `@ravidsrk`, `@jonhoo`, `@hynek`, `@dominikh` |
| Trending only | 51 | 0 | 0/6 (0%) | **0/14 (0%)** | `@dtolnay`, `@evanw`, `@rich-harris`, `@yyx990803`, `@gaearon`, `@tannerlinsley`, `@shadcn`, `@rauchg`, `@karpathy`, `@ravidsrk`, `@charliermarsh`, `@jonhoo`, `@hynek`, `@dominikh` |
| Organic discovery combined (ClickHouse + Followers + Ecosystem Repos + Trending, NO seeds) | 2845 | 127 | 6/6 (100%) | **11/14 (79%)** | `@ravidsrk`, `@hynek`, `@dominikh` |
| Full multi-source index (All channels incl. bootstrap seeds) | 2846 | 142 | 6/6 (100%) | **12/14 (86%)** | `@hynek`, `@dominikh` |

## 3. Per-Cohort Held-Out Breakdown (Organic vs Full Multi-Source)

| Cohort | Sample Size | Organic Discovery Recall | Full Multi-Source Recall | Organic Misses | Full Misses |
| --- | ---: | ---: | ---: | --- | --- |
| `go` | n=2 | 1/2 (50%) | 1/2 (50%) | `@dominikh` | `@dominikh` |
| `high-follower` | n=9 | 9/9 (100%) | 9/9 (100%) | None | None |
| `low-follower-specialist` | n=3 | 0/3 (0%) | 1/3 (33%) | `@ravidsrk`, `@hynek`, `@dominikh` | `@hynek`, `@dominikh` |
| `python` | n=3 | 2/3 (67%) | 2/3 (67%) | `@hynek` | `@hynek` |
| `reviewer-maintainer` | n=5 | 4/5 (80%) | 4/5 (80%) | `@hynek` | `@hynek` |
| `rust` | n=3 | 3/3 (100%) | 3/3 (100%) | None | None |
| `single-repo-maintainer` | n=3 | 2/3 (67%) | 2/3 (67%) | `@dominikh` | `@dominikh` |
| `typescript` | n=8 | 7/8 (88%) | 8/8 (100%) | `@ravidsrk` | None |

## 4. Manual Miss Inspection & Interpretation

- **Why organic-only (single short snapshot) misses some held-out maintainers:** A single 3-pass follower sweep + 30-day ClickHouse top-400 sample does not yet cover all follower partitions down to `<1,000` followers in one invocation (checkpointed pagination advances across scheduled cron runs). Accounts whose primary work occurred outside the 30-day top-400 Push/PR/Review slice or in private repos rely on multi-run checkpoint sweeps and organic profile lookups (`Channel 4`).
- **No hidden misses:** Every missed account and small cohort sample size (`n=2`, `n=3`, etc.) is disclosed above and surfaced live on `/coverage` and `/api/coverage`.
- **Target gate (`>= 95%` held-out recall on sustained production index):** Track `/api/coverage` after 48h of scheduled Neon/Vercel cron runs to confirm cumulative checkpointed discovery reaches `>= 95%` recall without relying on bootstrap seeds.
