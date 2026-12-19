# Cadence Production Operations Runbook

Tracking issue: [#5](https://github.com/ravidsrk/cadence/issues/5).

## 1. Required Production Environment Variables

| Variable | Required in prod | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | **Yes** | Durable PostgreSQL (e.g. Neon pooled connection string). When `VERCEL_ENV=production` (or `CADENCE_REQUIRE_POSTGRES=true`), Cadence refuses to silently fall back to ephemeral PGLite. |
| `CRON_SECRET` | **Yes** | Long random bearer secret authenticating `/api/cron/index-board` and `/api/metrics/health`. Unauthenticated requests receive `401`; missing secret receives `503`. |
| `GITHUB_TOKEN` | **Recommended** | Public-read GitHub PAT (no private scopes needed) enabling batched GraphQL hydration (8 users/query) and follower sweeps. Never grant unnecessary private-repo scopes to the shared operator token. |
| `TREG_TOKEN` | Optional | Optional relay token for trending discovery. Automatically falls back to free GitHub Trending HTML when unset or when the daily spend cap is reached. |
| `CADENCE_DAILY_TREG_BUDGET_USD` | Optional (default `0.50`) | Hard daily provider spend ceiling enforced by `budget.server.ts`. |
| `CADENCE_DAILY_GQL_POINTS_BUDGET` | Optional (default `12000`) | Daily background GraphQL point budget. |
| `CADENCE_FOREGROUND_RESERVE_POINTS` | Optional (default `500`) | Minimum remaining GitHub GraphQL points reserved for interactive visitor requests. |

## 2. Database Migrations & Least-Privilege Runtime

All schema changes live in numbered SQL files under `migrations/`:
- `0002_board.sql` — base `board_profiles` table & seed roster
- `0003_leaderboard_index.sql` — initial materialized index, `candidate_queue`, `index_runs`
- `0004_board_calendar_columns.sql` — legacy upgrade repair
- `0005_trusted_index_foundation.sql` — atomic leases, cycle retries, per-window columns, `profile_daily_activity`, checkpoints, budgets, bounded public jobs, composite/GIN indexes
- `0006_snapshots_cohorts_ownership_digests.sql` — daily & leaderboard snapshots, `profile_languages`, eligibility audit log, ownership claims/suppression, opt-in digests, privacy-aware telemetry, pilot community boards

Run migrations during deploy build (already wired into `npm run build` via `npm run db:migrate`):
```bash
DATABASE_URL="postgres://..." npm run db:migrate
```
Once migrations are applied, runtime request handlers verify schema presence via read-only `information_schema.columns` and **do not require ongoing DDL (`ALTER TABLE` / `CREATE TABLE`) privileges**.

## 3. Vercel Function Configuration & Cron Cadence

Nitro v3 (`vite.config.ts`) emits two Vercel Serverless Functions verified automatically by `node scripts/verify-vercel-output.mjs`:
- `.vercel/output/functions/__server.func` — `maxDuration: 60`, `nodejs22.x` (interactive pages & public APIs)
- `.vercel/output/functions/api/cron/[...].func` — `maxDuration: 300`, `nodejs22.x` (scheduled indexer cron)

`vercel.json` schedules two distinct cadences:
- `GET /api/cron/index-board?mode=drain` every 30 minutes (`*/30 * * * *`) — re-enqueues stale profiles, drains the queue with atomic `FOR UPDATE SKIP LOCKED` leases, and captures daily snapshots.
- `GET /api/cron/index-board?mode=full` every 3 hours (`17 */3 * * *`) — runs checkpointed multi-lane discovery (capped at 35% of the request deadline) followed by queue drain and daily snapshots.

> **Hosting note:** Vercel Hobby plans limit crons to once per day and shorter function durations (`60s`). On Hobby, invoke `/api/cron/index-board` from a scheduled GitHub Actions workflow or external scheduler using `Authorization: Bearer $CRON_SECRET` and pass `?budgetMs=50000`. Vercel Pro supports `maxDuration: 300` and sub-hourly crons natively.

### Staging / Production Cron Smoke Check
```bash
# 1. Confirm unauthenticated request returns 401
curl -i "https://<deploy-host>/api/cron/index-board?status=1"

# 2. Confirm authenticated status check returns 200 with storage.durable=true
curl -i -H "Authorization: Bearer $CRON_SECRET" \
  "https://<deploy-host>/api/cron/index-board?status=1"

# 3. Run one bounded drain
CRON_SECRET="$CRON_SECRET" node scripts/index-board.mjs "https://<deploy-host>"
```

## 4. Backup, Restore Drill & Incident Recovery

### Backup & Restore Drill (Neon / PostgreSQL)
1. Take a point-in-time branch/snapshot in Neon (or `pg_dump --format=custom "$DATABASE_URL" > cadence-backup.dump`).
2. Restore into a staging database (`pg_restore --clean --if-exists --dbname="$STAGING_DATABASE_URL" cadence-backup.dump`).
3. Run `DATABASE_URL="$STAGING_DATABASE_URL" npm run db:migrate` (must report `up to date`).
4. Verify `GET /api/v1/leaderboard?limit=10`, `GET /api/coverage`, and authenticated `GET /api/cron/index-board?status=1`.

### Failed-Run & Crashed-Worker Recovery
- **Aborted/crashed worker:** Every claimed candidate row has a `lease_expires_at` (default 10 minutes). The next `processQueue` run atomically reaps expired leases without stealing live workers' leases, and late workers cannot overwrite reclaimed rows due to `WHERE lease_owner = $workerId`.
- **Rate-limit / spend exhaustion:** Observed 429/403 `Retry-After` pauses are stored in `rate_limit_state`, and daily spend/cost totals live in `provider_usage_daily`. Background runs pause automatically until `retry_after_at` while `/board`, `/u/*`, `/api/v1/*`, and static/cached embeds continue serving cleanly.
- **Operator eligibility override:** Review `suspected_automation` rows or open `correction_requests` and apply overrides via `applyOperatorEligibilityOverride` (recorded in `eligibility_audit_log`).
