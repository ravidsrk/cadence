# Cadence

Public GitHub shipping observatory. Inspect any public developer's 3D contribution skyline, 2D heatmap, transparent 4-Pillar Cadence Score (`v1`), Weekly Sustainable Rhythm, source-linked weekly recaps, contribution portfolio, and server-ranked leaderboard.

**Live:** [git-cadence.grok.me](https://git-cadence.grok.me) · [ravidsrk](https://git-cadence.grok.me/u/ravidsrk) · [Weekly recap](https://git-cadence.grok.me/u/ravidsrk/week) · [Leaderboard](https://git-cadence.grok.me/board) · [Coverage](https://git-cadence.grok.me/coverage) · [Controls](https://git-cadence.grok.me/settings) · [Docs](https://git-cadence.grok.me/docs)

README badge (live with ETag/304 & last-good fallback, or use the [static GitHub Actions template](./docs/templates/cadence-readme-action.yml)):

```md
[![Cadence](https://git-cadence.grok.me/api/badge/ravidsrk.svg)](https://git-cadence.grok.me/u/ravidsrk)
```

![Cadence dashboard](docs/screenshot.png)

## Product & Operations Docs

- [Using Cadence](./docs/guide.md)
- [Metrics & Methodology (`v1`)](./docs/metrics.md)
- [Data, Provenance & Privacy](./docs/data.md)
- [FAQ](./docs/faq.md)
- [Production Operations Runbook](./docs/operations.md)
- [Static README GitHub Actions Workflow](./docs/templates/cadence-readme-action.yml)
- [Roadmap](./ROADMAP.md) · [Product Context](./PRODUCT.md) · [Design System](./DESIGN.md)

## Run locally

Needs Node 22.

```bash
git clone https://github.com/ravidsrk/cadence.git
cd cadence
npm install
npm run dev
```

Copy `.env.example` for optional `GITHUB_TOKEN`, `CRON_SECRET`, `DATABASE_URL` (local dev/preview uses embedded PGLite automatically; production requires durable PostgreSQL).

```bash
npm run typecheck
npm run lint
npm test
npm run build
node scripts/verify-vercel-output.mjs
```

## Stack

TanStack Start, React 19, Tailwind v4, TanStack Query, Recharts, PostgreSQL / PGLite, Nitro v3 (Vercel preset).

## License

MIT. See [LICENSE](./LICENSE).
