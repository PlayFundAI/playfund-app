// Checks cash back: what a family earns, what a founding club earns, and the
// routes that report both.
//
// Nothing here touches a real service. Every outgoing request the Worker makes
// is answered by the stand-in below. A request the stand-in does not expect is
// refused and recorded, and each test fails if any were recorded.
// All keys, ids and addresses are made-up placeholders.
//
//   node --test            from the repo root, runs every *.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FAMILY_CASHBACK_PERCENT,
  FAMILY_CASHBACK_CAP_CENTS,
  FOUNDING_CLUB_CASHBACK_PERCENT
} from "./cashback-config.js";
import { familyCashbackCents, familyCashbackOffer, clubCashback, familyCashbackList } from "./cashback.js";

// --- the offers as published -------------------------------------------------

test("the published offers are 1% to families up to $10, and 1% to clubs", () => {
  assert.equal(FAMILY_CASHBACK_PERCENT, 0.01);
  assert.equal(FAMILY_CASHBACK_CAP_CENTS, 1000);
  assert.equal(FOUNDING_CLUB_CASHBACK_PERCENT, 0.01);
  assert.deepEqual(familyCashbackOffer(), { percent: 1, cap_cents: 1000 });
});

// --- a family's cash back ----------------------------------------------------

test("a family earns 1% of what it paid", () => {
  assert.equal(familyCashbackCents(30000), 300);
  assert.equal(familyCashbackCents(65000), 650);
  assert.equal(familyCashbackCents(100000), 1000);
});

test("a family never earns more than the cap", () => {
  assert.equal(familyCashbackCents(100001), 1000);
  assert.equal(familyCashbackCents(250000), 1000);
});

test("an amount that is not a positive whole number of cents earns nothing", () => {
  for (const bad of [0, -500, 10.5, null, undefined, "65000", NaN]) {
    assert.equal(familyCashbackCents(bad), 0);
  }
});

// --- a club's cash back ------------------------------------------------------

test("a club earns 1% of installment payments and nothing on pay in full", () => {
  const result = clubCashback([
    { status: "succeeded", payment_method: "klarna", amount_cents: 120000 },
    { status: "succeeded", payment_method: "klarna", amount_cents: 80000 },
    { status: "succeeded", payment_method: "card", amount_cents: 120000 },
    { status: "succeeded", payment_method: "us_bank_account", amount_cents: 120000 }
  ]);
  assert.deepEqual(result, { percent: 1, installment_cents: 200000, earned_cents: 2000 });
});

test("a payment that did not succeed earns the club nothing", () => {
  const result = clubCashback([
    { status: "failed", payment_method: "klarna", amount_cents: 120000 },
    { status: "processing", payment_method: "klarna", amount_cents: 120000 }
  ]);
  assert.equal(result.earned_cents, 0);
});

test("a club with no payments has earned nothing", () => {
  assert.deepEqual(clubCashback([]), { percent: 1, installment_cents: 0, earned_cents: 0 });
});

// --- the list of families ----------------------------------------------------

const TEAMS = [
  { id: "team_started", season_start: "2027-01-10" },
  { id: "team_later", season_start: "2027-03-01" },
  { id: "team_undated", season_start: null }
];
const TODAY = "2027-02-01";

test("two children of one parent share one cap, whatever case the email is in", () => {
  const athletes = [
    { id: "a1", name: "Child One", team_id: "team_started", parent_email: "Parent@Example.invalid" },
    { id: "a2", name: "Child Two", team_id: "team_started", parent_email: " parent@example.invalid" }
  ];
  const payments = [
    { id: "p1", status: "succeeded", payment_method: "card", amount_cents: 90000, athlete_id: "a1", stripe_payment_intent: "ref_small" },
    { id: "p2", status: "succeeded", payment_method: "klarna", amount_cents: 120000, athlete_id: "a2", stripe_payment_intent: "ref_large" }
  ];
  const list = familyCashbackList(payments, athletes, TEAMS, TODAY);
  assert.equal(list.length, 1);
  assert.equal(list[0].paid_cents, 210000);
  assert.equal(list[0].cashback_cents, 1000);
  assert.deepEqual(list[0].athlete_names, ["Child One", "Child Two"]);
});

