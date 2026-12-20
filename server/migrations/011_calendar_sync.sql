-- Outlook appointments: the Outlook sync job (Settings → Jobs) sends items with the Outlook box ticked as
-- calendar invitations. Per item: what was sent last, to whom, and the iCalendar SEQUENCE number.
-- No foreign key: when an item is deleted, the next run still knows whom to send the cancellation.
create table if not exists calendar_sync (
  item_id     text primary key,
  seq         integer not null default -1,
  hash        text,
  recipients  text[] not null default '{}',
  snapshot    jsonb,
  status      text not null default 'waiting',   -- sent | cancelled | waiting | error
  message     text not null default '',
  sent_at     timestamptz
);
alter table jobs drop constraint if exists jobs_action_check;
alter table jobs add constraint jobs_action_check check (action in ('mail_report', 'outlook_sync'));
