# FAQ

### Why don't the day's contribution count and commit count match?

GitHub contributions include commits, pull requests opened, code reviews, issues, and private activity if the user enabled *"Include private contributions on my profile"*. Public commit logs only list authored commits returned by public commit search for that UTC day.

### What is the difference between PRs opened and PRs merged?

GitHub's GraphQL `totalPullRequestContributions` counts **PRs opened**, whereas Cadence's daily inspector and Contribution Portfolio separately query **PRs merged** (`is:pr is:merged`). Cadence keeps these counts distinct and avoids double-counting them.

### Is the leaderboard a ranking of all of GitHub?

No. Ranks describe only the **eligible indexed population** observed by Cadence at the reported timestamp, cohort, and metric version (`v1`). There is no global 10,000-profile cap, and discovery spans multi-lane public events, low-follower search partitions, trending, and manual submissions—but public archives still omit private work. Inspect live population size, freshness percentiles, and held-out known-positive recall at `/coverage`.

### How does the 4-Pillar Cadence Score (v1) work?

Cadence Score `v1` (`0–100`) combines four weighted pillars for the selected window (`7D`, `30D`, `90D`, `12M`):
- **Consistency (35 pts):** active days / window days
- **Streak Durability (25 pts):** 55% current streak + 45% longest streak in window
- **Log Output (25 pts):** logarithmically damped daily contribution rate
- **Anti-Spike Rhythm (15 pts):** penalizes single-day bulk dumps

League tiers: **Apex** (`82–100`), **Diamond** (`68–81`), **Gold** (`52–67`), **Silver** (`36–51`), **Bronze** (`0–35`). It measures observed shipping rhythm only—never code quality, total productivity, or AI impact.

### Do weekends break my rhythm?

Daily streaks follow consecutive calendar days, which can reward weekend activity. Use the **Weekly Sustainable Rhythm** view on any profile to track consecutive ISO weeks meeting your chosen active-day target (`1`, `3`, or `5` days/week) so rest days never count as a loss.

### How can I appeal an automation flag or remove my profile from the leaderboard?

Visit `/settings`, verify ownership of your GitHub account (checked against your immutable GitHub account ID via public bio or Gist challenge—no private OAuth scopes needed), and either submit an appeal/correction or toggle **Suppress indexing**. Suppression survives future rediscovery and clears public embed caches.

### How do I keep my GitHub README card working during an outage?

Live embed endpoints (`/api/badge/{user}.svg`, `/api/heatmap/{user}.svg`, `/api/card/{user}.svg`) include ETag/304 caching and last-good Postgres fallback badging (`stale`). For zero runtime dependency, copy `docs/templates/cadence-readme-action.yml` (least-privilege `contents: write` only) into your profile repository to check in static SVG artifacts daily.

### Is there a public leaderboard API or CSV export?

Yes. `GET /api/v1/leaderboard` supports `window`, `sort`, `cohort`, `date`, `cursor`, `limit`, and `format=csv`, returning the exact same server-ranked snapshot as `/board` with `data_as_of`, `metric_version`, and `ETag` headers. Individual indexed summaries live at `/api/v1/profiles/{username}`.