test("the cash back is sent against the family's largest payment", () => {
  const athletes = [
    { id: "a1", name: "Child One", team_id: "team_started", parent_email: "parent@example.invalid" },
    { id: "a2", name: "Child Two", team_id: "team_started", parent_email: "parent@example.invalid" }
  ];
  const payments = [
    { id: "p1", status: "succeeded", payment_method: "card", amount_cents: 30000, athlete_id: "a1", stripe_payment_intent: "ref_small" },
    { id: "p2", status: "succeeded", payment_method: "klarna", amount_cents: 50000, athlete_id: "a2", stripe_payment_intent: "ref_large" }
  ];
  const [family] = familyCashbackList(payments, athletes, TEAMS, TODAY);
  assert.equal(family.cashback_cents, 800);
  assert.deepEqual(family.send_against, {
    payment_id: "p2", processor_payment: "ref_large", payment_method: "klarna", amount_cents: 50000
  });
});

test("athletes with no parent email are never merged into one family", () => {
  const athletes = [
    { id: "a1", name: "Child One", team_id: "team_started", parent_email: null },
    { id: "a2", name: "Child Two", team_id: "team_started", parent_email: "" }
  ];
  const payments = [
    { id: "p1", status: "succeeded", payment_method: "card", amount_cents: 120000, athlete_id: "a1" },
    { id: "p2", status: "succeeded", payment_method: "card", amount_cents: 120000, athlete_id: "a2" }
  ];
  const list = familyCashbackList(payments, athletes, TEAMS, TODAY);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((f) => f.cashback_cents), [1000, 1000]);
});

test("a family is ready only once every season it paid for has started", () => {
  const athletes = [
    { id: "a1", name: "Started", team_id: "team_started", parent_email: "one@example.invalid" },
    { id: "a2", name: "Later", team_id: "team_later", parent_email: "two@example.invalid" },
    { id: "a3", name: "Undated", team_id: "team_undated", parent_email: "three@example.invalid" },
    { id: "a4", name: "Mixed A", team_id: "team_started", parent_email: "four@example.invalid" },
    { id: "a5", name: "Mixed B", team_id: "team_later", parent_email: "four@example.invalid" }
  ];
  const payments = athletes.map((a, i) => (
    { id: `p${i}`, status: "succeeded", payment_method: "card", amount_cents: 50000, athlete_id: a.id }
  ));
  const ready = {};
  for (const f of familyCashbackList(payments, athletes, TEAMS, TODAY)) ready[f.parent_email] = f.ready;
  assert.deepEqual(ready, {
    "one@example.invalid": true,
    "two@example.invalid": false,
    "three@example.invalid": false,
    "four@example.invalid": false
  });
});

test("a payment that did not succeed, or belongs to no known athlete, earns nothing", () => {
  const athletes = [{ id: "a1", name: "Child", team_id: "team_started", parent_email: "parent@example.invalid" }];
  const payments = [
    { id: "p1", status: "failed", payment_method: "card", amount_cents: 50000, athlete_id: "a1" },
    { id: "p2", status: "succeeded", payment_method: "card", amount_cents: 50000, athlete_id: "someone_else" }
  ];
  assert.deepEqual(familyCashbackList(payments, athletes, TEAMS, TODAY), []);
});

// --- the routes --------------------------------------------------------------

const ENV = {
  SUPABASE_URL: "https://database.invalid",
  SUPABASE_SERVICE_KEY: "placeholder-not-a-key",
  SUPABASE_ANON_KEY: "placeholder-not-a-key",
  STRIPE_SECRET_KEY: "placeholder-not-a-key"
};
const DB = `${ENV.SUPABASE_URL}/rest/v1`;
const AUTH_USER = `${ENV.SUPABASE_URL}/auth/v1/user`;

