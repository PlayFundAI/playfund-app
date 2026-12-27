-- Tells our own testing apart from customers in the weekly metrics email.
--
-- clubs.is_test is set by a person, on a club we made to test with. It is off
-- for every club until then. The email counts everything at a marked club as
-- test. The mark is read when the email is counted and not when an event is
-- written, so marking a club also corrects the weeks already recorded.
--
-- weekly_metrics keeps its name, its argument and everything it returned, and
-- adds to it, so it can be applied before or after the Worker that reads the
-- new parts.
alter table public.clubs add column if not exists is_test boolean not null default false;

create or replace function weekly_metrics(p_days int default 7)
returns jsonb
language sql
stable
as $$
with bounds as (
  select now() - make_interval(days => p_days)     as this_start,
         now() - make_interval(days => p_days * 2) as prev_start,
         now()                                     as this_end
),
-- Every event in both windows with the club it belongs to. An athlete's club
-- comes from our own record of the athlete, ahead of the club the page named.
-- A club that is not on record counts as no club.
placed as (
  select e.event_name,
         e.session_id,
         e.properties,
         case when e.created_at >= b.this_start then 'now' else 'prev' end as period,
         c.is_test
  from events e
  cross join bounds b
  left join athletes a on a.id = e.athlete_id
  left join clubs c on c.id = coalesce(a.club_id, e.club_id)
  where e.created_at >= b.prev_start
),
-- What each browser session shows about who it was. "ours" is a staff
-- sign-in, a preview copy of the site, or a visit that said it was a test by
-- opening the site with ?utm_source=playfund-test.
sessions as (
  select session_id,
         bool_or(event_name = 'admin_login_succeeded'
                 or properties->>'preview' = 'true'
                 or properties->>'source' = 'playfund-test') as ours,
         bool_or(is_test)     as at_test_club,
         bool_or(not is_test) as at_customer_club
  from placed
  where session_id is not null
  group by session_id
),
-- who is 'test', 'customer' or 'unknown'. An event with no club of its own,
-- such as a sign-in, takes the club its session went on to. A session that
-- never reached a club stays unknown and is not counted as a customer.
-- An inquiry has no club by nature: it is a customer's unless marked as ours.
scoped as (
  select p.event_name,
         p.session_id,
         p.properties,
         p.period,
         case
           when s.ours
             or p.properties->>'preview' = 'true'
             or p.properties->>'source' = 'playfund-test'
             or p.properties->>'from_us' = 'true' then 'test'
           when p.is_test then 'test'
           when p.is_test = false then 'customer'
           when p.event_name in ('site_contact_submitted', 'parent_request_submitted') then 'customer'
           when s.at_test_club then 'test'
           when s.at_customer_club then 'customer'
           else 'unknown'
         end as who
  from placed p
  left join sessions s on s.session_id = p.session_id
),
site_totals as (
  select period,
         count(distinct session_id) filter (where who <> 'test')                    as visitors,
         count(*) filter (where who <> 'test' and event_name = 'site_page_view')    as page_views,
         count(*) filter (where who <> 'test' and event_name = 'site_click')        as clicks,
         count(distinct session_id) filter (where who = 'test')                     as test_visitors
  from scoped
  where event_name in ('site_page_view', 'site_click')
  group by period
),
site_pages as (
  select properties->>'path' as path,
         count(*)                   as views,
         count(distinct session_id) as visitors
  from scoped
  where period = 'now' and event_name = 'site_page_view' and who <> 'test'
  group by 1 order by views desc limit 15
),
site_clicks as (
  select properties->>'label' as label,
         properties->>'path'  as path,
         count(*)                   as clicks
  from scoped
  where period = 'now' and event_name = 'site_click' and who <> 'test'
  group by 1, 2 order by clicks desc limit 15
),
site_referrers as (
  select coalesce(nullif(properties->>'source', ''), nullif(properties->>'referrer', ''), 'direct or unknown') as source,
         count(distinct session_id) as visitors
  from scoped
  where period = 'now' and event_name = 'site_page_view' and who <> 'test'
  group by 1 order by visitors desc limit 10
),
-- Opens are counted two ways on purpose. A single email opened six times is
-- six email_opened rows, so the raw count says how much attention the mail
-- got and the distinct count says how many pieces of mail were opened at all.
-- Only the second can be read against sends.
email_totals as (
  select period,
         count(*) filter (where event_name = 'email_sent')       as sent,
         count(*) filter (where event_name = 'email_delivered')  as delivered,
         count(*) filter (where event_name = 'email_opened')     as opened,
         count(distinct case when event_name = 'email_opened'
                            then properties->>'resend_email_id' end) as unique_opened,
         count(*) filter (where event_name = 'email_clicked')    as clicked,
         count(*) filter (where event_name = 'email_bounced')    as bounced,
         count(*) filter (where event_name = 'email_complained') as complained
  from scoped
  where event_name like 'email\_%'
  group by period
),
email_kinds as (
  select coalesce(properties->>'kind', 'unlabelled') as kind,
         count(*) filter (where event_name = 'email_sent')    as sent,
         count(distinct case when event_name = 'email_opened'
                            then properties->>'resend_email_id' end) as unique_opened,
         count(*) filter (where event_name = 'email_clicked') as clicked,
         count(*) filter (where event_name = 'email_bounced') as bounced
  from scoped
  where period = 'now' and event_name like 'email\_%'
  group by 1 order by sent desc, unique_opened desc
),
-- Everything that is not site traffic and not mail: the product funnel. Left
-- open rather than enumerated so an event added later shows up on its own
-- instead of being silently dropped. n and prev_n are everyone together.
app_events as (
  select event_name,
         count(*) filter (where period = 'now')                         as n,
         count(*) filter (where period = 'prev')                        as prev_n,
         count(*) filter (where period = 'now'  and who = 'customer')   as customer,
         count(*) filter (where period = 'now'  and who = 'test')       as test,
         count(*) filter (where period = 'now'  and who = 'unknown')    as unknown,
         count(*) filter (where period = 'prev' and who = 'customer')   as prev_customer
  from scoped
  where event_name not like 'site\_%' and event_name not like 'email\_%'
  group by 1 order by n desc, event_name
),
-- Requests that reached us, counted where the Worker accepted them.
inquiry_events as (
  select case event_name
           when 'parent_request_submitted' then 'parent'
           when 'site_contact_submitted'   then 'club'
           else 'club_signup' end as kind,
         coalesce(nullif(properties->>'source', ''), 'direct or unknown') as source,
         nullif(properties->>'campaign', '') as campaign,
         period, who
  from scoped
  where event_name in ('parent_request_submitted', 'site_contact_submitted', 'club_registered')
),
inquiry_totals as (
  select k.kind,
         count(i.kind) filter (where i.period = 'now'  and i.who <> 'test') as customer,
         count(i.kind) filter (where i.period = 'now'  and i.who = 'test')  as test,
         count(i.kind) filter (where i.period = 'prev' and i.who <> 'test') as prev_customer
  from (values ('parent', 1), ('club', 2), ('club_signup', 3)) as k(kind, place)
  left join inquiry_events i on i.kind = k.kind
  group by k.kind, k.place order by k.place
),
inquiry_sources as (
  select kind, source, campaign, count(*) as n
  from inquiry_events
  where period = 'now' and who <> 'test'
  group by 1, 2, 3 order by n desc, kind, source limit 20
),
-- Payments come from the payments table, which only the processor's own
-- reports write to. One payment for several athletes is several rows and
-- counts once. A failed attempt counts only if that payment never went through.
paid as (
  select coalesce(p.stripe_payment_intent, p.id::text) as payment,
         bool_or(p.status = 'succeeded')               as settled,
         max(p.created_at) filter (where p.status = 'succeeded') as settled_at,
         max(p.created_at)                             as last_at,
         bool_or(p.status = 'failed')                  as failed,
         sum(p.refunded_cents) > 0                     as refunded,
         case when bool_or(c.is_test) then 'test'
              when bool_or(not c.is_test) then 'customer'
              else 'unknown' end                       as who
  from payments p
  left join athletes a on a.id = p.athlete_id
  left join clubs c on c.id = a.club_id
  group by 1
),
payment_rows as (
  select case when settled then 'settled' else 'failed' end as state,
         case when coalesce(settled_at, last_at) >= b.this_start then 'now' else 'prev' end as period,
         refunded, who
  from paid cross join bounds b
  where (settled or failed) and coalesce(settled_at, last_at) >= b.prev_start
  union all
  -- On its way from the bank as this is counted, one for each athlete. The
  -- 10 days are BANK_CLEARING_DAYS in worker/timing-config.js.
  select 'clearing', 'now', false,
         case when c.is_test then 'test' when c.is_test = false then 'customer' else 'unknown' end
  from athletes a left join clubs c on c.id = a.club_id
  where a.bank_pending_at > now() - make_interval(days => 10)
    and coalesce(a.payment_status, 'unpaid') = 'unpaid'
),
payment_totals as (
  select k.state,
         count(p.state) filter (where p.period = 'now'  and p.who = 'customer') as customer,
         count(p.state) filter (where p.period = 'now'  and p.who = 'test')     as test,
         count(p.state) filter (where p.period = 'now'  and p.who = 'unknown')  as unknown,
         count(p.state) filter (where p.period = 'prev' and p.who = 'customer') as prev_customer
  from (values ('settled', 1), ('refunded', 2), ('clearing', 3), ('failed', 4)) as k(state, place)
  left join payment_rows p on p.state = k.state or (k.state = 'refunded' and p.refunded and p.state = 'settled')
  group by k.state, k.place order by k.place
)
select jsonb_build_object(
  'period', jsonb_build_object(
    'days', p_days,
    'start', (select this_start from bounds),
    'end',   (select this_end   from bounds)
  ),
  'site', jsonb_build_object(
    'now',       coalesce((select to_jsonb(s) - 'period' from site_totals s where period = 'now'),  '{}'::jsonb),
    'prev',      coalesce((select to_jsonb(s) - 'period' from site_totals s where period = 'prev'), '{}'::jsonb),
    'pages',     coalesce((select jsonb_agg(to_jsonb(p)) from site_pages p),     '[]'::jsonb),
    'clicks',    coalesce((select jsonb_agg(to_jsonb(c)) from site_clicks c),    '[]'::jsonb),
    'referrers', coalesce((select jsonb_agg(to_jsonb(r)) from site_referrers r), '[]'::jsonb)
  ),
  'email', jsonb_build_object(
    'now',     coalesce((select to_jsonb(e) - 'period' from email_totals e where period = 'now'),  '{}'::jsonb),
    'prev',    coalesce((select to_jsonb(e) - 'period' from email_totals e where period = 'prev'), '{}'::jsonb),
    'by_kind', coalesce((select jsonb_agg(to_jsonb(k)) from email_kinds k), '[]'::jsonb)
  ),
  'app', coalesce((select jsonb_agg(to_jsonb(a)) from app_events a), '[]'::jsonb),
  'inquiries', jsonb_build_object(
    'totals',  (select jsonb_agg(to_jsonb(i)) from inquiry_totals i),
    'sources', coalesce((select jsonb_agg(to_jsonb(s)) from inquiry_sources s), '[]'::jsonb)
  ),
  'payments', (select jsonb_agg(to_jsonb(p)) from payment_totals p),
  'test_clubs', (select count(*) from clubs where is_test)
);
$$;

-- As before: only the Worker, which signs in as service_role, may call it.
revoke all on function weekly_metrics(int) from public;
grant execute on function weekly_metrics(int) to service_role;
