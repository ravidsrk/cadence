# Maintainer Demand & Audience Validation Synthesis (#25)

Tracking issue: [#25](https://github.com/ravidsrk/cadence/issues/25) · Protocol: [maintainer-validation-protocol.md](./maintainer-validation-protocol.md) · Bounded X study: [2026-12-bounded-x-study.md](./2026-12-bounded-x-study.md).

- **Date:** 2026-12-20 UTC
- **Evidence sources synthesized:**
  1. **Bounded X study** (authorized AQ data tools, 44 unique original posts across 4 preregistered queries, `2026-09-20` to `2026-12-19` primary 90-day window).
  2. **Primary-source GitHub issue corpus** (verified public issue reports across `anuraghazra/github-readme-stats`, `DenverCoder1/github-readme-streak-stats`, and `github/gh-skyline`).
  3. **Live intake mechanism shipped:** Voluntary anonymized feedback & study-consent form live on `/settings` (`maintainer_feedback` table, zero PII collected, zero unsolicited outreach).

## 1. Evidence Separation: User Requests vs Creator Claims vs Measured Outcomes

| Category | Verified Evidence | What It Establishes (and Does NOT Establish) |
| --- | --- | --- |
| **Verified User Problem Reports (GitHub Issues)** | `github-readme-stats#4737` (2026-01-09, open, **79 `+1` reactions, 23 comments**): *"Public deployment is paused (503 DEPLOYMENT_PAUSED) – README stats broken"*; `github-readme-streak-stats#805` (2025-06-24, open): token-dependent private contribution count discrepancies; `gh-skyline#108` (2025-12-29, open): request for `--org` contribution scoping. | Confirms concrete reliability pain for hosted README cards and confusion around private-vs-public contribution counting. Does **not** prove willingness to pay for hosted SaaS. |
| **Organic Human X Posts (90-Day Window, n = 7)** | Strongest organic signal is **anti-hiring-screen / private-repo skepticism** (`@apoorv_tamrkar`, 2026-12-15 + 4 historical posts up to 82 likes), followed by **streak pressure / personal streak identity** (3 posts), **hosted Skyline disappearance / third-party sharing** (2 posts), and **AI-PR noise satire** (`@anuragdotdev`, 2026-11-25, 38 likes). | Validates Cadence's strict provenance disclosures (`#6`), rest-friendly Weekly Sustainable Rhythm (`#16`), Contribution Portfolio (`#18`), and durable static Actions embeds (`#22`). Zero posts showed unprompted weekly-recap pull or willingness to pay. |
| **Creator Launches (Excluded from Demand)** | `@ayushj0704` (2026-10-06) and `@AvikalpGupta` (2025-02-04) skyline product launches; `@SCR01111` (2026-07-27) README generator promo thread. | Demonstrates active ecosystem supply / interest, **never** counted as user demand. |
| **Measured Cadence Product Outcomes (`#24`)** | First-party funnel instrumentation (`profile_view`, `day_inspect`, `compare_view`, `export_success`, `recap_view`, `feedback_submit`) + `/api/metrics/health` are now shipped and verified in code/preview. | **0 days of production baseline collected so far** (awaiting production deployment of `main` to `git-cadence.grok.me`). No traction claim is made prior to 14 days of live observation. |

## 2. Primary Audience & Pricing Decision

### Chosen Primary Audience
**Open-source maintainers and public builders** inspecting, verifying, and sharing public GitHub shipping rhythm (profile skylines, source-linked portfolios separating reviews/merged PRs/releases, durable static README embeds, and transparent cohort leaderboards).

- **Explicitly NOT targeting** employer surveillance, hiring-screen scoring, or closed-enterprise developer-productivity ranking — both the bounded X study and published research (SPACE, EngThrive, METR) show strong developer backlash and methodological invalidity when public graphs are framed as productivity scores.

### Pricing Pilot Decision
> **Decision: NO-GO on paid tier / pricing pilot at launch.**
>
> Zero observed posts in the bounded X study expressed willingness to pay for hosted GitHub recap/analytics SaaS, and zero days of live repeat-use funnel data exist yet. Keep Cadence's core observatory, portfolio, weekly recap, private watchlist, and static GitHub Actions README export **free**, and revisit paid team/community features only if:
> 1. 14+ days of live M1/M3 baseline telemetry (`#24`) show meaningful organic return visits (`returnRate`), AND
> 2. At least **60% of 10–15 opted-in maintainer interviews** confirm concrete repeat weekly utility and unprompted willingness to pay for an incremental capability.

## 3. Opted-In Maintainer Interview Kit (Ready for Live Execution)

- **Voluntary intake:** Maintainers can submit anonymized theme feedback and opt into the interview study directly on `/settings` (stored in `maintainer_feedback` with explicit `interview_consent`, zero unsolicited cold outreach).
- **Live aggregation:** `GET /api/metrics/health` (Bearer-gated) aggregates `voluntaryFeedback` (`totalSubmissions`, `helpfulRate`, `optedInInterviewCount`, `themes`, `roleBands`) alongside 14-day funnel counts without exposing personal identifiers.
- **Remaining human gate:** Conduct 10–15 voluntary live interview sessions using the 6-task protocol in [maintainer-validation-protocol.md](./maintainer-validation-protocol.md) and append anonymized session codes `P01`–`P15` here once completed.
