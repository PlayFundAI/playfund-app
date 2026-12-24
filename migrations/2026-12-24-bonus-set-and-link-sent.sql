-- Two columns, both empty for every row that exists today.
--
-- clubs.founding_bonus_cents: a Founding Club Bonus amount PlayFund sets for
-- one club, in place of the worked-out one. Null means worked out as usual.
--
-- athletes.payment_link_sent_at: when the family was emailed its payment
-- link, so "send payment links" never mails the same family twice.
alter table public.clubs add column if not exists founding_bonus_cents integer
  check (founding_bonus_cents is null or (founding_bonus_cents > 0 and founding_bonus_cents <= 75000));
alter table public.athletes add column if not exists payment_link_sent_at timestamptz;
