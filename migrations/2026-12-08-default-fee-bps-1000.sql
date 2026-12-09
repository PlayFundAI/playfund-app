-- PlayFund's standard rate on installments is 10%, decided 2026-12-03.
--
-- The column default was 800 (see 2026-09-16-default-fee-bps-800.sql), while
-- the Worker's DEFAULT_FEE_BPS and the app's fallback are 1000. One number in
-- all three places, so a club created without a rate reads the same
-- everywhere.
--
-- Existing rows are deliberately NOT changed. A club's rate is what was agreed
-- with that club.
alter table clubs alter column fee_bps set default 1000;
