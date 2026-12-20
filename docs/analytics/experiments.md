# Cadence Product Measurement & Experiment Registry

Tracking issue: [#24](https://github.com/ravidsrk/cadence/issues/24).

## 1. Metric Definitions (Frozen Before Experiments)

| Metric | Formal Definition | Storage & Privacy Constraints |
| --- | --- | --- |
| **Activated visitor** | Anonymous session with ≥1 successful `profile_view` plus ≥1 intentional `day_inspect`, `compare_view`, or `export_success` within the reporting window. | Session key hashed with a monthly-rotating salt (`YYYY-MM`); zero raw IPs, usernames, cookies, tokens, emails, or watchlist data stored. |
| **Comparable returning cohort** | Activated session observed on ≥2 distinct UTC dates within the same 14-day reporting window. | Reported with exact sample size (`sampleSizeSessions`), `dateRange`, `acquisitionCohorts`, and `missingness` (`incompleteBaselineWindow`). |
| **Successful share / export** | Completed `export_success` event (PNG/SVG download, CSV/JSON export, link copy, README badge/embed copy). | Only coarse `format` and `surface` tags recorded. |
| **Voluntary feedback & consent** | Explicit user submissions on `/settings` (`maintainer_feedback` table). | Stores role band, helpful boolean, theme tags, consent boolean, and PII-scrubbed note; 90-day retention on `telemetry_events`. |

## 2. Consent, Opt-Out, & Retention Policy

- **Automatic opt-out:** Both browser `DNT: 1` and `Sec-GPC: 1` headers are respected server-side (`POST /api/telemetry` returns `{ recorded: false, reason: "dnt-respected" }`) and client-side (`src/lib/analytics/client.ts`).
- **Explicit local opt-out:** Users can toggle *"Opt out of anonymous funnel counters"* on `/settings` (`localStorage["cadence:telemetry-opt-out"] = "1"`).
- **Retention:** `pruneExpiredTelemetry()` purges rows in `telemetry_events` older than **90 days**.
- **Separation from index health:** Operational freshness, error rates, and latency are reported separately under `indexHealth` on the Bearer-authenticated `GET /api/metrics/health` endpoint and never expose visitor identities.

## 3. Preregistered Experiments (Require 2-Week Baseline First)

No growth or UX experiment launches until `incompleteBaselineWindow === false` (14 consecutive days of production baseline observed on `GET /api/metrics/health`).

### EXP-01: Weekly Sustainable Rhythm Default Visibility
- **Hypothesis:** Surfacing the rest-friendly Weekly Sustainable Rhythm (`3d/wk`) directly alongside daily streaks increases repeat weekly recap visits (`recap_view`) without reducing profile exports.
- **Primary metric:** 14-day `returnRate` among activated sessions.
- **Guardrails:** `export_success` per activated session does not drop >10%; voluntary `streak_pressure` negative feedback decreases; `LCP <= 2.5s`.
- **Stop rule:** Run for 28 days or `n >= 400` activated sessions per arm; revert if guardrails regress >10% or primary lift is `< +2 percentage points`.

### EXP-02: Static GitHub Actions README Export Adoption
- **Hypothesis:** Highlighting the zero-downtime static GitHub Actions workflow on `/docs` and Export Menu increases durable README embed usage and reduces failed dynamic badge load dependency.
- **Primary metric:** `export_success` events with `format` in `{badge, embed, svg-card, svg-heatmap}` per activated session.
- **Guardrails:** Dynamic `/api/badge/*` and `/api/card/*` error rate stays `<1%`; zero credentials leaked into copied snippets.
- **Stop rule:** Evaluate after 28 days (`n >= 300` export sessions); archive if adoption is `<5%` of total exports.

### EXP-03: Opt-In Weekly Digest Pilot (`#21`)
- **Hypothesis:** Verified opt-in weekly digests built from the deterministic weekly recap drive measurable repeat weekly visits without high unsubscribe churn.
- **Primary metric:** 28-day repeat `recap_view` rate among opted-in verified subscribers vs non-subscribed returning users.
- **Guardrails:** Unsubscribe rate `<15%`, delivery failure rate `<2%`, zero unsolicited sends (`unverified` / `unsubscribed` sends MUST equal `0`).
- **Stop rule:** Cap pilot at `<= 100` opted-in verified subscribers; halt delivery immediately (`CADENCE_DIGEST_DELIVERY_ENABLED=false`) if unsubscribe rate exceeds 20% or any delivery bug occurs.
