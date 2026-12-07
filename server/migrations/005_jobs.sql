-- Scheduled jobs: select items (filter language or JavaScript) and mail them as an Excel file
create table jobs (
  id            text primary key check (id ~ '^[A-Za-z0-9_-]{1,80}$'),
  name          text not null,
  enabled       boolean not null default true,
  action        text not null default 'mail_report' check (action in ('mail_report')),
  owner         text references users(id) on delete set null,
  schedule      jsonb not null,                    -- repeat rule as for items: {f, i, t, days, by, d, ...}
  filter_kind   text not null default 'query' check (filter_kind in ('query', 'js')),
  filter        text not null default '',
  recipients    text[] not null default '{}',
  subject       text not null default '',
  lang          text not null default 'de' check (lang in ('de', 'en')),
  send_empty    boolean not null default false,
  next_run_at   timestamptz,
  last_run_at   timestamptz,
  last_status   text,
  last_message  text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  updated_by    text
);
create index jobs_next_idx on jobs (next_run_at) where enabled;

-- Every run, for the job's history (who got what, or why it failed)
create table job_runs (
  id           bigserial primary key,
  job_id       text not null references jobs(id) on delete cascade,
  trigger      text not null,                      -- schedule | manual
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  status       text not null default 'running',    -- running | ok | empty | error | missed
  items        integer,
  recipients   text[] not null default '{}',
  message      text not null default ''
);
create index job_runs_job_idx on job_runs (job_id, started_at desc);
