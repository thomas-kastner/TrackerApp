-- Statuses are configurable (settings key 'statuses'); the API checks them, so the fixed list goes
alter table items drop constraint if exists items_status_check;
alter table items add constraint items_status_format check (status ~ '^[A-Za-z0-9_-]{1,40}$');
