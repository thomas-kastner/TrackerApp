-- Checklists get the same choice (appointment or task) as other items. So far they were always tasks: keep those as tasks.
update items set outlook_kind = 'task' where checklist and outlook;
