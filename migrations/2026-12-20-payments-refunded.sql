-- How much of a payment has been refunded at the processor, in cents. The
-- webhook writes the charge's own running total here, so it is never added
-- up twice. Zero for a payment with no refund.
alter table payments add column if not exists refunded_cents integer not null default 0;
