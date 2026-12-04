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
import { familyCashbackCents, familyCashbackOffer, clubCashback, familyCashbackList, familyPaidElsewhereCents, foundingSeasonEnd } from "./cashback.js";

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
  assert.deepEqual(result, { percent: 1, installment_cents: 200000, earned_cents: 2000, season_ends: null });
});

test("a payment that did not succeed earns the club nothing", () => {
  const result = clubCashback([
    { status: "failed", payment_method: "klarna", amount_cents: 120000 },
    { status: "processing", payment_method: "klarna", amount_cents: 120000 }
  ]);
  assert.equal(result.earned_cents, 0);
});

test("a club with no payments has earned nothing", () => {
  assert.deepEqual(clubCashback([]), { percent: 1, installment_cents: 0, earned_cents: 0, season_ends: null });
});

test("a club's first season is 12 months from its first payment, and later installments earn nothing", () => {
  const payments = [
    { id: "p1", status: "succeeded", payment_method: "card", amount_cents: 50000, created_at: "2027-01-15T10:00:00Z" },
    { id: "p2", status: "succeeded", payment_method: "klarna", amount_cents: 100000, created_at: "2027-06-01T10:00:00Z" },
    { id: "p3", status: "succeeded", payment_method: "klarna", amount_cents: 100000, created_at: "2028-01-15T09:59:59Z" },
    { id: "p4", status: "succeeded", payment_method: "klarna", amount_cents: 100000, created_at: "2028-01-15T10:00:00Z" },
    { id: "p5", status: "failed", payment_method: "klarna", amount_cents: 100000, created_at: "2026-01-01T10:00:00Z" }
  ];
  assert.equal(foundingSeasonEnd(payments), "2028-01-15T10:00:00.000Z");
  const result = clubCashback(payments);
  assert.equal(result.season_ends, "2028-01-15");
  assert.equal(result.installment_cents, 200000);
  assert.equal(result.earned_cents, 2000);
});

