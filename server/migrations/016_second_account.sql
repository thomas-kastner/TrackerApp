-- Which Microsoft account holds the appointment / task: the one under Settings → Mail (main) or the second one (work)
alter table calendar_sync add column if not exists account text not null default 'main' check (account in ('main', 'work'));
