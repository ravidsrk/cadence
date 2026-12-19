-- M2/M3/M4 History Snapshots, Language Cohorts, Ownership/Suppression,
-- Opt-In Digests, Privacy-Aware Telemetry, and Pilot Community Boards
-- (#13, #14, #15, #17, #21, #24, #26).

-- Daily profile metric snapshots for reproducible history & weekly recaps (#13, #19).
create table if not exists profile_daily_snapshots (
  snapshot_date text not null,
  username text not null,
  metric_version text not null default 'v1',
  eligibility_state text not null default 'eligible',
  visibility_scope text not null default 'unknown',
  total_12m integer not null default 0,
  total_90d integer not null default 0,
  total_30d integer not null default 0,
  total_7d integer not null default 0,
  active_days_12m integer not null default 0,
  current_streak integer not null default 0,
  longest_streak integer not null default 0,
  best_day_count integer not null default 0,
  score_12m integer not null default 0,
  score_90d integer not null default 0,
  score_30d integer not null default 0,
  score_7d integer not null default 0,
  observed_at timestamptz not null default now(),
  primary key (snapshot_date, username, metric_version)
);

create index if not exists profile_daily_snapshots_user_date_idx
  on profile_daily_snapshots (username, snapshot_date desc);

-- Versioned authoritative leaderboard snapshots (#13, #27).
create table if not exists leaderboard_snapshots (
  snapshot_date text not null,
  window_key text not null,
  sort_key text not null,
  cohort_key text not null default 'all',
  metric_version text not null default 'v1',
  population_count integer not null default 0,
  generated_at timestamptz not null default now(),
  primary key (snapshot_date, window_key, sort_key, cohort_key, metric_version)
);

create table if not exists leaderboard_snapshot_ranks (
  snapshot_date text not null,
  window_key text not null,
  sort_key text not null,
  cohort_key text not null default 'all',
  metric_version text not null default 'v1',
  username text not null,
  rank integer not null,
  score_value integer not null default 0,
  metric_value integer not null default 0,
  primary key (snapshot_date, window_key, sort_key, cohort_key, metric_version, username)
);

create index if not exists leaderboard_snapshot_ranks_lookup_idx
  on leaderboard_snapshot_ranks (snapshot_date, window_key, sort_key, cohort_key, metric_version, rank asc);

create index if not exists leaderboard_snapshot_ranks_user_idx
  on leaderboard_snapshot_ranks (username, snapshot_date desc);

-- Multi-label repository language evidence for server-ranked cohorts (#14).
create table if not exists profile_languages (
  username text not null,
  language text not null,
  repo_count integer not null default 0,
  total_stars integer not null default 0,
  confidence double precision not null default 0,
  evidence_source text not null default 'public-repos',
  observed_at timestamptz not null default now(),
  primary key (username, language)
);

create index if not exists profile_languages_lang_user_idx
  on profile_languages (language, username);

-- Auditable eligibility override & review history (#15).
create table if not exists eligibility_audit_log (
  id bigserial primary key,
  username text not null,
  github_user_id bigint,
  previous_state text,
  next_state text not null,
  actor text not null,
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists eligibility_audit_log_user_idx
  on eligibility_audit_log (username, created_at desc);

-- Verified profile ownership, persistent suppression, and correction requests (#17).
create table if not exists profile_claims (
  github_user_id bigint primary key,
  username text not null,
  verified_via text not null,
  verified_at timestamptz not null default now(),
  suppressed boolean not null default false,
  suppressed_at timestamptz,
  suppression_reason text,
  updated_at timestamptz not null default now()
);

create index if not exists profile_claims_username_idx
  on profile_claims (lower(username));

create table if not exists ownership_challenges (
  token_hash text primary key,
  username text not null,
  github_user_id bigint,
  challenge_code text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists correction_requests (
  id bigserial primary key,
  github_user_id bigint,
  username text not null,
  kind text not null,
  details text not null,
  status text not null default 'open',
  audit_note text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create index if not exists correction_requests_user_idx
  on correction_requests (lower(username), created_at desc);

-- Opt-in weekly digest subscriptions and idempotent delivery log (#21).
create table if not exists digest_subscriptions (
  id bigserial primary key,
  github_user_id bigint,
  username text not null,
  destination_hash text not null,
  destination_masked text not null,
  destination_channel text not null default 'email',
  verified boolean not null default false,
  verification_token_hash text,
  unsubscribe_token_hash text not null,
  frequency text not null default 'weekly',
  include_rank boolean not null default true,
  include_portfolio boolean not null default true,
  paused boolean not null default false,
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  unsubscribed_at timestamptz
);

create index if not exists digest_subscriptions_user_idx
  on digest_subscriptions (lower(username));

create table if not exists digest_deliveries (
  subscription_id bigint not null references digest_subscriptions(id) on delete cascade,
  week_key text not null,
  status text not null,
  adapter text not null,
  preview_hash text,
  error text,
  sent_at timestamptz not null default now(),
  primary key (subscription_id, week_key)
);

-- Minimal privacy-aware first-party product telemetry (#24).
create table if not exists telemetry_events (
  id bigserial primary key,
  event_name text not null,
  session_hash text,
  route text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists telemetry_events_name_time_idx
  on telemetry_events (event_name, created_at desc);

create index if not exists telemetry_events_session_time_idx
  on telemetry_events (session_hash, created_at desc)
  where session_hash is not null;

-- Pilot opt-in community boards with explicit documented membership (#26).
create table if not exists community_boards (
  slug text primary key,
  name text not null,
  description text not null,
  membership_policy text not null,
  is_pilot boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists community_board_members (
  board_slug text not null references community_boards(slug) on delete cascade,
  username text not null,
  role text not null default 'member',
  evidence_source text not null default 'opt-in',
  added_at timestamptz not null default now(),
  primary key (board_slug, username)
);

-- Seed pilot community board definitions (explicitly marked as pilot / documented membership).
insert into community_boards (slug, name, description, membership_policy, is_pilot) values
  (
    'oss-tooling',
    'Open-Source Tooling Maintainers (Pilot)',
    'Collective public rhythm across build tools, compilers, and developer infrastructure maintainers.',
    'Documented opt-in / public-maintainer seed roster; collective contribution context only, never an employee performance ranking.',
    true
  ),
  (
    'web-frameworks',
    'Web Frameworks & UI Maintainers (Pilot)',
    'Public shipping and review rhythm across open-source frontend frameworks and component libraries.',
    'Documented opt-in / public-maintainer seed roster; members can verify ownership to correct or suppress listing at any time.',
    true
  ),
  (
    'rust-systems',
    'Rust & Systems Contributors (Pilot)',
    'Public shipping activity across Rust CLI, serialization, and systems tooling maintainers.',
    'Documented opt-in / public-maintainer seed roster; public repository activity only.',
    true
  )
on conflict (slug) do nothing;

insert into community_board_members (board_slug, username, role, evidence_source) values
  ('oss-tooling', 'evanw', 'maintainer', 'pilot-seed'),
  ('oss-tooling', 'mitchellh', 'maintainer', 'pilot-seed'),
  ('oss-tooling', 'sindresorhus', 'maintainer', 'pilot-seed'),
  ('oss-tooling', 'antfu', 'maintainer', 'pilot-seed'),
  ('web-frameworks', 'yyx990803', 'maintainer', 'pilot-seed'),
  ('web-frameworks', 'gaearon', 'maintainer', 'pilot-seed'),
  ('web-frameworks', 'rich-harris', 'maintainer', 'pilot-seed'),
  ('web-frameworks', 'tannerlinsley', 'maintainer', 'pilot-seed'),
  ('web-frameworks', 'shadcn', 'maintainer', 'pilot-seed'),
  ('rust-systems', 'burntsushi', 'maintainer', 'pilot-seed'),
  ('rust-systems', 'dtolnay', 'maintainer', 'pilot-seed'),
  ('rust-systems', 'torvalds', 'maintainer', 'pilot-seed')
on conflict (board_slug, username) do nothing;
