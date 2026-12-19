# PostgreSQL 16 Release Validation & 100k-Row Scale Report

- **Measured at:** 2026-12-19T12:07:12.330Z
- **Engine:** PostgreSQL 16.16 on x86_64-pc-linux-gnu, compiled by clang version 21.1.8, 64-bit
- **Dataset:** 100,000 synthetic eligible `board_profiles` rows (no global 10k cap), seeded & `VACUUM ANALYZE`d in 18180ms
- **Reproduce:** `node scripts/pg-release-validation.mjs`

## 1. Migrations & Restore Drill (#5, #8)
- Fresh migrations applied: `0002_board.sql`, `0003_leaderboard_index.sql`, `0004_board_calendar_columns.sql`, `0005_trusted_index_foundation.sql`, `0006_snapshots_cohorts_ownership_digests.sql`, `0007_digest_and_scale_indexes.sql` (idempotent re-run: 0 pending)
- Legacy upgrade migrations (`0002` → `0006`): `0003_leaderboard_index.sql`, `0004_board_calendar_columns.sql`, `0005_trusted_index_foundation.sql`, `0006_snapshots_cohorts_ownership_digests.sql`, `0007_digest_and_scale_indexes.sql` (legacy rows preserved)
- `pg_dump` → clean `cadence_restore` → `pg_ctl restart` verified row integrity

## 2. Two-Connection Concurrency Test (#3)
- Two independent `pg.Pool` connections raced for 60 queued candidates in batches of 5 via `FOR UPDATE SKIP LOCKED`
- Worker A claimed **35**, Worker B claimed **25**, overlap: **0**
- Expired lease reclaim: **PASS** · Late-worker settlement rejection: **PASS** · Owner-scoped release on budget exhaustion: **PASS**

## 3. 100,000-Row Authoritative Leaderboard Benchmark (#12)

| Scenario | Matched rows | Returned | p50 (ms) | p95 (ms) | Gzipped JSON | Target (<200ms p95, <100KB) |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 12m / score / page 1 | 100,000 | 50 | 11.69 | 16.74 | 3.5 KB | PASS |
| 30d / score / page 1 | 100,000 | 50 | 9.97 | 10.84 | 3.0 KB | PASS |
| 7d / streak / page 1 | 100,000 | 50 | 9.67 | 10.87 | 2.8 KB | PASS |
| 12m / score / cohort=rust | 50,001 | 50 | 8.61 | 10.82 | 3.5 KB | PASS |
| 12m / score / page 2 (keyset cursor) | 100,000 | 50 | 10.35 | 12.74 | 3.5 KB | PASS |

## 4. PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` Summary

| Query | Root Plan Node | Index Used | Planning (ms) | Execution (ms) |
| --- | --- | --- | ---: | ---: |
| 12m score page 1 (partial index) | Limit | `bp_live_score_12m_idx` | 0.79 | 0.09 |
| 30d score page 1 (partial index) | Limit | `bp_live_score_30d_idx` | 0.66 | 0.11 |
| 7d streak page 1 (partial index) | Limit | `bp_live_streak_7d_idx` | 0.65 | 0.05 |
| cohort=rust 12m score page 1 (partial index + language filter) | Limit | `bp_live_score_12m_idx` | 0.58 | 0.13 |
| 12m score page 2 keyset cursor (partial index) | Limit | `bp_live_score_12m_idx` | 1.2 | 0.13 |

> **Scope note:** These measurements come from a single-node local PostgreSQL 16.16 instance with 100,000 synthetic rows. Production Neon serverless latency will additionally include network RTT and cold-start wakeups, which should be verified during staging soak.
