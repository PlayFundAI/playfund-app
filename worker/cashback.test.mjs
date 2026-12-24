// Checks cash back: what a family earns, what a founding club's bonus is, and the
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
  FOUNDING_CLUB_BONUS_PERCENT,
  FOUNDING_CLUB_BONUS_INSTALLMENT_SHARE,
  FOUNDING_CLUB_BONUS_CAP_CENTS,
  PROJECTED_DUES_MAX_CENTS,
  CASHBACK_OFFER_VERSION
} from "./cashback-config.js";
import { familyCashbackCents, familyCashbackOffer, foundingClubBonus, foundingClubBonusStatus, familyCashbackList, familyPaidElsewhereCents } from "./cashback.js";

// --- the offers as published -------------------------------------------------

test("the published offers are 1% to families up to $10, and a club bonus of 1% of projected installment dues up to $750", () => {
  assert.equal(FAMILY_CASHBACK_PERCENT, 0.01);
  assert.equal(FAMILY_CASHBACK_CAP_CENTS, 1000);
  assert.equal(FOUNDING_CLUB_BONUS_PERCENT, 0.01);
  assert.equal(FOUNDING_CLUB_BONUS_INSTALLMENT_SHARE, 0.20);
  assert.equal(FOUNDING_CLUB_BONUS_CAP_CENTS, 75000);
  assert.equal(CASHBACK_OFFER_VERSION, "2026-12-19");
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

// --- a club's bonus ----------------------------------------------------------

test("a club with no projection set has no bonus worked out", () => {
  const none = { percent: 1, installment_share_percent: 20, cap_cents: 75000, projected_dues_cents: null, projected_installment_cents: 0, bonus_cents: 0 };
  assert.deepEqual(foundingClubBonus(null), none);
  assert.deepEqual(foundingClubBonus(undefined), none);
  for (const bad of [0, -5, 1200.5, "13000000", NaN, PROJECTED_DUES_MAX_CENTS + 1]) {
    assert.deepEqual(foundingClubBonus(bad), none, `${bad} is not a projection`);
  }
});

test("a small club's bonus is 1% of 20% of its projected dues", () => {
  // $18,000 in dues: $3,600 projected in installments, $36 bonus.
  assert.deepEqual(foundingClubBonus(1800000), {
    percent: 1, installment_share_percent: 20, cap_cents: 75000,
    projected_dues_cents: 1800000, projected_installment_cents: 360000, bonus_cents: 3600
  });
});

test("a club expecting $130,000 in dues gets $260", () => {
  const bonus = foundingClubBonus(13000000);
  assert.equal(bonus.projected_installment_cents, 2600000);
  assert.equal(bonus.bonus_cents, 26000);
});

test("the bonus stops at $750", () => {
  // $375,000 in dues is exactly the cap.
  assert.equal(foundingClubBonus(37500000).bonus_cents, 75000);
  assert.equal(foundingClubBonus(37499900).bonus_cents, 75000);
  assert.equal(foundingClubBonus(37499500).bonus_cents, 74999);
  assert.equal(foundingClubBonus(50000000).bonus_cents, 75000);
  assert.equal(foundingClubBonus(PROJECTED_DUES_MAX_CENTS).bonus_cents, 75000);
});

test("the bonus is ready once payouts are connected and a first family payment has succeeded", () => {
  const paid = [{ id: "p1", status: "succeeded", amount_cents: 50000 }];
  const ready = foundingClubBonusStatus(13000000, { payouts_connected: true, payments: paid, sent_cents: 0 });
  assert.equal(ready.ready, true);
  assert.equal(ready.first_payment, true);
  assert.equal(ready.payouts_connected, true);
  assert.equal(ready.bonus_cents, 26000);
  assert.equal(ready.left_cents, 26000);

  const noPayment = foundingClubBonusStatus(13000000, { payouts_connected: true, payments: [] });
  assert.equal(noPayment.ready, false);
  assert.equal(noPayment.first_payment, false);
  assert.equal("sent_cents" in noPayment, false);

  const notSucceeded = foundingClubBonusStatus(13000000, { payouts_connected: true, payments: [
    { id: "p1", status: "failed", amount_cents: 50000 },
    { id: "p2", status: "processing", amount_cents: 50000 }
  ] });
  assert.equal(notSucceeded.ready, false);

  assert.equal(foundingClubBonusStatus(13000000, { payouts_connected: false, payments: paid }).ready, false);
  assert.equal(foundingClubBonusStatus(13000000, { payments: paid }).ready, false);
  assert.equal(foundingClubBonusStatus(null, { payouts_connected: true, payments: paid }).ready, false);
});

test("a first payment that was refunded in full or is disputed does not make the bonus ready", () => {
  const payments = [
    { id: "p1", status: "succeeded", amount_cents: 50000 },
    { id: "p2", status: "succeeded", amount_cents: 50000 }
  ];
  const gone = { p1: { refunded_cents: 50000, disputed: false, cashback_sent_cents: 0 }, p2: { refunded_cents: 0, disputed: true, cashback_sent_cents: 0 } };
  assert.equal(foundingClubBonusStatus(13000000, { payouts_connected: true, payments, adjustments: gone }).ready, false);
  // Cash back sent to the family leaves the payment standing.
  const standing = { p1: { refunded_cents: 50000, disputed: false, cashback_sent_cents: 0 }, p2: { refunded_cents: 0, disputed: false, cashback_sent_cents: 500 } };
  assert.equal(foundingClubBonusStatus(13000000, { payouts_connected: true, payments, adjustments: standing }).ready, true);
});

test("what is left of a club's bonus is the bonus less what was sent, and never below zero", () => {
  const paid = [{ id: "p1", status: "succeeded", amount_cents: 50000 }];
  const part = foundingClubBonusStatus(13000000, { payouts_connected: true, payments: paid, sent_cents: 6000 });
  assert.deepEqual([part.bonus_cents, part.sent_cents, part.left_cents], [26000, 6000, 20000]);
  assert.equal(foundingClubBonusStatus(13000000, { payouts_connected: true, payments: paid, sent_cents: 26000 }).left_cents, 0);
  assert.equal(foundingClubBonusStatus(13000000, { payouts_connected: true, payments: paid, sent_cents: 90000 }).left_cents, 0);
});

test("a family's list shows what was sent and what is left, after refunds and disputes", () => {
  const athletes = [
    { id: "a1", name: "Sent Some", team_id: "team_started", parent_email: "a@example.invalid" },
    { id: "a2", name: "Refunded", team_id: "team_started", parent_email: "b@example.invalid" },
    { id: "a3", name: "Disputed", team_id: "team_started", parent_email: "c@example.invalid" },
    { id: "a4", name: "Part Refund", team_id: "team_started", parent_email: "d@example.invalid" },
    { id: "a5", name: "Sent Then Refunded", team_id: "team_started", parent_email: "e@example.invalid" }
  ];
  const payments = athletes.map((a, i) => (
    { id: `p${i + 1}`, status: "succeeded", payment_method: "card", amount_cents: 80000, athlete_id: a.id }
  ));
  const adjustments = {
    p1: { refunded_cents: 0, disputed: false, cashback_sent_cents: 300 },
    p2: { refunded_cents: 80000, disputed: false, cashback_sent_cents: 0 },
    p3: { refunded_cents: 0, disputed: true, cashback_sent_cents: 0 },
    p4: { refunded_cents: 30000, disputed: false, cashback_sent_cents: 0 },
    p5: { refunded_cents: 80000, disputed: false, cashback_sent_cents: 800 }
  };
  const byEmail = {};
  for (const f of familyCashbackList(payments, athletes, TEAMS, TODAY, adjustments)) byEmail[f.parent_email] = f;
  assert.deepEqual(
    [byEmail["a@example.invalid"].cashback_cents, byEmail["a@example.invalid"].sent_cents, byEmail["a@example.invalid"].left_cents],
    [800, 300, 500]
  );
  // Nothing left standing earns nothing, so the family leaves the list.
  assert.equal(byEmail["b@example.invalid"], undefined);
  assert.equal(byEmail["c@example.invalid"], undefined);
  assert.deepEqual(
    [byEmail["d@example.invalid"].paid_cents, byEmail["d@example.invalid"].cashback_cents, byEmail["d@example.invalid"].refunded_cents],
    [50000, 500, 30000]
  );
  // Sent, then the registration was refunded: it stays on the list so the
  // person sending can see money went out that was not earned.
  assert.deepEqual(
    [byEmail["e@example.invalid"].cashback_cents, byEmail["e@example.invalid"].sent_cents, byEmail["e@example.invalid"].left_cents],
    [0, 800, 0]
  );
});

test("the rest of a family's payments are found by the parent's email and nothing else", () => {
  const self = { id: "a1", parent_email: "Parent@Example.invalid" };
  const others = [
    { id: "a2", parent_email: "parent@example.invalid " },
    { id: "a3", parent_email: "someone.else@example.invalid" },
    { id: "a4", parent_email: null }
  ];
  const payments = [
    { status: "succeeded", athlete_id: "a2", amount_cents: 90000 },
    { status: "failed", athlete_id: "a2", amount_cents: 90000 },
    { status: "succeeded", athlete_id: "a3", amount_cents: 70000 },
    { status: "succeeded", athlete_id: "a4", amount_cents: 60000 },
    { status: "succeeded", athlete_id: "a1", amount_cents: 50000 }
  ];
  assert.equal(familyPaidElsewhereCents(self, [self, ...others], payments), 90000);
  assert.equal(familyPaidElsewhereCents({ id: "a4", parent_email: null }, others, payments), 0);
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

const CLUB = { id: "club_1", name: "Test Club", code: "TEST123", fee_bps: 1000, fee_agreed_at: "2026-01-01T00:00:00Z", stripe_account_id: "acct_club", projected_dues_cents: 13000000, athlete_count: 100, fees_per_athlete: 1200 };
const PROCESSOR = "https://api.stripe.com/v1";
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
// Like the database, the stand-in returns only the columns a query selects.
function selected(rowData, url) {
  const select = new URL(url).searchParams.get("select");
  if (!select || select === "*") return rowData;
  return Object.fromEntries(select.split(",").filter((c) => c in rowData).map((c) => [c, rowData[c]]));
}
const clubData = [
  [`${DB}/clubs`, ({ url }) => ({ data: [selected(CLUB, url)] })],
  [`${DB}/teams`, () => ({ data: [TEAM] })],
  [`${DB}/athletes`, () => ({ data: ATHLETES })],
  [`${DB}/payments`, () => ({ data: PAYMENTS })]
];

// What the processor holds, as lists. Each test sets these.
let refunds = [];
let disputes = [];
let transfers = [];
let labelled = [];
// The club's account at the processor. Each test may change it.
let account = { id: "acct_club", payouts_enabled: true };
const list = (data) => ({ data: { object: "list", data, has_more: false } });
const processor = [
  [`${PROCESSOR}/refunds?`, () => list(refunds)],
  [`${PROCESSOR}/disputes?`, () => list(disputes)],
  [`${PROCESSOR}/transfers?`, ({ url }) => {
    assert.ok(url.includes("destination=acct_club"), "only this club's transfers are read");
    return list(transfers);
  }],
  [`${PROCESSOR}/accounts/acct_club`, () => (account ? { data: account } : { status: 500, data: { error: { message: "down" } } })],
  [`${PROCESSOR}/refunds/`, ({ url, method, body }) => {
    const id = url.slice(`${PROCESSOR}/refunds/`.length);
    const found = refunds.find((r) => r.id === id);
    if (!found) return { status: 404, data: { error: { message: "No such refund" } } };
    if (method === "POST") labelled.push({ id, body: String(body) });
    return { data: found };
  }],
  [`${PROCESSOR}/transfers/`, ({ url, method, body }) => {
    const id = url.slice(`${PROCESSOR}/transfers/`.length);
    const found = transfers.find((t) => t.id === id);
    if (!found) return { status: 404, data: { error: { message: "No such transfer" } } };
    if (method === "POST") labelled.push({ id, body: String(body) });
    return { data: found };
  }]
];

async function markSent(body, role = "playfund_admin") {
  unexpected = [];
  labelled = [];
  routes = [...signedInAs(role), ...clubData, ...processor];
  const res = await worker.fetch(new Request("https://worker.invalid/admin/clubs/club_1/cashback/sent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer placeholder" },
    body: JSON.stringify(body)
  }), ENV);
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
  return { status: res.status, body: await res.json() };
}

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
  assert.equal("founding_bonus" in body.club, false);
  assert.equal("founding_cashback" in body.club, false);
  assert.equal("projected_dues_cents" in body.club, false);
  assert.equal("fee_bps" in body.club, false);
});