let routes = [];
let unexpected = [];
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  for (const [prefix, respond] of routes) {
    if (url.startsWith(prefix)) {
      const { status = 200, data } = respond({ url, method: init.method || "GET", body: init.body });
      return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    }
  }
  unexpected.push(url);
  throw new Error(`The Worker tried to reach ${url}, which this test does not expect`);
};

const { default: worker } = await import("./index.js");

const CLUB = { id: "club_1", name: "Test Club", code: "TEST123", fee_bps: 1000, fee_agreed_at: "2026-01-01T00:00:00Z" };
const TEAM = { id: "team_1", name: "12U", dues_cents: 120000, season_start: "2020-01-01" };
const ATHLETES = [
  { id: "a1", name: "Child One", team_id: "team_1", parent_email: "one@example.invalid", payment_status: "bnpl_active" },
  { id: "a2", name: "Child Two", team_id: "team_1", parent_email: "two@example.invalid", payment_status: "paid_full" }
];
const PAYMENTS = [
  { id: "p1", status: "succeeded", payment_method: "klarna", amount_cents: 120000, athlete_id: "a1", stripe_payment_intent: "ref_one" },
  { id: "p2", status: "succeeded", payment_method: "card", amount_cents: 120000, athlete_id: "a2", stripe_payment_intent: "ref_two" }
];

function signedInAs(role) {
  return [
    [AUTH_USER, () => ({ data: { id: "user_1" } })],
    [`${DB}/user_profiles`, () => ({ data: [{ role, club_id: "club_1" }] })]
  ];
}
const clubData = [
  [`${DB}/clubs`, () => ({ data: [CLUB] })],
  [`${DB}/teams`, () => ({ data: [TEAM] })],
  [`${DB}/athletes`, () => ({ data: ATHLETES })],
  [`${DB}/payments`, () => ({ data: PAYMENTS })]
];

async function get(path, extraRoutes, signedIn) {
  unexpected = [];
  routes = extraRoutes;
  const headers = signedIn ? { "Authorization": "Bearer placeholder" } : {};
  const res = await worker.fetch(new Request(`https://worker.invalid${path}`, { headers }), ENV);
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
  return { status: res.status, body: await res.json() };
}

test("a parent's page is told the family offer and nothing about the club's", async () => {
  const { status, body } = await get("/club/TEST123", clubData.slice(0, 2), false);
  assert.equal(status, 200);
  assert.deepEqual(body.club.family_cashback, { percent: 1, cap_cents: 1000 });
  assert.equal("founding_cashback" in body.club, false);
  assert.equal("fee_bps" in body.club, false);
});

test("a club's dashboard is told what the club has earned so far", async () => {
  const { status, body } = await get("/club/TEST123", [...signedInAs("club_admin"), ...clubData], true);
  assert.equal(status, 200);
  assert.deepEqual(body.club.founding_cashback, { percent: 1, installment_cents: 120000, earned_cents: 1200 });
  assert.deepEqual(body.club.family_cashback, { percent: 1, cap_cents: 1000 });
});

test("staff get the list of what to send, with each family's payment to send it against", async () => {
  const { status, body } = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData], true);
  assert.equal(status, 200);
  assert.equal(body.club.earned_cents, 1200);
  assert.equal(body.family_total_cents, 2000);
  assert.equal(body.families.length, 2);
  assert.equal(body.families[0].parent_email, "one@example.invalid");
  assert.equal(body.families[0].ready, true);
  assert.equal(body.families[0].send_against.processor_payment, "ref_one");
  assert.equal(typeof body.offer_version, "string");
});

test("a club admin cannot read the list of what to send", async () => {
  const { status } = await get("/admin/clubs/club_1/cashback", signedInAs("club_admin"), true);
  assert.equal(status, 403);
});

test("the list of what to send is refused without a sign-in", async () => {
  const { status } = await get("/admin/clubs/club_1/cashback", [], false);
  assert.equal(status, 401);
});
