-- M1/M2 Trusted Index Foundation:
-- 1. Queue refresh lifecycle, per-cycle attempt budgets, and atomic worker leases (#2, #3)
-- 2. Authoritative per-window ranking columns & daily fact table for selected-day mode (#4)
-- 3. Field-level provenance, visibility scope, completeness, and metric versioning (#6)
-- 4. Calibrated automation eligibility states & persistent suppression (#15, #17)
-- 5. Discovery checkpoints, rate-limit/budget tracking, and bounded public jobs (#7, #9, #10)
-- 6. Composite/partial indexes for keyset pagination & lightweight board rows (#12)

alter table board_profiles
  add column if not exists github_user_id bigint,
  add column if not exists data_source text not null default 'html-calendar',
  add column if not exists visibility_scope text not null default 'unknown',
  add column if not exists completeness text not null default 'calendar-only',
  add column if not exists observed_at timestamptz,
  add column if not exists metric_version text not null default 'v1',
  add column if not exists active_days_90d integer not null default 0,
  add column if not exists active_days_30d integer not null default 0,
  add column if not exists active_days_7d integer not null default 0,
  add column if not exists streak_90d integer not null default 0,
  add column if not exists streak_30d integer not null default 0,
  add column if not exists streak_7d integer not null default 0,
  add column if not exists longest_streak_90d integer not null default 0,
  add column if not exists longest_streak_30d integer not null default 0,
  add column if not exists longest_streak_7d integer not null default 0,
  add column if not exists peak_90d integer not null default 0,
  add column if not exists peak_date_90d text,
  add column if not exists peak_30d integer not null default 0,
  add column if not exists peak_date_30d text,
  add column if not exists peak_7d integer not null default 0,
  add column if not exists peak_date_7d text,
  add column if not exists momentum_7d integer,
  add column if not exists archetype_12m text not null default 'steady',
  add column if not exists archetype_90d text not null default 'steady',
  add column if not exists archetype_30d text not null default 'steady',
  add column if not exists archetype_7d text not null default 'steady',
  add column if not exists recent_counts_28d jsonb,
  add column if not exists recent_as_of text,
  add column if not exists eligibility_state text not null default 'eligible',
  add column if not exists eligibility_reasons jsonb not null default '[]'::jsonb,
  add column if not exists eligibility_model_version text not null default 'eligibility-v2',
  add column if not exists eligibility_override text,
  add column if not exists eligibility_reviewed_at timestamptz,
  add column if not exists suppressed boolean not null default false,
  add column if not exists suppressed_at timestamptz,
  add column if not exists suppression_reason text,
  add column if not exists primary_languages text[] not null default '{}'::text[],
  add column if not exists languages_observed_at timestamptz,
  add column if not exists languages_evidence_source text;

-- Backfill provenance timestamp & calibrated eligibility state for upgraded rows.
update board_profiles
set
  observed_at = coalesce(observed_at, indexed_at, updated_at),
  eligibility_state = case
    when suppressed then 'suppressed'
    when is_bot and eligibility_state = 'eligible' then 'suspected_automation'
    else eligibility_state
  end
where observed_at is null or (is_bot and eligibility_state = 'eligible');

-- Daily contribution fact table so selected-day (?d=YYYY-MM-DD) ranking is
-- authoritative across the entire indexed population in SQL.
create table if not exists profile_daily_activity (
  username text not null,
  activity_date text not null,
  count integer not null default 0,
  primary key (username, activity_date)
);

create index if not exists profile_daily_activity_date_rank_idx
  on profile_daily_activity (activity_date, count desc, username asc);

-- Queue lifecycle, per-cycle attempt budgets, and durable worker leases.
alter table candidate_queue
  add column if not exists lease_owner text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists cycle_attempts integer not null default 0,
  add column if not exists refresh_count integer not null default 0,
  add column if not exists terminal_reason text,
  add column if not exists refresh_requested_at timestamptz,
  add column if not exists github_user_id bigint;

create index if not exists candidate_queue_lease_expiry_idx
  on candidate_queue (lease_expires_at asc)
  where status = 'processing';

create index if not exists candidate_queue_pending_priority_idx
  on candidate_queue (priority desc, next_attempt_at asc, discovered_at asc)
  where status = 'pending';

-- Authoritative composite/partial indexes for eligible, non-suppressed board queries.
create index if not exists board_profiles_eligible_score_12m_idx
  on board_profiles (score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_score_90d_idx
  on board_profiles (score_90d desc, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_score_30d_idx
  on board_profiles (score_30d desc, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_score_7d_idx
  on board_profiles (score_7d desc, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_total_12m_idx
  on board_profiles (total_12m desc, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_total_7d_idx
  on board_profiles (total_7d desc, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_streak_12m_idx
  on board_profiles (current_streak desc, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_peak_12m_idx
  on board_profiles (best_day_count desc, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_active_12m_idx
  on board_profiles (active_days_12m desc, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_eligible_momentum_30d_idx
  on board_profiles (momentum_30d desc nulls last, score_12m desc, username asc)
  where not suppressed and eligibility_state in ('eligible', 'human_reviewed') and calendar_json is not null;

create index if not exists board_profiles_primary_languages_gin_idx
  on board_profiles using gin (primary_languages);

create index if not exists board_profiles_github_user_id_idx
  on board_profiles (github_user_id)
  where github_user_id is not null;

-- Persisted discovery lane checkpoints and partition cursors (#10).
create table if not exists discovery_checkpoints (
  lane text not null,
  partition_key text not null,
  cursor text,
  watermark text,
  query_version text not null default 'v2',
  state_json jsonb not null default '{}'::jsonb,
  items_discovered integer not null default 0,
  last_error text,
  updated_at timestamptz not null default now(),
  primary key (lane, partition_key)
);

-- Observed rate-limit state and daily provider spend/cost ledger (#7).
create table if not exists rate_limit_state (
  provider text primary key,
  remaining integer,
  limit_total integer,
  reset_at timestamptz,
  retry_after_at timestamptz,
  timeout_streak integer not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists provider_usage_daily (
  usage_date text not null,
  provider text not null,
  requests integer not null default 0,
  cost_points integer not null default 0,
  cost_micro bigint not null default 0,
  errors integer not null default 0,
  total_latency_ms bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (usage_date, provider)
);

-- Bounded public refresh/discovery jobs and privacy-preserving client quotas (#9).
create table if not exists public_jobs (
  id bigserial primary key,
  username text not null,
  kind text not null,
  status text not null default 'queued',
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  result_note text
);

create index if not exists public_jobs_active_user_idx
  on public_jobs (username, kind)
  where status in ('queued', 'running');

create table if not exists client_rate_limits (
  client_hash text not null,
  bucket text not null,
  window_start timestamptz not null,
  hits integer not null default 1,
  primary key (client_hash, bucket, window_start)
);
