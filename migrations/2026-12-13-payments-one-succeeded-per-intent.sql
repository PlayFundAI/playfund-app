-- One succeeded payment row per payment at the processor.
--
-- The Worker records a succeeded payment by looking for its row and adding
-- one when there is none. Two reports of the same payment arriving at the
-- same moment can both find none. This index makes the database refuse the
-- second row, and the Worker treats that refusal as "already recorded".
--
-- Only rows with status 'succeeded' are covered. A payment can still have
-- any number of 'failed' rows, and rows with no processor reference are
-- not held to anything.
--
-- The Worker behaves as it did before until this is applied, and needs no
-- change afterwards.
--
-- Applied by a person, in one go. Everything below is one transaction: if
-- any part of it fails, nothing is changed.
--
-- If the table already holds two succeeded rows for the same payment, this
-- stops with a message that says how many payments are affected, and
-- changes nothing. It does not remove or alter any row. A person decides
-- which row of each pair to keep, then runs this again. To list them:
--
--   select stripe_payment_intent, count(*), array_agg(id order by created_at)
--   from payments
--   where status = 'succeeded' and stripe_payment_intent is not null
--   group by stripe_payment_intent
--   having count(*) > 1;
--
-- Safe to run again: the index is created only if it is not there.

begin;

do $$
declare
  repeated integer;
begin
  select count(*) into repeated
  from (
    select stripe_payment_intent
    from payments
    where status = 'succeeded' and stripe_payment_intent is not null
    group by stripe_payment_intent
    having count(*) > 1
  ) pairs;
  if repeated > 0 then
    raise exception '% payment(s) have more than one succeeded row in payments. Nothing was changed. Keep one row for each, then run this again.', repeated;
  end if;
end $$;

create unique index if not exists payments_one_succeeded_per_intent
  on payments (stripe_payment_intent) where status = 'succeeded';

commit;
