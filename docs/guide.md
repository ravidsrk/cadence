# Using Cadence

Cadence is a public GitHub shipping observatory. Inspect any public profile's 3D contribution skyline, 2D heatmap, 4-Pillar Cadence Score (`v1`), Weekly Sustainable Rhythm, source-linked weekly recaps, and public collaboration portfolio.

## Look up a profile

Type a GitHub username or paste a profile URL like `github.com/gaearon`. Standard usernames route to `/{username}`; reserved names (`board`, `docs`, `compare`, `api`, `coverage`, `settings`, `communities`) route canonically to `/u/{username}`.

Press `⌘K` (or `Ctrl+K`) anywhere to jump directly to `@username` or type `userA vs userB` to compare two builders.

## Inspecting days, portfolios, and weekly recaps

- **Selected day:** Click any square or 3D tower, use `←` `→` `↑` `↓` / `Home` / `End`, or pass `?d=YYYY-MM-DD`. Toggle **Table** inside the 3D Skyline for a semantic numeric table.
- **Weekly Sustainable Rhythm:** Choose `1d/wk`, `3d/wk`, or `5d/wk` to inspect weekly consistency without daily-streak pressure on weekends.
- **Contribution Portfolio:** Click **Load portfolio** to fetch bounded 30-day public PRs merged, PRs opened, reviews submitted, issues, and releases—each linked directly to GitHub.
- **Weekly Recap:** Open `/{username}/week` (or `?w=YYYY-Www`) for a deterministic, source-linked summary compared against your prior comparable week.
- **Year Recap:** Open `/{username}/{year}` for a full-year summary.

## Leaderboard, watchlists, and controls

- **`/board`:** Authoritative server-ranked leaderboard across `7D`, `30D`, `90D`, `12M`, single-day mode (`?d=YYYY-MM-DD`), and server-filtered language cohorts (`?c=rust`, `?c=typescript`, `?c=unknown`, etc.).
- **`/compare`:** Side-by-side comparison plus your **private local watchlist** (browser `localStorage` only, JSON exportable) and evidence-based suggested nearby peers.
- **`/coverage`:** Live index population, freshness percentiles, discovery channels, held-out recall benchmark, and unindexed-account lookup/submit.
- **`/communities`:** Pilot opt-in community boards showing collective public activity.
- **`/settings`:** Verify GitHub profile ownership (immutable GitHub ID) to request refreshes, submit corrections/appeals, suppress indexing, or subscribe to an opt-in weekly digest.
