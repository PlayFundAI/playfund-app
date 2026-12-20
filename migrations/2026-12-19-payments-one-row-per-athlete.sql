-- One succeeded payment row per athlete for each payment at the processor.
--
-- A family can pay for several athletes at one club in one payment. The
-- processor holds one payment, and the payments table holds one row per
-- athlete, each for that athlete's own dues, all with the same processor
-- reference. Until now the table took one succeeded row per processor
-- payment (migrations/2026-12-13-payments-one-succeeded-per-intent.sql).
-- This changes that to one succeeded row per processor payment and athlete.
--
-- Everything that was refused before is still refused: a second succeeded
-- row for the same payment and the same athlete. A payment for one athlete,
-- and a payment on a four-payment plan, are recorded exactly as before.
--
-- Combined checkout stays off until a person sets the Worker's
-- COMBINED_CHECKOUT setting to "on". Apply this first, then switch it on.
-- Switched on without this, a combined payment is not recorded: the Worker
-- answers the processor's report with an error and the processor keeps
-- sending it, until this is applied.
--
-- Applied by a person, in one go. Everything below is one transaction: if
-- any part of it fails, nothing is changed. Safe to run again.
--
-- To go back: switch COMBINED_CHECKOUT off first. The old index can only be
-- put back while no processor payment has more than one succeeded row.

begin;

create unique index if not exists payments_one_succeeded_per_intent_athlete
  on payments (stripe_payment_intent, athlete_id) where status = 'succeeded';

drop index if exists payments_one_succeeded_per_intent;

commit;
