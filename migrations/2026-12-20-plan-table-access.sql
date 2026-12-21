-- The Worker reads and writes the two plan tables with the service key.
-- They were created without that access, so every attempt to start a plan
-- was answered "not available". Row level security stays on with no
-- policies, so nothing but the service key can reach them.
grant select, insert, update, delete on payment_plans to service_role;
grant select, insert, update, delete on plan_installments to service_role;
