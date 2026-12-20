-- Lets a club mark an athlete as paid outside PlayFund (cash, a check, a
-- payment app). Run once, by a person, in the database's SQL editor. Safe to
-- run again.
--
-- Until this has run, the Worker's "mark as paid outside" request is refused
-- with a message and changes nothing. Everything else works as before.
begin;

-- athletes.payment_status is held to a list of values by a check constraint,
-- so the list gains 'paid_outside'. The constraint is found by what it says,
-- not by its name, and is replaced by one that allows every value it allowed
-- before and the new one. No value (null) stays allowed, as it is today.
--
-- If the constraint is not a plain list of values, or the column is an enum
-- type, this stops with a message and changes nothing.
do $$
declare
  c record;
  allowed text[];
  col_type text;
begin
  for c in
    select con.conname, pg_get_constraintdef(con.oid) as def
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace ns on ns.oid = rel.relnamespace
    where ns.nspname = 'public' and rel.relname = 'athletes' and con.contype = 'c'
  loop
    if c.def not like '%payment_status%' then
      continue;
    end if;
    if c.def like '%paid_outside%' then
      continue;
    end if;
    if c.def !~ '^CHECK \(\(payment_status = ANY \(' then
      raise exception 'athletes has a check constraint (%) on payment_status that is not a plain list of values: %. Add paid_outside to it by hand, then run this again.', c.conname, c.def;
    end if;
    select array_agg(distinct v) into allowed
    from (
      -- The list is written either as ARRAY['a'::text, ...] or as one
      -- '{a,b}'::text[] value. Both are read.
      select unnest(case when m[1] like '{%' then m[1]::text[] else array[m[1]] end) as v
      from regexp_matches(c.def, '''([^'']+)''', 'g') as m
      union
      select 'paid_outside'
    ) vals;
    execute format('alter table athletes drop constraint %I', c.conname);
    execute format(
      'alter table athletes add constraint %I check (payment_status = any (%L::text[]))',
      c.conname, allowed
    );
  end loop;

  select t.typname into col_type
  from pg_attribute a
  join pg_class rel on rel.oid = a.attrelid
  join pg_namespace ns on ns.oid = rel.relnamespace
  join pg_type t on t.oid = a.atttypid
  where ns.nspname = 'public' and rel.relname = 'athletes'
    and a.attname = 'payment_status' and t.typtype = 'e';
  if col_type is not null and not exists (
    select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid
    where t.typname = col_type and e.enumlabel = 'paid_outside'
  ) then
    raise exception 'athletes.payment_status is the enum type %, which has no paid_outside. Add it, then run this again.', col_type;
  end if;
end $$;

-- How the club says the family paid, and when the club marked it. Both are
-- empty for every athlete who is not marked.
alter table athletes add column if not exists paid_outside_method text;
alter table athletes add column if not exists paid_outside_at timestamptz;
alter table athletes drop constraint if exists athletes_paid_outside_method_check;
alter table athletes add constraint athletes_paid_outside_method_check
  check (paid_outside_method is null or paid_outside_method in ('cash', 'check', 'app', 'other'));

commit;
