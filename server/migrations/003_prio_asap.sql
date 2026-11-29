-- New priority ASAP, above Very high
alter table items drop constraint if exists items_prio_check;
alter table items add constraint items_prio_check check (prio in ('asap', 'vhigh', 'high', 'med', 'low'));
