-- Every item gets a unique 5-digit number (10001-99999) that the page shows.
-- Existing items are numbered in the order they were created.
alter table items add column num integer;
update items i set num = s.n
  from (select id, 10000 + row_number() over (order by created_at, id) as n from items) s
 where i.id = s.id;
alter table items alter column num set not null;
alter table items add constraint items_num_key unique (num);
alter table items add constraint items_num_range check (num between 10001 and 99999);

-- The lowest free number: gaps left by deleted items first, then the highest + 1.
-- Callers take pg_advisory_xact_lock(727275) first, so two new items never get the same number.
create function next_item_num() returns integer language sql stable as $$
  select case
    when not exists (select 1 from items where num = 10001) then 10001
    else (select min(a.num) + 1 from items a
           where a.num < 99999 and not exists (select 1 from items b where b.num = a.num + 1))
  end
$$;
