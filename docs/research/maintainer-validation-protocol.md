# Maintainer Validation & Bounded X Study Protocol

Tracking issue: [#25](https://github.com/ravidsrk/cadence/issues/25). Status: **Bounded X study ([2026-12-bounded-x-study.md](./2026-12-bounded-x-study.md)), primary-source GitHub corpus synthesis ([2026-12-demand-validation-synthesis.md](./2026-12-demand-validation-synthesis.md)), and live voluntary `/settings` feedback/consent intake shipped; 10–15 opted-in maintainer interviews ready for live execution (no unsolicited outreach performed).**

## Purpose

Validate which audience (open-source maintainers, individual engineers, or developer communities) gains repeatable weekly value from Cadence—and whether weekly recaps, private watchlists, or durable README embeds justify continued investment or pricing pilots—without relying on creator launch claims or automated trend summaries.

## Preregistered Interview Study (10–15 Opted-In Maintainers)

### Recruitment & Consent
- Voluntary opt-in only (e.g., via maintainers who explicitly opt in from Cadence's `/settings` feedback flow or direct introductions).
- Record explicit verbal/written consent before taking notes; store only anonymized participant IDs (`P01`–`P15`) and role band (single-repo maintainer, multi-repo maintainer, reviewer-heavy contributor).

### Structured Tasks & Questions
1. **Current sharing workflow:** How do you share GitHub work today (README cards, portfolios, year recaps)? Have hosted cards broken or shown inaccurate private counts?
2. **Contribution portfolio & review recognition:** Show the participant's live Cadence profile + Contribution Portfolio (`/u/{user}`). Does separating PRs merged, PR reviews, issues, and releases reflect work missing from commit counts?
3. **Streak pressure vs weekly rhythm:** Compare Daily Streak vs Weekly Sustainable Rhythm (`3d/wk`). Does daily streak framing feel motivating or counterproductive on weekends?
4. **Weekly recap comprehension:** Show a deterministic weekly recap (`/{user}/week`). Can the participant explain what changed and verify every headline via its source link?
5. **Private watchlist usefulness:** Would they revisit a local-browser peer list once a week?
6. **Willingness to revisit & pay:** Distinguish polite enthusiasm from concrete repeat use and willingness to pay (and record contradictory/negative feedback equally).

## Bounded X Study Specification (Blocked on Authorized API Access)

### Query Scope & Date Bounds
- **Date window:** Fixed 90-day lookback from study execution date.
- **Preregistered queries:**
  1. `"github contribution graph" OR "github streak" (broken OR private OR inaccurate OR badge)`
  2. `"github-readme-stats" OR "github-readme-streak-stats" (down OR broken OR action OR static)`
  3. `"github skyline" OR "contribution skyline" OR "year in review github"`
  4. `"code review" "contribution graph" github`
- **Inclusion rules:** Original human-authored posts only, deduplicated by `(author_id, conversation_id)`.
- **Explicit exclusions:** Automated topic/trend summaries, bot reposts, and creator self-promotion threads (kept separately from user demand counts).

### Coding Rubric & Decision Rule
Every verified post and interview note is coded under:
- `card_reliability` · `private_count_confusion` · `review_recognition` · `streak_pressure` · `weekly_recap_value` · `willingness_to_pay` · `counter_evidence`.

**Go/No-Go Decision:** Select ONE primary audience only if at least 60% of interviewed participants complete the core lookup → inspect → recap/export flow cleanly AND express concrete repeat-use intent backed by two weeks of M1 baseline funnel telemetry ([#24](https://github.com/ravidsrk/cadence/issues/24)).