test("a club's dashboard is told the club's bonus, without asking the processor anything", async () => {
  const { status, body } = await get("/club/TEST123", [...signedInAs("club_admin"), ...clubData], true);
  assert.equal(status, 200);
  assert.deepEqual(body.club.founding_bonus, {
    percent: 1, installment_share_percent: 20, cap_cents: 75000,
    projected_dues_cents: 13000000, projected_installment_cents: 2600000, bonus_cents: 26000
  });
  assert.deepEqual(body.club.family_cashback, { percent: 1, cap_cents: 1000 });
});

test("staff get the list of what to send, with each family's payment to send it against", async () => {
  refunds = []; disputes = []; transfers = [];
  const { status, body } = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData, ...processor], true);
  assert.equal(status, 200);
  assert.equal(body.processor_read, true);
  assert.equal(body.family_left_cents, 2000);
  assert.deepEqual(body.club, {
    percent: 1, installment_share_percent: 20, cap_cents: 75000,
    projected_dues_cents: 13000000, projected_installment_cents: 2600000, bonus_cents: 26000,
    payouts_connected: true, first_payment: true, ready: true,
    sent_cents: 0, left_cents: 26000,
    signup_estimate_cents: 12000000
  });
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

test("a club with no projection, or whose projection cannot be read, still loads, with no bonus amount", async () => {
  const without = (answer) => [
    [`${DB}/clubs?select=projected_dues_cents`, () => answer],
    ...clubData
  ];
  for (const answer of [{ data: [{ projected_dues_cents: null }] }, { status: 400, data: { message: "column clubs.projected_dues_cents does not exist" } }]) {
    const dashboard = await get("/club/TEST123", [...signedInAs("club_admin"), ...without(answer)], true);
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.body.club.founding_bonus.projected_dues_cents, null);
    assert.equal(dashboard.body.club.founding_bonus.bonus_cents, 0);
    refunds = []; disputes = []; transfers = [];
    const staff = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...without(answer), ...processor], true);
    assert.equal(staff.status, 200);
    assert.equal(staff.body.club.bonus_cents, 0);
    assert.equal(staff.body.club.ready, false);
    assert.equal(staff.body.club.signup_estimate_cents, 12000000);
    assert.equal(staff.body.families.length, 2);
  }
});

