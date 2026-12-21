-- Paying a club in full at the start of a four-payment plan.
--
-- clubs.plan_upfront_enabled: off for every club until staff switch it on.
-- payment_plans.club_paid_upfront: whether the plan was made while its club
--   had that on. It is what the parent agreed to, so it never changes.
-- plan_installments.advance_cents: the club's share of this payment, set
--   aside to be sent to the club at the start. While it is above zero the
--   payment stays with PlayFund when the parent makes it.
-- plan_installments.advance_transfer_id: the processor's reference for the
--   transfer, written once it has been made.
--
-- Safe to run more than once.
alter table clubs add column if not exists plan_upfront_enabled boolean not null default false;
alter table payment_plans add column if not exists club_paid_upfront boolean not null default false;
alter table plan_installments add column if not exists advance_cents integer not null default 0 check (advance_cents >= 0);
alter table plan_installments add column if not exists advance_transfer_id text;
