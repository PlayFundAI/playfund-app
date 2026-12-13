-- The four-payment plan run by PlayFund for a club, decided 2026-12-11.
--
-- A parent pays the dues in four payments, two weeks apart. The first is
-- taken at registration and the rest are charged automatically. The numbers
-- live in worker/plan-config.js and the arithmetic in worker/plan.js.
--
-- Nothing changes for any club when this is applied: the plan is off until
-- staff switch it on for a club (PATCH /admin/clubs/:id with
-- playfund_plan_enabled). Until this is applied the Worker treats the plan
-- as off everywhere.
--
-- Applied by a person, in one go. Everything below is one transaction: if
-- any part of it fails, nothing is changed.
--
-- Every column is also added on its own with "add column if not exists", so
-- the result is the same whether or not an earlier version of this file was
-- ever applied.

begin;

-- An athlete on a plan has payment_status 'plan_active' or 'plan_paused',
-- and one whose plan staff cancelled after money was paid on it has
-- 'plan_cancelled'. athletes.payment_status is held to a list of values by
-- a check constraint, so the list gains these three. The constraint is
-- found by what it says, not by its name, and is replaced by one that
-- allows every value it allowed before and the three new ones. No value
-- (null) stays allowed, as it is today.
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
    if c.def like '%plan_active%' and c.def like '%plan_paused%' and c.def like '%plan_cancelled%' then
      continue;
    end if;
    if c.def !~ '^CHECK \(\(payment_status = ANY \(' then
      raise exception 'athletes has a check constraint (%) on payment_status that is not a plain list of values: %. Add plan_active, plan_paused and plan_cancelled to it by hand, then run this again.', c.conname, c.def;
    end if;
    select array_agg(distinct v) into allowed
    from (
      select m[1] as v from regexp_matches(c.def, '''([^'']+)''', 'g') as m
      union
      select unnest(array['plan_active', 'plan_paused', 'plan_cancelled'])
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
    where t.typname = col_type and e.enumlabel = 'plan_cancelled'
  ) then
    raise exception 'athletes.payment_status is the enum type %, which has no plan_active, plan_paused and plan_cancelled. Add them to it, then run this again.', col_type;
  end if;
end $$;

-- athletes.payment_method and payments.status are also held to lists. The
-- plan writes only 'card' to the first and 'succeeded' or 'failed' to the
-- second, which both lists already allow, so neither is changed here.

-- The switch, per club. Staff turn it on after the club agrees to the plan
-- terms.
alter table clubs add column if not exists playfund_plan_enabled boolean not null default false;

-- One row per plan. It is created 'pending' when the parent agrees to the
-- terms, with the time and the version of the terms agreed to, and becomes
-- 'active' when the first payment succeeds.
--
-- stripe_customer and stripe_payment_method are the processor's references
-- to the parent and the saved card. No card number is ever stored here.
--
-- fee_bps is the club's rate on the day the plan was made. Every payment of
-- the plan uses it, whatever the club's rate becomes later.
--
-- An athlete with a plan cannot be deleted while the plan row exists. The
-- Worker removes a plan nothing was ever paid on along with its athlete,
-- and refuses to remove an athlete whose plan has a payment on it.
create table if not exists payment_plans (
  id uuid primary key default gen_random_uuid(),
  athlete_id uuid not null references athletes(id),
  club_id uuid not null references clubs(id),
  parent_email text not null,
  total_cents integer not null check (total_cents > 0),
  fee_bps integer not null check (fee_bps between 0 and 10000),
  status text not null default 'pending'
    check (status in ('pending', 'active', 'paused', 'complete', 'cancelled')),
  stripe_customer text,
  stripe_payment_method text,
  terms_version text not null,
  consented_at timestamptz not null,
  -- When the checkout for the first payment was last opened. A plan still
  -- in checkout counts toward the ceiling for a short while after this.
  checkout_started_at timestamptz,
  -- Set when staff use the plan's one date move.
  date_moved_at timestamptz,
  -- Set when the email saying the plan is set up has gone out, and when
  -- the one saying it is paused has.
  confirmed_email_sent_at timestamptz,
  paused_email_sent_at timestamptz,
  created_at timestamptz not null default now()
);

alter table payment_plans add column if not exists athlete_id uuid not null references athletes(id);
alter table payment_plans add column if not exists club_id uuid not null references clubs(id);
alter table payment_plans add column if not exists parent_email text not null;
alter table payment_plans add column if not exists total_cents integer not null check (total_cents > 0);
alter table payment_plans add column if not exists fee_bps integer not null check (fee_bps between 0 and 10000);
alter table payment_plans add column if not exists status text not null default 'pending'
  check (status in ('pending', 'active', 'paused', 'complete', 'cancelled'));
alter table payment_plans add column if not exists stripe_customer text;
alter table payment_plans add column if not exists stripe_payment_method text;
alter table payment_plans add column if not exists terms_version text not null;
alter table payment_plans add column if not exists consented_at timestamptz not null;
alter table payment_plans add column if not exists checkout_started_at timestamptz;
alter table payment_plans add column if not exists date_moved_at timestamptz;
alter table payment_plans add column if not exists confirmed_email_sent_at timestamptz;
alter table payment_plans add column if not exists paused_email_sent_at timestamptz;
alter table payment_plans add column if not exists created_at timestamptz not null default now();

create index if not exists payment_plans_athlete_id_idx on payment_plans (athlete_id);
create index if not exists payment_plans_club_id_idx on payment_plans (club_id);
create index if not exists payment_plans_status_idx on payment_plans (status);