test("the staff list says the bonus is not ready until payouts are connected and a family has paid", async () => {
  refunds = []; disputes = []; transfers = [];
  account = { id: "acct_club", payouts_enabled: false };
  const notConnected = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData, ...processor], true);
  account = { id: "acct_club", payouts_enabled: true };
  assert.deepEqual([notConnected.body.club.payouts_connected, notConnected.body.club.first_payment, notConnected.body.club.ready], [false, true, false]);

  const noPayments = [...clubData.slice(0, 3), [`${DB}/payments`, () => ({ data: [] })]];
  const unpaid = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...noPayments, ...processor], true);
  assert.deepEqual([unpaid.body.club.payouts_connected, unpaid.body.club.first_payment, unpaid.body.club.ready], [true, false, false]);
  assert.equal(unpaid.body.club.bonus_cents, 26000);

  // A club with no account at the processor has nothing connected.
  const noAccount = [[`${DB}/clubs`, ({ url }) => ({ data: [selected({ ...CLUB, stripe_account_id: null }, url)] })], ...clubData.slice(1)];
  const unconnected = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...noAccount, ...processor], true);
  assert.equal(unconnected.body.processor_read, true);
  assert.deepEqual([unconnected.body.club.payouts_connected, unconnected.body.club.ready], [false, false]);
  assert.equal("sent_cents" in unconnected.body.club, false);
});

