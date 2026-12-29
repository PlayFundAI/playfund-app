// One payment for several athletes: what the Worker asks the processor for,
// and what it records when the payment is reported.
//
// Nothing here touches a real service. The database and the processor are
// stand-ins held in memory, and a request to anywhere else fails the test.
// All keys, ids and addresses are made-up placeholders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  COMBINED_MAX_ATHLETES, combinedAthleteIds, combinedMetadata, combinedEntries,
  sessionCoversAthlete, spreadAcrossRows, nameList, isUnpaidStatus
} from "./combined.js";
import { applicationFeeCents } from "./fees.js";
import { familyCashbackList } from "./cashback.js";

const ENV = {
  SUPABASE_URL: "https://database.invalid",
  SUPABASE_SERVICE_KEY: "placeholder-not-a-key",
  STRIPE_SECRET_KEY: "placeholder-not-a-key",
  STRIPE_WEBHOOK_SECRET: "placeholder-not-a-secret",
  RESEND_API_KEY: "placeholder-not-a-key",
  PAY_IN_FULL_PMC_ID: "pmc_placeholder",
  MIN_FEE_BPS: "605",
  APP_URL: "https://app.invalid/app/",
  COMBINED_CHECKOUT: "on"
};
const DB = `${ENV.SUPABASE_URL}/rest/v1`;
const A1 = "11111111-1111-4111-8111-111111111111";
const A2 = "22222222-2222-4222-8222-222222222222";
const A3 = "33333333-3333-4333-8333-333333333333";

let db;
let sessions;
let emails;
let unexpected;
let stripeReply;
// Which index the payments table has: "athlete" is the one this change's
// migration makes, "intent" is the one before it.
let paymentsIndex;

function reset() {
  db = {
    athletes: [
      { id: A1, name: "Ana Bell", team_id: "team_1", club_id: "club_1", approval_status: "approved", payment_status: null, parent_email: "parent@family.invalid" },
      { id: A2, name: "Ben Bell", team_id: "team_2", club_id: "club_1", approval_status: "approved", payment_status: null, parent_email: "parent@family.invalid" },
      { id: A3, name: "Cy Bell", team_id: "team_1", club_id: "club_1", approval_status: "approved", payment_status: null, parent_email: null }
    ],
    teams: [
      { id: "team_1", name: "12U", dues_cents: 65000, season_start: "2027-03-01" },
      { id: "team_2", name: "14U", dues_cents: 45000, season_start: "2027-04-01" }
    ],
    clubs: [{ id: "club_1", name: "Test Club", code: "TEST123", stripe_account_id: "acct_placeholder", fee_bps: 800, fee_agreed_at: "2026-01-01T00:00:00Z" }],
    payments: [],
    payment_plans: []
  };
  sessions = [];
  emails = [];
  unexpected = [];
  stripeReply = null;
  paymentsIndex = "athlete";
}

