-- A club can invite a team admin (a coach or team manager) to look after one
-- team. The Worker has saved that role as 'team_admin' since the invite was
-- built, but the role check on user_profiles never listed it, so the save was
-- refused and the invited person got an account with no role.
--
-- This adds 'team_admin' to the roles the check allows. No existing row is
-- changed, and every role allowed before is still allowed.
alter table user_profiles drop constraint if exists user_profiles_role_check;
alter table user_profiles add constraint user_profiles_role_check
  check (role = any (array['club_admin'::text, 'team_admin'::text, 'parent'::text, 'playfund_admin'::text]));
