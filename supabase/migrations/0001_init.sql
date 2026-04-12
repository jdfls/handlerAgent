-- Handler — initial schema.
-- Mirrors the table spec in CLAUDE.md. All DDL is idempotent.

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- courses
-- ---------------------------------------------------------------------------
create table if not exists courses (
  id                   uuid primary key default gen_random_uuid(),
  canvas_course_id     bigint not null unique,
  course_code          text not null,
  course_name          text not null,
  semester             text not null,
  status               text not null check (status in ('active', 'archived')),
  syllabus_content     text,
  grading_weights_json jsonb,
  key_dates_json       jsonb,
  created_at           timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- assignments
-- real_deadline is stored as an encrypted string (AES-256-GCM, base64).
-- ---------------------------------------------------------------------------
create table if not exists assignments (
  id                   uuid primary key default gen_random_uuid(),
  course_id            uuid not null references courses(id) on delete cascade,
  canvas_assignment_id bigint not null unique,
  description          text,
  real_deadline        text not null,
  buffer_days          integer not null check (buffer_days >= 0),
  chunks_json          jsonb,
  calendar_event_ids   jsonb,
  status               text not null,
  created_at           timestamptz not null default now()
);

create index if not exists assignments_course_id_idx on assignments(course_id);

-- ---------------------------------------------------------------------------
-- chunks
-- ---------------------------------------------------------------------------
create table if not exists chunks (
  id                 uuid primary key default gen_random_uuid(),
  assignment_id      uuid not null references assignments(id) on delete cascade,
  scheduled_start    timestamptz not null,
  scheduled_end      timestamptz not null,
  actual_start       timestamptz,
  actual_end         timestamptz,
  status             text not null check (status in ('upcoming', 'complete', 'rescheduled', 'expired')),
  reschedule_count   integer not null default 0 check (reschedule_count >= 0),
  calendar_event_id  text
);

create index if not exists chunks_assignment_id_idx on chunks(assignment_id);
create index if not exists chunks_status_idx on chunks(status);

-- ---------------------------------------------------------------------------
-- mystery_blocks
-- ---------------------------------------------------------------------------
create table if not exists mystery_blocks (
  id                uuid primary key default gen_random_uuid(),
  assignment_id     uuid not null references assignments(id) on delete cascade,
  calendar_event_id text,
  is_real           boolean not null,
  revealed          boolean not null default false
);

create index if not exists mystery_blocks_assignment_id_idx on mystery_blocks(assignment_id);

-- ---------------------------------------------------------------------------
-- exam_reveal_tokens
-- Tokens are fungible: spent_on_mystery_block_id may reference any mystery
-- block, not just ones belonging to originating_assignment_id.
-- ---------------------------------------------------------------------------
create table if not exists exam_reveal_tokens (
  id                        uuid primary key default gen_random_uuid(),
  originating_assignment_id uuid not null references assignments(id) on delete cascade,
  spent                     boolean not null default false,
  spent_on_mystery_block_id uuid references mystery_blocks(id) on delete set null,
  expired                   boolean not null default false,
  created_at                timestamptz not null default now()
);

create index if not exists exam_reveal_tokens_origin_idx on exam_reveal_tokens(originating_assignment_id);

-- ---------------------------------------------------------------------------
-- settings (key/value — used for friend_password_hash and similar)
-- ---------------------------------------------------------------------------
create table if not exists settings (
  id    uuid primary key default gen_random_uuid(),
  key   text not null unique,
  value text
);

-- ---------------------------------------------------------------------------
-- learning_files — one row per course, append-only text blob.
-- ---------------------------------------------------------------------------
create table if not exists learning_files (
  id        uuid primary key default gen_random_uuid(),
  course_id uuid not null unique references courses(id) on delete cascade,
  content   text not null default ''
);

-- ---------------------------------------------------------------------------
-- oauth_tokens — encrypted provider tokens (microsoft, google).
-- ---------------------------------------------------------------------------
create table if not exists oauth_tokens (
  id              uuid primary key default gen_random_uuid(),
  provider        text not null unique,
  encrypted_token text not null,
  updated_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- jobs_log
-- ---------------------------------------------------------------------------
create table if not exists jobs_log (
  id         uuid primary key default gen_random_uuid(),
  job_name   text not null,
  status     text not null,
  error      text,
  created_at timestamptz not null default now()
);

create index if not exists jobs_log_created_at_idx on jobs_log(created_at desc);

-- ---------------------------------------------------------------------------
-- buffer_config — weighted deadline buffer distribution.
-- ---------------------------------------------------------------------------
create table if not exists buffer_config (
  id           uuid primary key default gen_random_uuid(),
  weights_json jsonb not null
);

-- Seed default buffer weights if the table is empty.
insert into buffer_config (weights_json)
select '{"0": 0.4, "1": 0.3, "2": 0.2, "3": 0.1}'::jsonb
where not exists (select 1 from buffer_config);
