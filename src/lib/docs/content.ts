import { SITE_ORIGIN } from "@/lib/site";

export type DocBlock =
  | { type: "p"; text: string }
  | { type: "h3"; text: string }
  | { type: "ul"; items: string[] }
  | { type: "callout"; text: string }
  | { type: "dl"; items: { term: string; def: string }[] };

export type DocSection = {
  id: string;
  title: string;
  blocks: DocBlock[];
};

export const DOC_SECTIONS: DocSection[] = [
  {
    id: "overview",
    title: "Overview",
    blocks: [
      {
        type: "p",
        text: "Cadence is a public GitHub shipping intelligence dashboard. Inspect any builder's 3D contribution skyline or 2D heatmap, explore their transparent 4-Pillar Cadence Score (v1, 0–100) and Weekly Sustainable Rhythm, view source-linked weekly recaps and collaboration portfolios, and browse the server-ranked leaderboard.",
      },
      {
        type: "ul",
        items: [
          `Every public GitHub builder has a shareable profile at ${SITE_ORIGIN}/{username} (reserved words route canonically to /u/{username}).`,
          "Press ⌘K (or Ctrl+K) from anywhere to jump to @username or type userA vs userB for an instant head-to-head comparison.",
          "Inspect source-linked weekly recaps at /{username}/week and annual recaps at /{username}/{year}.",
          "Explore the authoritative server-ranked Leaderboard (/board) across 7D, 30D, 90D, and 12M horizons, single-day rankings, and evidence-based language cohorts.",
          "Audit index population, freshness percentiles, and held-out recall measurements at /coverage, or manage profile ownership, suppression, and opt-in weekly digests at /settings.",
        ],
      },
    ],
  },
  {
    id: "score",
    title: "4-Pillar Cadence Score (v1) & Tiers",
    blocks: [
      {
        type: "p",
        text: "Cadence Score v1 (cadence-score-v1) is a transparent product heuristic summarizing observed GitHub contribution rhythm from 0–100 across four weighted pillars. It describes observed shipping rhythm only — never code quality, developer value, employer performance, or AI productivity.",
      },
      {
        type: "dl",
        items: [
          {
            term: "Consistency (35 pts)",
            def: "round((activeDays / windowDays) * 35) — share of calendar days in the selected window with at least one observed contribution.",
          },
          {
            term: "Streak Durability (25 pts)",
            def: "Blends live active streak (55%, saturating at min(windowDays, 45) days) with longest sustained run inside the window (45%, saturating at min(windowDays, 90) days).",
          },
          {
            term: "Log Output (25 pts)",
            def: "Logarithmically damped daily contribution rate: round(min(1, log10(1 + (total / windowDays) * 12) / log10(121)) * 25), giving diminishing returns past ~10/day.",
          },
          {
            term: "Anti-Spike Rhythm (15 pts)",
            def: "Penalizes single-day bulk dumps when the peak day exceeds 65% (7D), 45% (30D), or 25% (90D/12M) of total window volume.",
          },
        ],
      },
      {
        type: "h3",
        text: "Competitive League Tiers & Weekly Sustainable Rhythm",
      },
      {
        type: "ul",
        items: [
          "Apex (82–100): Sustained daily consistency, streak durability, and balanced output.",
          "Diamond (68–81): High-frequency shipping with strong active-day rhythm.",
          "Gold (52–67): Reliable multi-week builder cadence.",
          "Silver (36–51): Regular contributions with periodic rest windows.",
          "Bronze (0–35): Emerging cadence or focused burst activity.",
          "Weekly Sustainable Rhythm: Optional profile view measuring ISO weeks (Mon–Sun UTC) meeting a chosen target (1, 3, or 5 active days/week) so weekend rest days never break your streak.",
        ],
      },
    ],
  },
  {
    id: "skyline",
    title: "3D Skyline, Accessibility & Year Map",
    blocks: [
      {
        type: "p",
        text: "Switch between the 2D Grid and the lazy-loaded 3D Isometric Skyline. Both views support full keyboard navigation, screen-reader summaries, non-color intensity labels (L0–L5), and prefers-reduced-motion.",
      },
      {
        type: "ul",
        items: [
          "Use ← → ↑ ↓, Home, and End to step across days in both the 2D Grid and the 3D Skyline.",
          "Open the Table toggle inside the 3D Skyline controls for a semantic HTML table of recent active days.",
          "Click any day to inspect that UTC day's public commits and merged pull requests. Note: GitHub's GraphQL totalPullRequestContributions counts PRs opened, which is kept distinct from PRs merged.",
        ],
      },
    ],
  },
  {
    id: "board",
    title: "Server-Ranked Leaderboard, Cohorts & History",
    blocks: [
      {
        type: "p",
        text: "The Leaderboard (/board) ranks eligible indexed accounts authoritatively in SQL across every page, window, sort, selected day, and language cohort. There is no global 10,000-profile ceiling.",
      },
      {
        type: "dl",
        items: [
          {
            term: "Authoritative Horizons & Single-Day Mode",
            def: "Switch between 7D, 30D, 90D, and 12M materialized windows, or pick any single calendar day (?d=YYYY-MM-DD) ranked across the full daily activity table.",
          },
          {
            term: "Evidence-Based Language Cohorts (cohorts-v2)",
            def: "Multi-label membership derived from primary languages on non-fork public repositories (never per-language commit volume). Accounts without observed languages are explicitly grouped under Unclassified.",
          },
          {
            term: "Daily Snapshots & Rank Movement",
            def: "Idempotent daily snapshots record reproducible historical ranks and distinguish real rank changes from newly indexed entries without fabricating missing days.",
          },
          {
            term: "Coverage & Recall Transparency",
            def: "Visit /coverage to inspect live indexed population size, freshness percentiles, discovery channels, and held-out known-positive recall.",
          },
        ],
      },
    ],
  },
  {
    id: "export",
    title: "Durable Embeds, Static Actions Export & Versioned API",
    blocks: [
      {
        type: "p",
        text: "Every embed endpoint supports strong ETag/304 caching, stale-while-revalidate, dated snapshots (?snapshot=YYYY-MM-DD), last-good fallback badging during upstream GitHub outages, and persistent profile suppression.",
      },
      {
        type: "ul",
        items: [
          `3D Skyline SVG: ${SITE_ORIGIN}/api/heatmap/{username}.svg?view=3d`,
          `2D Heatmap SVG: ${SITE_ORIGIN}/api/heatmap/{username}.svg?view=2d`,
          `Compact Streak Badge: ${SITE_ORIGIN}/api/badge/{username}.svg`,
          `Share Card (Landscape / Square): ${SITE_ORIGIN}/api/card/{username}.svg?view=3d&format=landscape (or format=square)`,
          `Weekly Recap Card: ${SITE_ORIGIN}/api/weekly-card/{username}.svg`,
          `Versioned Leaderboard API (JSON & CSV): ${SITE_ORIGIN}/api/v1/leaderboard?window=12m&sort=score (add &format=csv for CSV)`,
          `Indexed Profile Summary API: ${SITE_ORIGIN}/api/v1/profiles/{username}`,
          "Static GitHub Actions Export: Copy docs/templates/cadence-readme-action.yml into your profile repo (contents: write only) so your README renders even if GitHub or Cadence is temporarily unavailable.",
        ],
      },
      {
        type: "callout",
        text: "Use the Interactive README & Embed Studio above to preview and copy Markdown, HTML, or static workflow snippets for any GitHub username.",
      },
    ],
  },
  {
    id: "data",
    title: "Data Provenance, Ownership & Privacy",
    blocks: [
      {
        type: "p",
        text: "Cadence reads public GitHub data only and never requests private repository permissions. To serve fast leaderboards, historical snapshots, and outage-resilient embeds, Cadence stores public indexed profile snapshots in PostgreSQL.",
      },
      {
        type: "ul",
        items: [
          "Field-Level Provenance: Every observation tracks dataSource (graphql, graphql-90d, html-calendar, jogruber-mirror, snapshot), visibilityScope, completeness, observedAt, and metricVersion. Missing breakdown counts stay null rather than fabricated zeros.",
          "Private Work Isolation: Private repository names, commit messages, and private PR titles are never exposed in public caches or APIs. Anonymous restricted contribution counts appear on GitHub's calendar only when the user enables 'Include private contributions on my profile'.",
          "Private Watchlists: Saved watchlists stay strictly in your browser's localStorage and are never sent in URLs, public APIs, or telemetry.",
          "Owner Verification & Suppression: Developers can verify profile ownership via immutable GitHub ID at /settings to request bounded refreshes, appeal automation classifications, or permanently suppress indexing and public embeds.",
        ],
      },
    ],
  },
];