async function setProjection(body, role = "playfund_admin") {
  unexpected = [];
  const saved = [];
  routes = [
    ...signedInAs(role),
    [`${DB}/clubs`, ({ method, body: sent }) => {
      if (method === "PATCH") saved.push(JSON.parse(sent));
      return { data: [CLUB] };
    }]
  ];
  const res = await worker.fetch(new Request("https://worker.invalid/admin/clubs/club_1", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer placeholder" },
    body: JSON.stringify(body)
  }), ENV);
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
  return { status: res.status, body: await res.json(), saved };
}

test("staff set a club's projected dues as a positive whole number of cents", async () => {
  const good = await setProjection({ projected_dues_cents: 13000000 });
  assert.equal(good.status, 200);
  assert.deepEqual(good.saved, [{ projected_dues_cents: 13000000 }]);
  assert.equal(good.body.projected_dues_cents, 13000000);

  const cleared = await setProjection({ projected_dues_cents: null });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.saved, [{ projected_dues_cents: null }]);

  for (const bad of [0, -1, 1300.5, "13000000", true, PROJECTED_DUES_MAX_CENTS + 1]) {
    const refused = await setProjection({ projected_dues_cents: bad });
    assert.equal(refused.status, 400, `${JSON.stringify(bad)} is refused`);
    assert.deepEqual(refused.saved, []);
  }
});

