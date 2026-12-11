-- The Founding Club Bonus is sized to the dues a club expects to collect in
-- its first season, decided 2026-12-11. This column holds that projection,
-- in cents. PlayFund staff set it on the club in the staff screen
-- (PATCH /admin/clubs/:id with projected_dues_cents).
--
-- Null means no projection has been set, and the club's bonus is then not
-- worked out. No existing row is changed.
--
-- The arithmetic lives in worker/cashback.js and the numbers in
-- worker/cashback-config.js, including the upper bound checked here.
alter table clubs add column if not exists projected_dues_cents integer
  check (projected_dues_cents is null or (projected_dues_cents > 0 and projected_dues_cents <= 1000000000));
