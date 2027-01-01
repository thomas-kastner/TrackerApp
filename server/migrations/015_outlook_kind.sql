-- Items with the Outlook box: appointment in the calendar (event) or task in Microsoft To Do (task)
alter table items add column if not exists outlook_kind text not null default 'event' check (outlook_kind in ('event', 'task'));