// Enough of the database's query language for the routes under test.
function matches(row, params) {
  for (const [key, value] of params) {
    if (["select", "order", "limit"].includes(key)) continue;
    // or=(a.eq.x,b.is.null): any one of them.
    if (key === "or") {
      const any = value.slice(1, -1).split(",").some((part) => {
        const [name, ...rest] = part.split(".");
        return matches(row, [[name, rest.join(".")]]);
      });
      if (!any) return false;
      continue;
    }
    const field = row[key] === undefined ? null : row[key];
    if (value.startsWith("eq.")) { if (String(field) !== value.slice(3)) return false; }
    else if (value.startsWith("in.(")) { if (!value.slice(4, -1).split(",").includes(String(field))) return false; }
    else if (value === "is.null") { if (field !== null) return false; }
    else if (value === "not.is.null") { if (field === null) return false; }
    else throw new Error(`the stand-in database does not know the filter ${key}=${value}`);
  }
  return true;
}
function database(url, method, body) {
  const u = new URL(url);
  const table = u.pathname.replace("/rest/v1/", "");
  if (!db[table]) db[table] = [];
  const params = [...u.searchParams];
  if (method === "GET") return { data: db[table].filter((r) => matches(r, params)) };
  if (method === "PATCH") {
    const rows = db[table].filter((r) => matches(r, params));
    for (const r of rows) Object.assign(r, body);
    return { data: rows };
  }
  if (method === "POST") {
    const rows = (Array.isArray(body) ? body : [body]).map((r, i) => ({ id: `${table}_${db[table].length + i + 1}`, created_at: "2026-12-19T12:00:00Z", ...r }));
    if (table === "payments") {
      const key = (r) => (paymentsIndex === "athlete" ? `${r.stripe_payment_intent}|${r.athlete_id}` : r.stripe_payment_intent);
      const held = new Set(db.payments.filter((r) => r.status === "succeeded").map(key));
      for (const r of rows.filter((x) => x.status === "succeeded")) {
        // All rows of one insert are written together or not at all.
        if (held.has(key(r))) return { status: 409, data: { code: "23505" } };
        held.add(key(r));
      }
    }
    db[table].push(...rows);
    return { status: 201, data: rows };
  }
  throw new Error(`the stand-in database does not take ${method}`);
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const method = init.method || "GET";
  let reply;
  if (url.startsWith(DB)) {
    reply = database(url, method, init.body ? JSON.parse(init.body) : null);
  } else if (url === "https://api.stripe.com/v1/checkout/sessions" && method === "POST") {
    sessions.push(Object.fromEntries(new URLSearchParams(init.body)));
    reply = stripeReply || { data: { id: "cs_placeholder", client_secret: "cs_placeholder_secret" } };
  } else if (url.startsWith("https://api.resend.com/")) {
    emails.push(JSON.parse(init.body));
    reply = { data: { id: "email_placeholder" } };
  } else {
    unexpected.push(`${method} ${url}`);
    throw new Error(`The Worker tried to reach ${url}, which this test does not expect`);
  }
  return new Response(JSON.stringify(reply.data), { status: reply.status || 200, headers: { "Content-Type": "application/json" } });
};

const { default: worker } = await import("./index.js");

