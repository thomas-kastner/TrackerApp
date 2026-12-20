-- Outlook appointments are now written with Microsoft Graph: the id of each item's event in the connected calendar
alter table calendar_sync add column if not exists event_id text;
