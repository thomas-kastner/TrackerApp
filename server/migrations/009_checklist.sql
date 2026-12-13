-- Checklist items: they have no due date whatsoever (no date, no repeat rule, never overdue, no reminders)
alter table items add column if not exists checklist boolean not null default false;
