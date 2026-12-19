# Bounded X Study: GitHub Contribution Graphs, Skylines, & Maintainer Sentiment

Tracking issue: [#25](https://github.com/ravidsrk/cadence/issues/25) · Protocol: [maintainer-validation-protocol.md](./maintainer-validation-protocol.md).

- **Execution date:** 2026-12-19 UTC
- **Collection method:** Authorized AQ data tools (preregistered keyword queries, read-only, zero unsolicited outreach).
- **Primary window:** 90-day lookback (`2026-09-20` to `2026-12-19` UTC). Older posts returned by the search index are reported separately as historical context and excluded from primary 90-day counts.
- **Deduplication:** Unique `(authorId, conversationId)` pairs; retweets, automated topic/trend summaries, and empty article-stub links excluded from demand counts.

## 1. Query Scope & Sample Disposition

| Preregistered Query | Raw rows | Unique non-RT | In-window (90d) | Relevant human posts (90d) | Creator / launch posts (90d) | Historical relevant context (>90d) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Q1: `"github contribution graph" OR "github streak" (broken OR private OR inaccurate OR badge)` | 20 | 20 | 4 | 4 | 0 | 7 (6 article-only stubs, 1 unrelated web3 tool excluded) |
| Q2: `"github-readme-stats" OR "github-readme-streak-stats" (down OR broken OR action OR static)` (+ simplified fallback) | 0 | 0 | 0 | 0 | 0 | 0 |
| Q3: `"github skyline" OR "contribution skyline" OR "year in review github"` | 20 | 20 | 3 | 2 | 1 (`@ayushj0704` product launch) | 12 |
| Q4: `"code review" "contribution graph" github` | 4 | 4 | 1 | 1 | 0 | 1 (2 article-only stubs excluded) |
| **Total** | **44** | **44** | **8** | **7** | **1** | **20** |

## 2. Coded Themes (Primary 90-Day Human Posts, n = 7)

| Theme Code | 90d Human Count | Historical Context (>90d) | Verified Evidence Excerpts & Links |
| --- | ---: | ---: | --- |
| `private_count_confusion` & `counter_evidence` (anti-hiring-screen) | **1** | **4** | `@apoorv_tamrkar` (2026-12-15, [post](https://x.com/apoorv_tamrkar/status/2132787922739003561)): *"Screening engineers by their GitHub contribution graph rewards people with free evenings, not people who ship. The code that pays their salary sits in private repos they can't show you."* Historical corroboration: `@ZypherHQ` (2026-08-10, 82 likes, [post](https://x.com/ZypherHQ/status/2086847308352647283)), `@PeterOmogo2` (2026-08-10, [post](https://x.com/PeterOmogo2/status/2086820084631093743)), `@ParmarShantun` (2026-06-09, 33 likes, [post](https://x.com/ParmarShantun/status/2064200561457832296)), `@punyakrit_22` (2025-12-04, [post](https://x.com/punyakrit_22/status/1996452796439335096)). |
| `streak_pressure` / personal streak identity | **3** | **1** | `@JoeKarlsson1` (2026-12-18, [post](https://x.com/JoeKarlsson1/status/2133945507579867203)) celebrated an 87-day streak explicitly noting GraphQL private repos included; `@Yash_Shinde_024` (2026-09-27, [post](https://x.com/Yash_Shinde_024/status/2104173592389009627)) and `@aetosdios_` (2026-09-21, [post](https://x.com/aetosdios_/status/2102073579542286836)) described exam/break streak loss. |
| `card_reliability` / hosted skyline gap | **2** | **13** | `@PixelstechNet` (2026-09-21, [post](https://x.com/i/web/status/2101861526999278043)) highlighted that GitHub's hosted Skyline service is gone (`gh-skyline` CLI required); `@DanSchoonmaker` (2026-11-18, [post](https://x.com/i/web/status/2123155410278363357)) shared a third-party skyline link. Historical: `@gozkybrain4u` (2026-05-29, [post](https://x.com/gozkybrain4u/status/2060360908069601566)) self-hosted streak badges so they stay visible; `@SCR01111` (2026-07-27, 1,241 likes, [post](https://x.com/SCR01111/status/2081663768296403017)) promoted README stats/streak badges. |
| `review_recognition` & AI-PR noise (`counter_evidence`) | **1** | **1** | `@anuragdotdev` (2026-11-25, 38 likes, [post](https://x.com/i/web/status/2125459287829082167)) satirized low-effort AI-generated 2,000-line PRs overwhelming maintainers. Historical: `@juliansimioni` (2018-02-19, [post](https://x.com/i/web/status/965650930606723074)) welcomed code-review recognition in contribution graphs. |
| `weekly_recap_value` | **0** | **0** | No organic unprompted requests for weekly GitHub recaps appeared in this bounded query window. |
| `willingness_to_pay` | **0** | **0** | Zero posts expressed willingness to pay for GitHub analytics/recaps (note: `@shantanugoel` sold physical 3D-printed skylines in 2025, not SaaS analytics). |

## 3. Creator Launches Separated from User Demand

- `@ayushj0704` (2026-10-06, [post](https://x.com/i/web/status/2107477875238838322)): product launch announcement adding a 3D Contribution Skyline widget — counted as competitive creator supply, **not** organic user demand.
- `@AvikalpGupta` (2025-02-04, historical): personal skyline web alternative launch — also excluded from user demand counts.

## 4. Product Decisions & Explicit Limits

### What This Study Supports
1. **Strict provenance & anti-productivity framing (`#6`, `#16`, `#26`):** The strongest organic criticism on X is directed at treating public contribution graphs as hiring filters or productivity scores because salaried work happens in private repositories. Cadence MUST preserve its explicit `public_only` vs `includes_private_counts` disclosures and never market employer-evaluation or productivity scores.
2. **Hosted 3D Skyline + durable static README embeds (`#22`):** Demand for web-accessible skylines (after GitHub retired hosted Skyline) and reliable self-contained README badges is real and recurring.
3. **Weekly Sustainable Rhythm (`#16`) & Contribution Portfolio (`#18`):** Offering a rest-friendly weekly rhythm alongside daily streaks directly addresses streak-break guilt, and separating reviews/merged work counters raw volume / AI-PR spam.

### Explicit Limitations & Remaining Gate
- **Small 90-day sample (`n = 7` relevant human posts):** X search volume for these exact phrases is modest and skewed toward English/Japanese/Chinese skyline hobbyists and developer commentary; Q2 returned zero rows on X despite documented GitHub issue reports.
- **No demand/pricing proof:** Zero posts demonstrated willingness to pay or unprompted weekly-recap pull.
- **Decision:** Keep Cadence focused on **open-source maintainers & public builders** as the primary free observatory audience; do **not** launch a paid tier or AI-narration tier based on social scraping. Complete the remaining **10–15 opted-in maintainer interviews** (per [maintainer-validation-protocol.md](./maintainer-validation-protocol.md)) paired with **2 weeks of live M1 funnel telemetry (`#24`)** before any monetization or M4 expansion decision.
