-- Outlook flag on items (a checkbox in the item window, above Private)
alter table items add column if not exists outlook boolean not null default false;
