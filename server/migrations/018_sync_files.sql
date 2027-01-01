-- Images in the notes and attached files go along as attachments: our file id -> { id: attachment id there } or { err: why not }
alter table calendar_sync add column if not exists files jsonb not null default '{}';
