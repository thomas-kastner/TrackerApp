-- Private items: appointments sent for them are marked private (Outlook: Sensitivity = Private)
alter table items add column if not exists private boolean not null default false;
