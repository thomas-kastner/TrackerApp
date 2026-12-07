-- Who an item is assigned to: mail addresses, separated by "; " (as in Outlook)
alter table items add column if not exists assigned text not null default '';
