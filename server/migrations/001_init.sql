-- TrackerApp schema, version 1

-- People who signed in through Keycloak. Keycloak proves who someone is; the role lives here.
create table users (
  id          text primary key,                 -- Keycloak subject (sub)
  username    text not null default '',
  name        text not null default '',
  email       text not null default '',
  role        text not null default 'member' check (role in ('admin', 'member', 'readonly')),
  active      boolean not null default true,    -- false = removed from the tracker, sign-in refused
  first_seen  timestamptz not null default now(),
  last_seen   timestamptz not null default now()
);

-- Browser sessions (cookie holds a random id; only its SHA-256 is stored)
create table sessions (
  id_hash     text primary key,
  user_id     text not null references users(id) on delete cascade,
  id_token    text,
  created_at  timestamptz not null default now(),
  last_used   timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index sessions_user_idx on sessions (user_id);

-- Pending sign-ins (OIDC state, PKCE verifier, nonce), kept for ten minutes
create table auth_states (
  state       text primary key,
  verifier    text not null,
  nonce       text not null,
  next        text not null default '/',
  created_at  timestamptz not null default now()
);

create table categories (
  id     text primary key,
  name   text not null,
  sort   integer not null default 999,
  title  text not null default ''               -- older card headline, used only until cards are set up
);
create unique index categories_name_ci on categories (lower(name));

-- Small shared settings: companies {list: [...]}, cards {list: [{id, title, order, cats}]}
create table settings (
  key         text primary key,
  value       jsonb not null,
  updated_at  timestamptz not null default now(),
  updated_by  text
);

create table files (
  id           text primary key check (id ~ '^[a-f0-9]{32}$'),
  name         text not null,
  mime         text not null,
  size         bigint not null,
  uploaded_by  text references users(id) on delete set null,
  uploaded_at  timestamptz not null default now()
);

create table items (
  id          text primary key,
  title       text not null,
  status      text not null check (status in ('open', 'backlog', 'started', 'doing', 'done')),
  prio        text not null check (prio in ('vhigh', 'high', 'med', 'low')),
  company     text not null default '',
  category    text not null default '',
  due         date,                              -- one date
  due_time    text not null default '',
  rep         jsonb,                             -- repeat rule (see src/schedule.js)
  notes       text not null default '',
  notes_html  text not null default '',
  attachments jsonb not null default '[]',
  created_at  timestamptz not null default now(),
  created_by  text,
  updated_at  timestamptz not null default now(),
  updated_by  text
);
create index items_category_idx on items (category);
create index items_status_idx on items (status);

-- Change log, written by the server on every change
create table change_log (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  action      text not null check (action in ('created', 'updated', 'status', 'deleted')),
  item_id     text,
  item_title  text not null default '',
  by_user     text,
  changes     jsonb not null default '[]'
);
create index change_log_at_idx on change_log (at desc);
create index change_log_item_idx on change_log (item_id);

-- Each person's remembered filters and display settings (private)
create table user_prefs (
  user_id     text primary key references users(id) on delete cascade,
  prefs       jsonb not null default '{}',
  updated_at  timestamptz not null default now()
);

-- Reminder mails already sent, one per item and occurrence
create table reminders_sent (
  item_id     text not null,
  occurrence  timestamptz not null,
  sent_at     timestamptz not null default now(),
  primary key (item_id, occurrence)
);
