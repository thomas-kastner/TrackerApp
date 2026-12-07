-- Which columns a report job sends (mail table and Excel); null = the default set
alter table jobs add column if not exists columns jsonb;
