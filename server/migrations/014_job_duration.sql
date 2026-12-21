-- Outlook job: length of appointments with a time, in minutes (appointments without a time are all-day)
alter table jobs add column if not exists duration_min integer not null default 15;