test("only staff can set a club's projected dues", async () => {
  const refused = await setProjection({ projected_dues_cents: 13000000 }, "club_admin");
  assert.equal(refused.status, 403);
  assert.deepEqual(refused.saved, []);
});

test("the staff list reads refunds, disputes and what was sent from the processor", async () => {
  refunds = [
    { id: "re_sent", payment_intent: "ref_one", amount: 400, status: "succeeded", metadata: { playfund_cashback: "family" } },
    { id: "re_failed", payment_intent: "ref_one", amount: 400, status: "failed", metadata: { playfund_cashback: "family" } },
    { id: "re_other_club", payment_intent: "ref_elsewhere", amount: 99999, status: "succeeded", metadata: {} }
  ];
  disputes = [
    { id: "dp_open", payment_intent: "ref_two", status: "needs_response" },
    { id: "dp_won", payment_intent: "ref_one", status: "won" }
  ];
  transfers = [
    { id: "tr_payment", amount: 108000, source_transaction: "ch_1", metadata: {} },
    { id: "tr_bonus", amount: 6000, amount_reversed: 0, metadata: { playfund_cashback: "club" } }
  ];
  const { body } = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData, ...processor], true);
  assert.equal(body.processor_read, true);
  // Family two's payment is disputed, so it earns nothing and leaves the list.
  assert.equal(body.families.length, 1);
  assert.deepEqual(
    [body.families[0].cashback_cents, body.families[0].sent_cents, body.families[0].left_cents],
    [1000, 400, 600]
  );
  assert.deepEqual([body.club.bonus_cents, body.club.sent_cents, body.club.left_cents], [26000, 6000, 20000]);
  // Family one's payment still stands, so the club has had its first payment.
  assert.equal(body.club.ready, true);
});

