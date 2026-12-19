-- 0007: Scale-validated partial indexes matching loadBoard() exact eligibility
-- predicate (#12) + encrypted opt-in digest email storage for Resend delivery (#21).

-- Partial indexes matching the exact WHERE predicate used by loadBoard() so
-- PostgreSQL performs O(log N) Index Scans on 100k+ profiles for all primary
-- windows, sorts, and keyset cursors.
create index if not exists bp_live_score_12m_idx
  on board_profiles (score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_score_90d_idx
  on board_profiles (score_90d desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_score_30d_idx
  on board_profiles (score_30d desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_score_7d_idx
  on board_profiles (score_7d desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_streak_12m_idx
  on board_profiles (current_streak desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_streak_30d_idx
  on board_profiles (streak_30d desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_streak_7d_idx
  on board_profiles (streak_7d desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_total_12m_idx
  on board_profiles (total_12m desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_total_30d_idx
  on board_profiles (total_30d desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_total_7d_idx
  on board_profiles (total_7d desc, score_12m desc, username asc)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

create index if not exists bp_live_languages_gin_idx
  on board_profiles using gin (primary_languages)
  where not suppressed
    and eligibility_state in ('eligible', 'human_reviewed', 'suspected_automation', 'inactive')
    and calendar_json is not null;

-- Encrypted opt-in destination email for verified weekly digest delivery (#21).
-- Cleared to NULL immediately upon unsubscribe so unsubscribed addresses are not retained.
alter table digest_subscriptions
  add column if not exists destination_email_enc text;