test("refunds and disputes come off what a club earns, and cash back sent to a family does not", () => {
  const payments = [
    { id: "p1", status: "succeeded", payment_method: "klarna", amount_cents: 100000 },
    { id: "p2", status: "succeeded", payment_method: "klarna", amount_cents: 100000 },
    { id: "p3", status: "succeeded", payment_method: "klarna", amount_cents: 100000 },
    { id: "p4", status: "succeeded", payment_method: "klarna", amount_cents: 100000 }
  ];
  const adjustments = {
    p1: { refunded_cents: 100000, disputed: false, cashback_sent_cents: 0 },
    p2: { refunded_cents: 25000, disputed: false, cashback_sent_cents: 0 },
    p3: { refunded_cents: 0, disputed: true, cashback_sent_cents: 0 },
    p4: { refunded_cents: 0, disputed: false, cashback_sent_cents: 1000 }
  };
  const result = clubCashback(payments, { adjustments, sent_cents: 500 });
  assert.equal(result.installment_cents, 175000);
  assert.equal(result.earned_cents, 1750);
  assert.equal(result.sent_cents, 500);
  assert.equal(result.left_cents, 1250);
  assert.equal(clubCashback(payments, { adjustments, sent_cents: 5000 }).left_cents, 0);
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

const CLUB = { id: "club_1", name: "Test Club", code: "TEST123", fee_bps: 1000, fee_agreed_at: "2026-01-01T00:00:00Z", stripe_account_id: "acct_club" };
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
const clubData = [
  [`${DB}/clubs`, () => ({ data: [CLUB] })],
  [`${DB}/teams`, () => ({ data: [TEAM] })],
  [`${DB}/athletes`, () => ({ data: ATHLETES })],
  [`${DB}/payments`, () => ({ data: PAYMENTS })]
];

// What the processor holds, as lists. Each test sets these.
let refunds = [];
let disputes = [];
let transfers = [];
let labelled = [];
const list = (data) => ({ data: { object: "list", data, has_more: false } });
const processor = [
  [`${PROCESSOR}/refunds?`, () => list(refunds)],
  [`${PROCESSOR}/disputes?`, () => list(disputes)],
  [`${PROCESSOR}/transfers?`, ({ url }) => {
    assert.ok(url.includes("destination=acct_club"), "only this club's transfers are read");
    return list(transfers);
  }],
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
  assert.equal("founding_cashback" in body.club, false);
  assert.equal("fee_bps" in body.club, false);
});

test("a club's dashboard is told what the club has earned so far", async () => {
  refunds = []; disputes = [];
  const { status, body } = await get("/club/TEST123", [...signedInAs("club_admin"), ...clubData, ...processor], true);
  assert.equal(status, 200);
  assert.deepEqual(body.club.founding_cashback, { percent: 1, installment_cents: 120000, earned_cents: 1200, season_ends: null, after_refunds: true });
  assert.deepEqual(body.club.family_cashback, { percent: 1, cap_cents: 1000 });
});

test("staff get the list of what to send, with each family's payment to send it against", async () => {
  refunds = []; disputes = []; transfers = [];
  const { status, body } = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData, ...processor], true);
  assert.equal(status, 200);
  assert.equal(body.processor_read, true);
  assert.equal(body.family_left_cents, 2000);
  assert.equal(body.club.left_cents, 1200);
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

test("a club's dashboard takes a refunded installment payment off what the club earned", async () => {
  refunds = [{ id: "re_real", payment_intent: "ref_one", amount: 120000, status: "succeeded", metadata: {} }];
  disputes = [];
  const { body } = await get("/club/TEST123", [...signedInAs("club_admin"), ...clubData, ...processor], true);
  assert.equal(body.club.founding_cashback.earned_cents, 0);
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
    { id: "tr_cashback", amount: 700, amount_reversed: 0, metadata: { playfund_cashback: "club" } }
  ];
  const { body } = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData, ...processor], true);
  assert.equal(body.processor_read, true);
  // Family two's payment is disputed, so it earns nothing and leaves the list.
  assert.equal(body.families.length, 1);
  assert.deepEqual(
    [body.families[0].cashback_cents, body.families[0].sent_cents, body.families[0].left_cents],
    [1000, 400, 600]
  );
  assert.deepEqual([body.club.earned_cents, body.club.sent_cents, body.club.left_cents], [1200, 700, 500]);
});

test("when the processor cannot be read the staff list says so", async () => {
  const broken = [[`${PROCESSOR}/`, () => ({ status: 500, data: { error: { message: "down" } } })]];
  const { status, body } = await get("/admin/clubs/club_1/cashback", [...signedInAs("playfund_admin"), ...clubData, ...broken], true);
  assert.equal(status, 200);
  assert.equal(body.processor_read, false);
  assert.equal("sent_cents" in body.club, false);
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

test("marking a club's cash back sent labels the transfer, and only a real cash back transfer", async () => {
  transfers = [
    { id: "tr_cashback", destination: "acct_club", amount: 1200, metadata: {} },
    { id: "tr_payment", destination: "acct_club", amount: 108000, source_transaction: "ch_1", metadata: {} },
    { id: "tr_elsewhere", destination: "acct_other", amount: 1200, metadata: {} },
    { id: "tr_reversed", destination: "acct_club", amount: 1200, reversed: true, metadata: {} }
  ];
  const good = await markSent({ kind: "club", reference: "tr_cashback" });
  assert.equal(good.status, 200);
  assert.equal(good.body.amount_cents, 1200);
  assert.equal(new URLSearchParams(labelled[0].body).get("metadata[playfund_cashback]"), "club");
  for (const [reference, reason] of [["tr_payment", /family's payment/], ["tr_elsewhere", /different club/], ["tr_reversed", /reversed/]]) {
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
