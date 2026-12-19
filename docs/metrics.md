# Metrics & Methodology (`v1`)

All contribution calendar metrics use GitHub's public contribution graph for the selected range. Typed activity breakdowns (`commits`, `prsOpened`, `reviews`, `issues`, `restricted`) come from GitHub GraphQL when hydrated and remain `null` (never fabricated zeros) on HTML-calendar fallbacks.

## Composite Cadence Score (`cadence-score-v1`, 0–100)

| Pillar | Weight | Formula |
| --- | --- | --- |
| **Consistency** | `35 pts` | `round((activeDays / windowDays) * 35)` |
| **Streak Durability** | `25 pts` | `round((min(1, currentStreak / min(windowDays, 45)) * 0.55 + min(1, longestStreak / min(windowDays, 90)) * 0.45) * 25)` |
| **Log Output** | `25 pts` | `round(min(1, log10(1 + (total / windowDays) * 12) / log10(121)) * 25)` |
| **Anti-Spike Rhythm** | `15 pts` | `round(clamp((1 - max(0, (bestDayCount / total) - maxAllowedSpike)) / 0.85, 0, 1) * 15)` where `maxAllowedSpike` is `0.65` (7d), `0.45` (30d), `0.25` (90d/12m) |

### League tiers
- **Apex:** `82–100`
- **Diamond:** `68–81`
- **Gold:** `52–67`
- **Silver:** `36–51`
- **Bronze:** `0–35`

## Calendar & Collaboration Metrics

| Metric | Meaning |
| --- | --- |
| **Today** | Contribution count on today's GitHub calendar day. |
| **Daily Streak** | Consecutive days with at least one contribution, ending today (or yesterday if today is empty). |
| **Weekly Sustainable Rhythm** | Consecutive ISO weeks (Mon–Sun UTC) meeting a user-selected active-day target (`1`, `3`, or `5` days/week) so rest days do not break momentum. |
| **Longest** | Longest consecutive contribution run inside the selected range. |
| **Best day** | Day in range with the highest contribution count. |
| **Consistency** | Share of calendar days in range with at least one contribution. |
| **PRs opened vs PRs merged** | Kept distinct: GraphQL `totalPullRequestContributions` counts PRs opened; daily logs and the Contribution Portfolio separately query public PRs merged (`is:pr is:merged`). |
| **Reviews / Issues / Releases** | Observed public review, issue, and release activity in the 30-day Contribution Portfolio, each linked to its source URL. |
| **Language Cohorts (`cohorts-v2`)** | Multi-label ecosystem membership based on primary languages of non-fork public repositories—explicitly not per-language commit volume. |
| **Rank Movement** | Compares compatible daily snapshots `(window, sort, cohort, metric_version)`, distinguishing real movement from newly discovered accounts. Missing days remain missing. |

Cadence is an engineering rhythm observatory, not a productivity, code quality, or AI-impact score.