test("a combined payment is one payment at the processor and one row per child: refunds, disputes and what was sent are read once", async () => {
  // Two children of one parent, paid for together: $400 and $300.
  const together = [
    [`${DB}/clubs`, ({ url }) => ({ data: [selected(CLUB, url)] })],
    [`${DB}/teams`, () => ({ data: [TEAM] })],
    [`${DB}/athletes`, () => ({ data: [
      { id: "a1", name: "Child One", team_id: "team_1", parent_email: "one@example.invalid" },
      { id: "a2", name: "Child Two", team_id: "team_1", parent_email: "one@example.invalid" }
    ] })],
    [`${DB}/payments`, () => ({ data: [
      { id: "p1", status: "succeeded", payment_method: "card", amount_cents: 40000, athlete_id: "a1", stripe_payment_intent: "ref_both" },
      { id: "p2", status: "succeeded", payment_method: "card", amount_cents: 30000, athlete_id: "a2", stripe_payment_intent: "ref_both" }
    ] })]
  ];
  const read = async () => (await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...together, ...processor], true)).body;
  disputes = []; transfers = [];

  // Nothing refunded: 1% of the $700 the family paid.
  refunds = [];
  let family = (await read()).families[0];
  assert.deepEqual([family.paid_cents, family.cashback_cents, family.sent_cents], [70000, 700, 0]);
  assert.deepEqual(family.athlete_names, ["Child One", "Child Two"]);
  assert.equal(family.send_against.processor_payment, "ref_both");

  // Child Two's $300 refunded, and $200 of cash back already sent.
  refunds = [
    { id: "re_child", payment_intent: "ref_both", amount: 30000, status: "succeeded", metadata: { athlete_id: "a2" } },
    { id: "re_sent", payment_intent: "ref_both", amount: 200, status: "succeeded", metadata: { playfund_cashback: "family" } }
  ];
  family = (await read()).families[0];
  assert.deepEqual([family.paid_cents, family.refunded_cents, family.cashback_cents, family.sent_cents, family.left_cents], [40000, 30000, 400, 200, 200]);
  // What is left is sent against the row that still stands.
  assert.equal(family.send_against.payment_id, "p1");

  // The same refund with no label still comes off the family once.
  refunds = [{ id: "re_child", payment_intent: "ref_both", amount: 30000, status: "succeeded", metadata: {} }];
  family = (await read()).families[0];
  assert.deepEqual([family.paid_cents, family.refunded_cents], [40000, 30000]);

  // Two refunds that together are more than one child's amount.
  refunds = [
    { id: "re_a", payment_intent: "ref_both", amount: 35000, status: "succeeded", metadata: {} },
    { id: "re_b", payment_intent: "ref_both", amount: 15000, status: "succeeded", metadata: {} }
  ];
  family = (await read()).families[0];
  assert.deepEqual([family.paid_cents, family.refunded_cents], [20000, 50000]);

  // A dispute is on the whole payment, so on both children.
  refunds = [];
  disputes = [{ id: "dp_open", payment_intent: "ref_both", status: "needs_response" }];
  assert.equal((await read()).families.length, 0);
  disputes = [];
});

test("when the processor cannot be read the staff list says so", async () => {
  const broken = [[`${PROCESSOR}/`, () => ({ status: 500, data: { error: { message: "down" } } })]];
  const { status, body } = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData, ...broken], true);
  assert.equal(status, 200);
  assert.equal(body.processor_read, false);
  assert.equal("sent_cents" in body.club, false);
  assert.equal(body.club.ready, false);
});

test("when only the club's account cannot be read the staff list says so", async () => {
  refunds = []; disputes = []; transfers = [];
  account = null;
  const { body } = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData, ...processor], true);
  account = { id: "acct_club", payouts_enabled: true };
  assert.equal(body.processor_read, false);
  assert.equal(body.club.ready, false);
});

test("marking a family's cash back sent labels the refund at the processor and moves no money", async () => {
  refunds = [{ id: "re_cashback", payment_intent: "ref_one", amount: 1000, status: "succeeded", metadata: {}, transfer_reversal: null }];
  const { status, body } = await markSent({ kind: "family", payment_id: "p1", reference: "re_cashback" });
  assert.equal(status, 200);
  assert.deepEqual(body, { marked: true, amount_cents: 1000, warning: null });
  assert.equal(labelled.length, 1);
  assert.equal(labelled[0].id, "re_cashback");
  const sent = new URLSearchParams(labelled[0].body);
  assert.equal(sent.get("metadata[playfund_cashback]"), "family");
  assert.deepEqual([...sent.keys()].filter((k) => !k.startsWith("metadata[")), [], "only labels are written");
});

test("a refund that took money back from the club is marked, with a warning", async () => {
  refunds = [{ id: "re_cashback", payment_intent: "ref_one", amount: 1000, status: "succeeded", metadata: {}, transfer_reversal: "trr_1" }];
  const { status, body } = await markSent({ kind: "family", payment_id: "p1", reference: "re_cashback" });
  assert.equal(status, 200);
  assert.match(body.warning, /took money back from the club/);
});