-- An athlete has at most one plan running at a time, and at most one that
-- has been started and not yet paid for.
create unique index if not exists payment_plans_one_running_per_athlete
  on payment_plans (athlete_id) where status in ('active', 'paused');
create unique index if not exists payment_plans_one_pending_per_athlete
  on payment_plans (athlete_id) where status = 'pending';

-- The four payments of a plan.
--
-- attempts counts automatic charges tried. The daily run raises it before
-- it charges, so two runs on the same day cannot charge twice.
-- first_attempt_at is when the first of them was made: the retry days and
-- the grace period count from that day. attempt_customer is the processor's
-- reference to the parent that charge was made against, kept so the charge
-- can be looked up.
-- stuck_runs counts the runs in a row on which the charge could not
-- be made or its outcome could not be checked. Staff are told at three.
-- reminder_claimed_at is when a run took the reminder in hand, and
-- reminder_sent_at is when the email service accepted it. A payment is
-- charged only after the second.
-- attempt_state says how the latest one ended: 'open' while its outcome is
-- not on record, 'declined' when the card was declined, 'error' when the
-- charge could not be made for another reason (last_error says what). Null
-- when none has been made since the payment was last scheduled.
-- stripe_payment_intent is the processor's reference for the latest charge,
-- or for the payment that paid it.
-- checkout_session is the processor's reference for a checkout page that is
-- open for this payment, so it can be closed before the card is charged.
-- shortfall_sent_cents and shortfall_transfer_id record what a person sent
-- the club for a missed payment, and the processor's reference for it.
-- shortfall_late_cents and shortfall_late_transfer_id record a second
-- transfer: the rest of the club's share, sent after the parent made a
-- payment whose shortfall had been cut short by the cap.
create table if not exists plan_installments (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references payment_plans(id) on delete cascade,
  number integer not null check (number between 1 and 4),
  amount_cents integer not null check (amount_cents > 0),
  due_date date not null,
  status text not null default 'due'
    check (status in ('due', 'paid', 'failed_retrying', 'missed')),
  attempts integer not null default 0 check (attempts >= 0),
  attempt_state text check (attempt_state in ('open', 'declined', 'error')),
  last_error text,
  last_attempt_at timestamptz,
  paid_at timestamptz,
  stripe_payment_intent text,
  checkout_session text,
  reminder_sent_at timestamptz,
  reminder_claimed_at timestamptz,
  -- When the emails about a charge that did not go through went out: the
  -- first one, and the second one a week after the due date.
  failed_email_sent_at timestamptz,
  retry_email_sent_at timestamptz,
  shortfall_sent_cents integer not null default 0 check (shortfall_sent_cents >= 0),
  shortfall_transfer_id text,
  shortfall_late_cents integer not null default 0 check (shortfall_late_cents >= 0),
  shortfall_late_transfer_id text,
  first_attempt_at timestamptz,
  attempt_customer text,
  stuck_runs integer not null default 0 check (stuck_runs >= 0),
  created_at timestamptz not null default now(),
  constraint plan_installments_plan_number_key unique (plan_id, number)
);

alter table plan_installments add column if not exists plan_id uuid not null references payment_plans(id) on delete cascade;
alter table plan_installments add column if not exists number integer not null check (number between 1 and 4);
alter table plan_installments add column if not exists amount_cents integer not null check (amount_cents > 0);
alter table plan_installments add column if not exists due_date date not null;
alter table plan_installments add column if not exists status text not null default 'due'
  check (status in ('due', 'paid', 'failed_retrying', 'missed'));
alter table plan_installments add column if not exists attempts integer not null default 0 check (attempts >= 0);
alter table plan_installments add column if not exists attempt_state text check (attempt_state in ('open', 'declined', 'error'));
alter table plan_installments add column if not exists last_error text;
alter table plan_installments add column if not exists last_attempt_at timestamptz;
alter table plan_installments add column if not exists paid_at timestamptz;
alter table plan_installments add column if not exists stripe_payment_intent text;
alter table plan_installments add column if not exists checkout_session text;
alter table plan_installments add column if not exists reminder_sent_at timestamptz;
alter table plan_installments add column if not exists reminder_claimed_at timestamptz;
alter table plan_installments add column if not exists failed_email_sent_at timestamptz;
alter table plan_installments add column if not exists retry_email_sent_at timestamptz;
alter table plan_installments add column if not exists shortfall_sent_cents integer not null default 0 check (shortfall_sent_cents >= 0);
alter table plan_installments add column if not exists shortfall_transfer_id text;
alter table plan_installments add column if not exists shortfall_late_cents integer not null default 0 check (shortfall_late_cents >= 0);
alter table plan_installments add column if not exists shortfall_late_transfer_id text;
alter table plan_installments add column if not exists first_attempt_at timestamptz;
alter table plan_installments add column if not exists attempt_customer text;
alter table plan_installments add column if not exists stuck_runs integer not null default 0 check (stuck_runs >= 0);
alter table plan_installments add column if not exists created_at timestamptz not null default now();

create index if not exists plan_installments_plan_id_idx on plan_installments (plan_id);
create index if not exists plan_installments_due_date_idx on plan_installments (due_date);

-- Row level security on, with no policies, the same as the events table:
-- only the Worker, which uses the service key, reads or writes these.
alter table payment_plans enable row level security;
alter table plan_installments enable row level security;

-- payments.installment_number already exists. The Worker now writes it for
-- a plan payment (1 to 4).
--
-- A payment row belongs to its athlete and goes when the athlete is
-- deleted, which is one more reason the Worker refuses to remove an athlete
-- whose plan has a payment on it.

commit;
