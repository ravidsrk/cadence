-- 0008: Voluntary anonymized maintainer feedback & opt-in study consent (#24, #25).
-- Stores zero raw IPs, emails, or credentials; only coarse role band, theme tags,
-- explicit interview consent flag, and optional sanitized note.

create table if not exists maintainer_feedback (
  id bigserial primary key,
  role_band text not null default 'unspecified',
  helpful boolean not null,
  preferred_surface text not null default 'profile',
  themes text[] not null default '{}'::text[],
  interview_consent boolean not null default false,
  note text,
  created_at timestamptz not null default now()
);

create index if not exists maintainer_feedback_created_idx
  on maintainer_feedback (created_at desc);