test("a refund is not marked when it is the wrong one", async () => {
  const cases = [
    [{ id: "re_cashback", payment_intent: "ref_two", amount: 1000, status: "succeeded", metadata: {} }, /different payment/],
    [{ id: "re_cashback", payment_intent: "ref_one", amount: 120000, status: "succeeded", metadata: {} }, /larger than a family can earn/],
    [{ id: "re_cashback", payment_intent: "ref_one", amount: 1000, status: "failed", metadata: {} }, /did not go through/],
    [{ id: "re_cashback", payment_intent: "ref_one", amount: 1000, status: "succeeded", metadata: { playfund_cashback: "family" } }, /already marked/]
  ];
  for (const [refund, reason] of cases) {
    refunds = [refund];
    const { status, body } = await markSent({ kind: "family", payment_id: "p1", reference: "re_cashback" });
    assert.ok(status >= 400);
    assert.match(body.error, reason);
    assert.equal(labelled.length, 0);
  }
  refunds = [];
  assert.equal((await markSent({ kind: "family", payment_id: "p1", reference: "re_missing" })).status, 404);
  assert.equal((await markSent({ kind: "family", payment_id: "not_this_clubs", reference: "re_cashback" })).status, 404);
  assert.equal((await markSent({ kind: "family", payment_id: "p1", reference: "tr_wrong_kind" })).status, 400);
  assert.equal((await markSent({ kind: "family", payment_id: "p1", reference: "re_x/../../y" })).status, 400);
  assert.equal(labelled.length, 0);
});