async function checkout(body, env = ENV) {
  const res = await worker.fetch(new Request("https://worker.invalid/checkout/combined", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  }), env);
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
  return { status: res.status, body: await res.json(), sent: sessions[sessions.length - 1] || null };
}
async function webhook(type, object, id = "evt_1") {
  const raw = JSON.stringify({ id, type, data: { object } });
  const t = "1700000000";
  const v1 = createHmac("sha256", ENV.STRIPE_WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
  const res = await worker.fetch(new Request("https://worker.invalid/webhook/stripe", {
    method: "POST", body: raw, headers: { "stripe-signature": `t=${t},v1=${v1}` }
  }), ENV);
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
  return { status: res.status, body: await res.json() };
}
// A combined payment as the processor reports it.
function payment(entries, fields = {}) {
  const total = entries.reduce((sum, e) => sum + e.amount_cents, 0);
  return {
    id: "pi_combined", amount: total, amount_received: total, created: 1700000000,
    payment_method_types: ["card"], receipt_email: "typed@family.invalid",
    metadata: { ...combinedMetadata(entries), payment_choice: "card" },
    ...fields
  };
}
const TWO = [{ athlete_id: A1, amount_cents: 65000 }, { athlete_id: A2, amount_cents: 45000 }];
const succeeded = () => db.payments.filter((p) => p.status === "succeeded");

// --- The parts ------------------------------------------------------------------

test("a list of athletes: two to the most allowed, each an athlete id, none twice", () => {
  assert.deepEqual(combinedAthleteIds([A1, A2.toUpperCase()]), [A1, A2]);
  assert.equal(combinedAthleteIds([A1]), null);
  assert.equal(combinedAthleteIds([A1, A1]), null);
  assert.equal(combinedAthleteIds([A1, "x) or (1=1"]), null);
  assert.equal(combinedAthleteIds([A1, 7]), null);
  assert.equal(combinedAthleteIds("nope"), null);
  const many = Array.from({ length: COMBINED_MAX_ATHLETES + 1 }, (_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`);
  assert.equal(combinedAthleteIds(many), null);
  assert.equal(combinedAthleteIds(many.slice(1)).length, COMBINED_MAX_ATHLETES);
});

test("what rides on the payment reads back as it was written, and fits the processor's limit", () => {
  const meta = combinedMetadata(TWO);
  assert.equal(meta.athlete_id, A1);
  assert.deepEqual(combinedEntries(meta), TWO);
  const most = Array.from({ length: COMBINED_MAX_ATHLETES }, (_, i) => ({ athlete_id: `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`, amount_cents: 200000 }));
  for (const value of Object.values(combinedMetadata(most))) assert.ok(value.length <= 500);
  // An ordinary payment is not a combined one.
  assert.equal(combinedEntries({ athlete_id: A1 }), null);
  assert.equal(combinedEntries(null), null);
  // A combined one that cannot be read is told apart from an ordinary one.
  assert.deepEqual(combinedEntries({ ...meta, athlete_amounts: "65000" }), []);
  assert.deepEqual(combinedEntries({ ...meta, athlete_amounts: "65000,-5" }), []);
  assert.deepEqual(combinedEntries({ ...meta, combined: "3" }), []);
  assert.deepEqual(combinedEntries({ ...meta, athlete_ids: `${A1},${A1}` }), []);
});

test("a checkout page covers the athlete it names and every athlete of a combined one", () => {
  const meta = combinedMetadata(TWO);
  assert.equal(sessionCoversAthlete(meta, A1), true);
  assert.equal(sessionCoversAthlete(meta, A2), true);
  assert.equal(sessionCoversAthlete(meta, A3), false);
  assert.equal(sessionCoversAthlete({ athlete_id: A1 }, A1), true);
  assert.equal(sessionCoversAthlete({ athlete_id: A1 }, A2), false);
  assert.equal(sessionCoversAthlete(null, A1), false);
  assert.equal(sessionCoversAthlete(meta, ""), false);
});

test("a refund on a combined payment comes off its rows in turn, the labelled athlete first", () => {
  const rows = [{ id: "p1", athlete_id: A1, amount_cents: 65000 }, { id: "p2", athlete_id: A2, amount_cents: 45000 }];
  assert.deepEqual(spreadAcrossRows(rows, 45000, A2), { p2: 45000 });
  assert.deepEqual(spreadAcrossRows(rows, 45000), { p1: 45000 });
  assert.deepEqual(spreadAcrossRows(rows, 70000, A2), { p2: 45000, p1: 25000 });
  assert.deepEqual(spreadAcrossRows(rows, 999999), { p1: 65000, p2: 45000 });
  assert.deepEqual(spreadAcrossRows([{ ...rows[0], taken_cents: 60000 }, rows[1]], 10000), { p1: 5000, p2: 5000 });
  assert.deepEqual(spreadAcrossRows(rows, 0), {});
});

test("names read as a sentence", () => {
  assert.equal(nameList(["Ana"]), "Ana");
  assert.equal(nameList(["Ana", "Ben"]), "Ana and Ben");
  assert.equal(nameList(["Ana", "Ben", "Cy"]), "Ana, Ben and Cy");
});

// --- Starting the checkout ------------------------------------------------------

test("card: one page, a line per athlete at that athlete's dues, one fee on the total", async () => {
  reset();
  const { status, body, sent } = await checkout({ athlete_ids: [A1, A2], payment_choice: "card" });
  assert.equal(status, 200);
  assert.equal(body.client_secret, "cs_placeholder_secret");
  assert.equal(body.total_cents, 110000);
  assert.equal(body.checkout_session, "cs_placeholder");
  assert.equal(sessions.length, 1);
  assert.equal(sent["line_items[0][price_data][unit_amount]"], "65000");
  assert.equal(sent["line_items[0][price_data][product_data][name]"], "Ana Bell, 12U season dues");
  assert.equal(sent["line_items[1][price_data][unit_amount]"], "45000");
  assert.equal(sent["line_items[1][price_data][product_data][name]"], "Ben Bell, 14U season dues");
  assert.equal(sent["line_items[2][quantity]"], undefined);
  // 3.9% of $1,100 plus 30 cents, once.
  assert.equal(sent["payment_intent_data[application_fee_amount]"], "4320");
  assert.equal(Number(sent["payment_intent_data[application_fee_amount]"]), applicationFeeCents(110000, "card"));
  assert.equal(sent["payment_intent_data[transfer_data][destination]"], "acct_placeholder");
  assert.equal(sent["payment_intent_data[metadata][athlete_id]"], A1);
  assert.equal(sent["payment_intent_data[metadata][athlete_ids]"], `${A1},${A2}`);
  assert.equal(sent["payment_intent_data[metadata][athlete_amounts]"], "65000,45000");
  assert.equal(sent["payment_intent_data[metadata][combined]"], "2");
  assert.equal(sent["payment_intent_data[metadata][application_fee_cents]"], "4320");
  assert.ok(sent["payment_intent_data[metadata][cashback_offer]"]);
  assert.equal(sent["metadata[athlete_ids]"], `${A1},${A2}`);
  assert.equal(sent.payment_method_configuration, "pmc_placeholder");
  assert.equal(sent["excluded_payment_method_types[0]"], "us_bank_account");
  assert.equal(Object.keys(sent).some((k) => k.startsWith("payment_method_types")), false);
  assert.equal(Object.keys(sent).some((k) => k.includes("on_behalf_of")), false);
  assert.match(sent.return_url, new RegExp(`athlete=${A1}&combined=2&session_id=`));
  // Nothing is recorded until the payment is reported.
  assert.equal(db.payments.length, 0);
});

test("bank and installments: one method each, and that method's fee on the total", async () => {
  reset();
  const bank = await checkout({ athlete_ids: [A1, A2], payment_choice: "bank" });
  assert.equal(bank.sent["payment_method_types[0]"], "us_bank_account");
  assert.equal(bank.sent["payment_method_types[1]"], undefined);
  // 1% of $1,100, plus the processor's 0.8% capped at $5.
  assert.equal(bank.sent["payment_intent_data[application_fee_amount]"], "1600");
  const klarna = await checkout({ athlete_ids: [A1, A2], payment_choice: "klarna" });
  assert.equal(klarna.sent["payment_method_types[0]"], "klarna");
  // The club's own 8% of $1,100.
  assert.equal(klarna.sent["payment_intent_data[application_fee_amount]"], "8800");
});

test("installments are refused when the total is over the limit, though each athlete is under it", async () => {
  reset();
  db.teams[0].dues_cents = 120000;
  db.teams[1].dues_cents = 80001;
  const over = await checkout({ athlete_ids: [A1, A2], payment_choice: "klarna" });
  assert.equal(over.status, 409);
  assert.equal(over.body.reason, "bnpl_unavailable");
  assert.equal(sessions.length, 0);
  // The same total can still be paid in full.
  assert.equal((await checkout({ athlete_ids: [A1, A2], payment_choice: "card" })).status, 200);
  db.teams[1].dues_cents = 80000;
  assert.equal((await checkout({ athlete_ids: [A1, A2], payment_choice: "klarna" })).status, 200);
});

test("an athlete the database calls unpaid, or whose plan was cancelled, can be paid for", async () => {
  for (const status of [null, undefined, "", "unpaid", "plan_cancelled"]) assert.equal(isUnpaidStatus(status), true, String(status));
  for (const status of ["paid_full", "bnpl_active", "bnpl_complete", "plan_active", "plan_paused"]) assert.equal(isUnpaidStatus(status), false, status);
  reset();
  db.athletes[0].payment_status = "unpaid";
  db.athletes[1].payment_status = "plan_cancelled";
  assert.equal((await checkout({ athlete_ids: [A1, A2], payment_choice: "card" })).status, 200);
  await webhook("payment_intent.succeeded", payment(TWO));
  assert.deepEqual(db.athletes.slice(0, 2).map((a) => a.payment_status), ["paid_full", "paid_full"]);
});

test("off until it is switched on", async () => {
  reset();
  for (const value of [undefined, "", "off", "true"]) {
    const res = await checkout({ athlete_ids: [A1, A2], payment_choice: "card" }, { ...ENV, COMBINED_CHECKOUT: value });
    assert.equal(res.status, 409);
    assert.equal(res.body.reason, "combined_unavailable");
  }
  assert.equal(sessions.length, 0);
});

test("nothing is started unless every athlete is unpaid, confirmed, at one club and on a team with dues", async () => {
  const refused = async (change, body = { athlete_ids: [A1, A2], payment_choice: "card" }) => {
    reset();
    change();
    const res = await checkout(body);
    assert.equal(sessions.length, 0, "no checkout page was opened");
    return res;
  };
  for (const status of ["paid_full", "bnpl_active", "bnpl_complete", "plan_active", "plan_paused"]) {
    const res = await refused(() => { db.athletes[1].payment_status = status; });
    assert.equal(res.status, 409, status);
    assert.equal(res.body.reason, "not_unpaid");
    assert.deepEqual(res.body.athlete_ids, [A2]);
    assert.match(res.body.error, /^Ben Bell is already paid or being paid\. You can pay for the other athletes now\.$/);
  }
  const pending = await refused(() => { db.athletes[0].approval_status = "pending"; });
  assert.equal(pending.status, 403);
  assert.equal(pending.body.reason, "athlete_pending");
  assert.deepEqual(pending.body.athlete_ids, [A1]);

  const clubs = await refused(() => { db.athletes[1].club_id = "club_2"; });
  assert.equal(clubs.body.reason, "different_clubs");

  for (const dues of [0, null]) {
    const none = await refused(() => { db.teams[1].dues_cents = dues; });
    assert.equal(none.body.reason, "no_dues");
    assert.deepEqual(none.body.athlete_ids, [A2]);
  }
  assert.equal((await refused(() => { db.athletes.splice(1, 1); })).status, 404);
  assert.equal((await refused(() => { db.clubs[0].fee_agreed_at = null; })).status, 409);
  assert.equal((await refused(() => { db.clubs[0].stripe_account_id = null; })).status, 400);
  assert.equal((await refused(() => {}, { athlete_ids: [A1], payment_choice: "card" })).status, 400);
  assert.equal((await refused(() => {}, { athlete_ids: [A1, A1], payment_choice: "card" })).status, 400);
  assert.equal((await refused(() => {}, { athlete_ids: [A1, A2], payment_choice: "plan" })).status, 400);
  // A club below the installment floor, as for one athlete.
  const floor = await refused(() => { db.clubs[0].fee_bps = 500; }, { athlete_ids: [A1, A2], payment_choice: "klarna" });
  assert.equal(floor.status, 409);
});

test("the processor refusing the page is not shown to the parent", async () => {
  reset();
  stripeReply = { status: 400, data: { error: { type: "invalid_request_error", message: "ZQX internal words" } } };
  const klarna = await checkout({ athlete_ids: [A1, A2], payment_choice: "klarna" });
  assert.equal(klarna.body.reason, "bnpl_unavailable");
  const bank = await checkout({ athlete_ids: [A1, A2], payment_choice: "bank" });
  assert.equal(bank.body.reason, "bank_unavailable");
  const card = await checkout({ athlete_ids: [A1, A2], payment_choice: "card" });
  assert.equal(card.status, 502);
  for (const res of [klarna, bank, card]) {
    assert.ok(!JSON.stringify(res.body).includes("ZQX"));
    assert.ok(!res.body.error.includes("—"));
  }
});

// --- The payment arriving ---------------------------------------------------------

test("a combined payment is recorded as one row per athlete, each for that athlete's dues", async () => {
  reset();
  const res = await webhook("payment_intent.succeeded", payment(TWO));
  assert.equal(res.status, 200);
  assert.equal(res.body.combined, 2);
  assert.deepEqual(succeeded().map((p) => [p.athlete_id, p.amount_cents, p.stripe_payment_intent, p.payment_method]), [
    [A1, 65000, "pi_combined", "card"],
    [A2, 45000, "pi_combined", "card"]
  ]);
  assert.deepEqual(succeeded().map((p) => p.stripe_event_id), ["evt_1", null]);
  assert.deepEqual(db.athletes.map((a) => a.payment_status), ["paid_full", "paid_full", null]);
  assert.deepEqual(db.athletes.map((a) => a.payment_method), ["card", "card", undefined]);
  // One receipt, for the total, naming both and listing each amount.
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].to, ["parent@family.invalid"]);
  assert.match(emails[0].subject, /^Receipt: \$1,100 for Ana Bell and Ben Bell/);
  assert.match(emails[0].html, /Ana Bell, 12U<\/td>\s*<td[^>]*>\$650</);
  assert.match(emails[0].html, /Ben Bell, 14U<\/td>\s*<td[^>]*>\$450</);
  assert.match(emails[0].html, /\$1,100 received for Ana Bell and Ben Bell/);
});

test("the same report twice, or a second report of the same payment, records nothing more", async () => {
  reset();
  await webhook("payment_intent.succeeded", payment(TWO));
  const again = await webhook("payment_intent.succeeded", payment(TWO));
  assert.equal(again.status, 200);
  const other = await webhook("payment_intent.succeeded", payment(TWO), "evt_2");
  assert.equal(other.status, 200);
  assert.equal(succeeded().length, 2);
  assert.equal(emails.length, 1);
});

test("the amounts recorded are the ones fixed at checkout, whatever the dues are now", async () => {
  reset();
  db.teams[1].dues_cents = 50000;
  await webhook("payment_intent.succeeded", payment(TWO));
  assert.deepEqual(succeeded().map((p) => p.amount_cents), [65000, 45000]);
  // Ben's team now asks for more than was paid for him.
  assert.deepEqual(db.athletes.slice(0, 2).map((a) => a.payment_status), ["paid_full", "bnpl_active"]);
});

test("installments: each athlete is marked as paid through the installment provider", async () => {
  reset();
  await webhook("payment_intent.succeeded", payment(TWO, { payment_method_types: ["klarna"] }));
  assert.deepEqual(db.athletes.slice(0, 2).map((a) => [a.payment_status, a.payment_method]), [["bnpl_complete", "klarna"], ["bnpl_complete", "klarna"]]);
  assert.match(emails[0].html, /Klarna installment plan is now fully paid off/);
});

test("an athlete with no parent address gets the one typed at checkout, and it is not written over", async () => {
  reset();
  const entries = [{ athlete_id: A1, amount_cents: 65000 }, { athlete_id: A3, amount_cents: 65000 }];
  await webhook("payment_intent.succeeded", payment(entries));
  assert.equal(db.athletes[2].parent_email, "typed@family.invalid");
  assert.equal(db.athletes[0].parent_email, "parent@family.invalid");
  // Two addresses on record, so two receipts, each for the whole payment.
  assert.deepEqual(emails.map((e) => e.to[0]).sort(), ["parent@family.invalid", "typed@family.invalid"]);
});

test("without the migration the payment is not half recorded, and the processor is told to send it again", async () => {
  reset();
  paymentsIndex = "intent";
  const res = await webhook("payment_intent.succeeded", payment(TWO));
  assert.equal(res.status, 500);
  assert.equal(succeeded().length, 0);
  assert.deepEqual(db.athletes.map((a) => a.payment_status), [null, null, null]);
  assert.equal(emails.length, 0);
  // Once it is applied, the same report records everything.
  paymentsIndex = "athlete";
  assert.equal((await webhook("payment_intent.succeeded", payment(TWO))).status, 200);
  assert.equal(succeeded().length, 2);
  assert.equal(emails.length, 1);
});

test("a report that stopped part way is finished by the next one", async () => {
  reset();
  // The rows are there but nothing after them was done.
  db.payments.push(
    { id: "p1", athlete_id: A1, stripe_payment_intent: "pi_combined", amount_cents: 65000, status: "succeeded" },
    { id: "p2", athlete_id: A2, stripe_payment_intent: "pi_combined", amount_cents: 45000, status: "succeeded" }
  );
  const res = await webhook("payment_intent.succeeded", payment(TWO));
  assert.equal(res.status, 200);
  assert.equal(succeeded().length, 2);
  assert.deepEqual(db.athletes.slice(0, 2).map((a) => a.payment_status), ["paid_full", "paid_full"]);
});

test("a combined payment whose amounts do not add up to what was received is recorded for nobody, and staff are told", async () => {
  reset();
  const res = await webhook("payment_intent.succeeded", payment(TWO, { amount_received: 100000 }));
  assert.equal(res.status, 200);
  assert.equal(res.body.recorded, false);
  assert.equal(db.payments.length, 0);
  assert.deepEqual(db.athletes.map((a) => a.payment_status), [null, null, null]);
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /combined payment/);
  // The same when the lists cannot be read at all.
  reset();
  const broken = payment(TWO);
  broken.metadata.athlete_amounts = "65000";
  assert.equal((await webhook("payment_intent.succeeded", broken)).body.recorded, false);
  assert.equal(db.payments.length, 0);
});

test("a declined combined payment is one failed row, and nobody is marked paid", async () => {
  reset();
  const res = await webhook("payment_intent.payment_failed", payment(TWO, { amount_received: 0, last_payment_error: { message: "declined" } }));
  assert.equal(res.status, 200);
  assert.deepEqual(db.payments.map((p) => [p.athlete_id, p.status, p.amount_cents]), [[A1, "failed", 110000]]);
  assert.match(db.payments[0].notes, /^Combined payment for 2 athletes\. declined$/);
  assert.deepEqual(db.athletes.map((a) => a.payment_status), [null, null, null]);
});

test("a bank payment on its way: both athletes are clearing, a second payment is refused, and clearing ends when it arrives", async () => {
  reset();
  assert.equal((await webhook("payment_intent.processing", payment(TWO, { amount_received: 0 }))).status, 200);
  assert.ok(db.athletes[0].bank_pending_at && db.athletes[1].bank_pending_at, "both are marked");
  assert.equal(db.athletes[2].bank_pending_at || null, null);
  const again = await checkout({ athlete_ids: [A1, A2], payment_choice: "card" });
  assert.equal(again.status, 409);
  assert.equal(again.body.reason, "bank_pending");
  assert.deepEqual(again.body.athlete_ids, [A1, A2]);
  assert.match(again.body.error, /^A bank payment for Ana Bell and Ben Bell is on its way/);
  assert.equal(sessions.length, 0, "no second checkout page");
  await webhook("payment_intent.succeeded", payment(TWO));
  assert.deepEqual(db.athletes.slice(0, 2).map((a) => [a.payment_status, a.bank_pending_at]), [["paid_full", null], ["paid_full", null]]);
});

test("a combined bank payment the bank turns down: nobody is clearing any more and the parent gets one email naming both", async () => {
  reset();
  await webhook("payment_intent.processing", payment(TWO, { amount_received: 0 }));
  emails.length = 0;
  const res = await webhook("payment_intent.payment_failed", payment(TWO, { amount_received: 0, last_payment_error: { message: "insufficient funds", payment_method: { type: "us_bank_account" } } }));
  assert.equal(res.status, 200);
  assert.deepEqual(db.athletes.slice(0, 2).map((a) => a.bank_pending_at), [null, null]);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].subject, "Your bank payment for Ana Bell and Ben Bell didn't go through");
  assert.match(emails[0].html, /their registrations are still unpaid/);
  // A declined card on a combined payment sends nothing.
  reset();
  await webhook("payment_intent.payment_failed", payment(TWO, { amount_received: 0, last_payment_error: { message: "declined" } }));
  assert.equal(emails.length, 0);
});

test("a refund on a combined payment is shared among its rows, and the same total always gives the same split", async () => {
  reset();
  await webhook("payment_intent.succeeded", payment(TWO));
  const refund = (cents) => webhook("charge.refunded", { id: "ch_placeholder", payment_intent: payment(TWO).id, amount: 110000, amount_refunded: cents });
  const split = () => succeeded().map((p) => [p.athlete_id, p.refunded_cents || 0]);
  assert.equal((await refund(70000)).status, 200);
  assert.deepEqual(split(), [[A1, 65000], [A2, 5000]]);
  await refund(70000);
  assert.deepEqual(split(), [[A1, 65000], [A2, 5000]], "sent twice, same record");
  await refund(110000);
  assert.deepEqual(split(), [[A1, 65000], [A2, 45000]]);
});

test("a payment for one athlete is recorded as it always was", async () => {
  reset();
  const res = await webhook("payment_intent.succeeded", {
    id: "pi_single", amount: 65000, amount_received: 65000, created: 1700000000, payment_method_types: ["card"],
    metadata: { athlete_id: A1, payment_choice: "card" }
  });
  assert.equal(res.status, 200);
  assert.deepEqual(succeeded().map((p) => [p.athlete_id, p.amount_cents, p.stripe_event_id]), [[A1, 65000, "evt_1"]]);
  assert.deepEqual(db.athletes.map((a) => a.payment_status), ["paid_full", null, null]);
  assert.match(emails[0].subject, /^Receipt: \$650 for Ana Bell/);
});

// --- Cash back --------------------------------------------------------------------

test("the family's cash back is on the combined total, held to the cap per family", async () => {
  reset();
  await webhook("payment_intent.succeeded", payment(TWO));
  const list = familyCashbackList(db.payments, db.athletes, db.teams, "2027-05-01");
  assert.equal(list.length, 1);
  assert.equal(list[0].paid_cents, 110000);
  // 1% would be $11. The cap is $10 per family.
  assert.equal(list[0].cashback_cents, 1000);
  assert.deepEqual(list[0].athlete_names, ["Ana Bell", "Ben Bell"]);
  assert.equal(list[0].send_against.processor_payment, "pi_combined");
  // Not ready until both teams' seasons have started.
  assert.equal(familyCashbackList(db.payments, db.athletes, db.teams, "2027-03-15")[0].ready, false);
  assert.equal(list[0].ready, true);
});

// --- The migration ----------------------------------------------------------------

test("the migration swaps the index in one transaction and removes nothing else", () => {
  const sql = readFileSync(new URL("../migrations/2026-12-19-payments-one-row-per-athlete.sql", import.meta.url), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.match(sql, /^\s*begin;/);
  assert.match(sql, /commit;\s*$/);
  assert.match(sql, /create unique index if not exists payments_one_succeeded_per_intent_athlete\s+on payments \(stripe_payment_intent, athlete_id\) where status = 'succeeded';/);
  assert.match(sql, /drop index if exists payments_one_succeeded_per_intent;/);
  assert.ok(sql.indexOf("create unique index") < sql.indexOf("drop index"), "the new index is in place before the old one goes");
  assert.equal((sql.match(/\b(drop|delete|truncate|alter|update)\b/gi) || []).length, 1);
});
