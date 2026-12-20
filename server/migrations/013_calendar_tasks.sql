-- Checklist items with the Outlook box become Microsoft To Do tasks: event_id then holds the task id
alter table calendar_sync add column if not exists kind text not null default 'event';   -- event | task