test("marking a club's bonus sent labels the transfer, and only a real bonus transfer", async () => {
  transfers = [
    { id: "tr_bonus", destination: "acct_club", amount: 26000, metadata: {} },
    { id: "tr_too_large", destination: "acct_club", amount: 75001, metadata: {} },
    { id: "tr_payment", destination: "acct_club", amount: 108000, source_transaction: "ch_1", metadata: {} },
    { id: "tr_elsewhere", destination: "acct_other", amount: 1200, metadata: {} },
    { id: "tr_reversed", destination: "acct_club", amount: 1200, reversed: true, metadata: {} }
  ];
  const good = await markSent({ kind: "club", reference: "tr_bonus" });
  assert.equal(good.status, 200);
  assert.equal(good.body.amount_cents, 26000);
  assert.equal(new URLSearchParams(labelled[0].body).get("metadata[playfund_cashback_offer]"), "2026-12-19");
  assert.equal(new URLSearchParams(labelled[0].body).get("metadata[playfund_cashback]"), "club");
  for (const [reference, reason] of [["tr_payment", /family's payment/], ["tr_elsewhere", /different club/], ["tr_reversed", /reversed/], ["tr_too_large", /larger than/], ["re_wrong_kind", /starts with tr_/]]) {
    const { status, body } = await markSent({ kind: "club", reference });
    assert.ok(status >= 400);
    assert.match(body.error, reason);
    assert.equal(labelled.length, 0);
  }
});

test("only staff can mark cash back sent", async () => {
  refunds = [{ id: "re_cashback", payment_intent: "ref_one", amount: 1000, status: "succeeded", metadata: {} }];
  const { status } = await markSent({ kind: "family", payment_id: "p1", reference: "re_cashback" }, "club_admin");
  assert.equal(status, 403);
  assert.equal(labelled.length, 0);
});

test("a second child's page is told what the family already paid, and no one's email", async () => {
  const athleteRoutes = [
    [`${DB}/athletes?id=eq.a2`, () => ({ data: [{ id: "a2", name: "Child Two", team_id: "team_1", club_id: "club_1", payment_status: "unpaid" }] })],
    [`${DB}/athletes?select=id,parent_email`, () => ({ data: [
      { id: "a1", parent_email: "Same@example.invalid" },
      { id: "a2", parent_email: "same@example.invalid" },
      { id: "a3", parent_email: "other@example.invalid" }
    ] })],
    [`${DB}/payments?athlete_id=eq.a2`, () => ({ data: [] })],
    [`${DB}/payments?select=amount_cents,status,athlete_id`, ({ url }) => {
      assert.ok(url.includes("in.(a1,a3)"));
      return { data: [
        { amount_cents: 120000, status: "succeeded", athlete_id: "a1" },
        { amount_cents: 70000, status: "succeeded", athlete_id: "a3" }
      ] };
    }],
    [`${DB}/teams`, () => ({ data: [TEAM] })]
  ];
  const { status, body } = await get("/athlete/a2", athleteRoutes, false);
  assert.equal(status, 200);
  assert.equal(body.athlete.family_paid_elsewhere_cents, 120000);
  assert.ok(!JSON.stringify(body).includes("example.invalid"));
});

test("each family carries a send-by date 150 days after the payment it is sent against", () => {
  const athletes = [
    { id: "a1", name: "Early", team_id: "team_later", parent_email: "early@example.invalid" },
    { id: "a2", name: "Recent", team_id: "team_started", parent_email: "recent@example.invalid" },
    { id: "a3", name: "Old", team_id: "team_started", parent_email: "old@example.invalid" },
    { id: "a4", name: "Undated", team_id: "team_started", parent_email: "undated@example.invalid" }
  ];
  const payments = [
    // Paid in September for a season that starts in March: the window closes first.
    { id: "p1", status: "succeeded", payment_method: "klarna", amount_cents: 50000, athlete_id: "a1", created_at: "2026-09-10T15:00:00Z" },
    { id: "p2", status: "succeeded", payment_method: "card", amount_cents: 50000, athlete_id: "a2", created_at: "2027-01-05T15:00:00Z" },
    { id: "p3", status: "succeeded", payment_method: "us_bank_account", amount_cents: 50000, athlete_id: "a3", created_at: "2026-08-01T15:00:00Z" },
    { id: "p4", status: "succeeded", payment_method: "card", amount_cents: 50000, athlete_id: "a4" }
  ];
  const by = {};
  for (const f of familyCashbackList(payments, athletes, TEAMS, TODAY)) by[f.parent_email] = f;

  assert.equal(by["early@example.invalid"].send_by, "2027-02-07");
  assert.equal(by["early@example.invalid"].send_by_passed, false);
  assert.equal(by["early@example.invalid"].season_after_send_by, true);

  assert.equal(by["recent@example.invalid"].send_by, "2027-06-04");
  assert.equal(by["recent@example.invalid"].send_by_passed, false);
  assert.equal(by["recent@example.invalid"].season_after_send_by, false);

  assert.equal(by["old@example.invalid"].send_by, "2026-12-29");
  assert.equal(by["old@example.invalid"].send_by_passed, true);

  // No date on record: no send-by date is made up.
  assert.equal(by["undated@example.invalid"].send_by, null);
  assert.equal(by["undated@example.invalid"].send_by_passed, false);
  assert.equal(by["undated@example.invalid"].season_after_send_by, false);
});

test("an amount PlayFund sets for one club replaces the worked-out bonus, up to the cap", () => {
  const set = foundingClubBonus(2550000, 25500);
  assert.equal(set.bonus_cents, 25500);
  assert.equal(set.set_by_staff, true);
  // With no projection at all, the set amount still stands.
  assert.equal(foundingClubBonus(null, 25500).bonus_cents, 25500);
  // Above the cap, zero, a fraction or nothing: the worked-out amount.
  for (const bad of [75001, 0, -5, 10.5, null, undefined, "255"]) {
    const worked = foundingClubBonus(2550000, bad);
    assert.equal(worked.bonus_cents, 5100);
    assert.equal(worked.set_by_staff, undefined);
  }
  assert.equal(foundingClubBonus(2550000, 75000).bonus_cents, 75000);
  // The status carries it through, and it is ready under the same conditions.
  const status = foundingClubBonusStatus(null, { set_cents: 25500, payouts_connected: true, payments: [{ status: "succeeded", amount_cents: 5000 }] });
  assert.equal(status.bonus_cents, 25500);
  assert.equal(status.ready, true);
});
