// Checks the four-payment plan end to end: starting one, the payments
// arriving, the daily sweep, the links in the emails, and the staff routes.
//
// Nothing here touches a real service. Every outgoing request the Worker
// makes is answered by the stand-ins below: a small database held in memory
// that applies the filters the Worker sends, a processor that records what
// it is asked, and a mail service that keeps what it is handed. A request
// none of them expects is refused and recorded, and each test fails if any
// were recorded. The database stand-in also enforces the unique indexes of
// the plan's migration. The clock is set by each test. All keys, ids and
// addresses are made-up placeholders.
//
//   node --test            from the repo root, runs every *.test.mjs
import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { planSchedule, clubShareCents } from "./plan.js";
import { PLAN_TERMS_VERSION, PLAN_SHORTFALL_LABEL, PLAN_ADVANCE_LABEL } from "./plan-config.js";
import { CASHBACK_OFFER_VERSION } from "./cashback-config.js";

const ENV = {
  SUPABASE_URL: "https://database.invalid",
  SUPABASE_SERVICE_KEY: "placeholder-not-a-key",
  SUPABASE_ANON_KEY: "placeholder-not-a-key",
  RESEND_API_KEY: "placeholder-not-a-key",
  STRIPE_SECRET_KEY: "placeholder-not-a-key",
  STRIPE_WEBHOOK_SECRET: "placeholder-signing-secret",
  UNSUBSCRIBE_SECRET: "placeholder-unsubscribe-secret",
  PAY_IN_FULL_PMC_ID: "pmc_placeholder",
  MIN_FEE_BPS: "605",
  APP_URL: "https://app.invalid/app/",
  WORKER_URL: "https://worker.invalid"
};
const DB = `${ENV.SUPABASE_URL}/rest/v1`;
const WHO_AM_I = `${ENV.SUPABASE_URL}/auth/v1/user`;
const PROCESSOR = "https://api.stripe.com/v1";
const MAIL = "https://api.resend.com/emails";

// --- The stand-ins -----------------------------------------------------------

let db;
let seq;
let role;
// True while the plan's migration "has not been applied": the plan tables
// and the club switch do not exist.
let migrationMissing;
let stripeCalls;
let stripeReply;
// What the processor stand-in holds: checkout pages and payments by id.
let held;
// A database write the test wants to fail: (table, method, sent) => true.
let dbFails;
// True once the index of the payments migration "has been applied": one
// succeeded row per payment at the processor.
let paymentsIndex;
// The tables a row was refused in for breaking a unique index.
let refusedRows;
let emails;
// A message the mail service refuses: (message) => true. Refused messages
// are kept apart.
let mailFails;
let refusedEmails;
// Every outgoing request the Worker has made.
let fetches;
let unexpected;

const NEW_ROW = {
  payment_plans: { stripe_customer: null, stripe_payment_method: null, date_moved_at: null, confirmed_email_sent_at: null, paused_email_sent_at: null, checkout_started_at: null },
  plan_installments: {
    attempts: 0, attempt_state: null, last_error: null, last_attempt_at: null, paid_at: null,
    first_attempt_at: null, attempt_customer: null, stuck_runs: 0, shortfall_late_cents: 0, shortfall_late_transfer_id: null,
    stripe_payment_intent: null, checkout_session: null, reminder_sent_at: null, reminder_claimed_at: null,
    failed_email_sent_at: null, retry_email_sent_at: null, shortfall_sent_cents: 0, shortfall_transfer_id: null,
    advance_cents: 0, advance_transfer_id: null
  }
};

function reply(status, data) {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function database(url, method, init) {
  const u = new URL(url);
  const table = u.pathname.split("/").pop();
  const sent = init.body ? JSON.parse(init.body) : null;
  if (migrationMissing) {
    if (table === "payment_plans" || table === "plan_installments") return reply(404, { message: "relation does not exist" });
    const names = `${u.searchParams.get("select") || ""} ${[...u.searchParams.keys()].join(" ")} ${sent ? Object.keys(sent).join(" ") : ""}`;
    if (table === "clubs" && (names.includes("playfund_plan_enabled") || names.includes("plan_upfront_enabled"))) return reply(400, { message: "column does not exist" });
    if (names.includes("advance_")) return reply(400, { message: "column does not exist" });
  }
  if (dbFails && dbFails(table, method, sent, u)) return reply(500, { message: "the write failed" });
  const rows = db[table] || (db[table] = []);
  // The unique indexes of the plan's migration: one running plan and one
  // unfinished plan per athlete, and one row per payment number of a plan.
  const breaksUnique = (candidates) => {
    if (table === "payment_plans") {
      for (const group of [["active", "paused"], ["pending"]]) {
        const seen = new Set();
        for (const r of candidates) {
          if (!group.includes(r.status)) continue;
          if (seen.has(r.athlete_id)) return true;
          seen.add(r.athlete_id);
        }
      }
    }
    if (table === "payments" && paymentsIndex) {
      const seen = new Set();
      for (const r of candidates) {
        if (r.status !== "succeeded" || r.stripe_payment_intent == null) continue;
        if (seen.has(r.stripe_payment_intent)) return true;
        seen.add(r.stripe_payment_intent);
      }
    }
    if (table === "plan_installments") {
      const seen = new Set();
      for (const r of candidates) {
        const key = `${r.plan_id}:${r.number}`;
        if (seen.has(key)) return true;
        seen.add(key);
      }
    }
    return false;
  };
  const one = (row, key, value) => {
    if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
    if (value.startsWith("neq.")) return row[key] != null && String(row[key]) !== value.slice(4);
    if (value === "is.null") return row[key] == null;
    if (value.startsWith("gte.")) return row[key] != null && String(row[key]) >= value.slice(4);
    throw new Error(`The database stand-in does not know the filter ${key}=${value}`);
  };
  const matches = (row) => [...u.searchParams].every(([key, value]) => {
    if (["select", "order", "limit", "offset"].includes(key)) return true;
    // or=(a.is.null,b.eq.x): any one of them.
    if (key === "or") {
      return value.slice(1, -1).split(",").some((part) => {
        const dot = part.indexOf(".");
        return one(row, part.slice(0, dot), part.slice(dot + 1));
      });
    }
    if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
    // As in the real database, a missing value is not "not equal" to anything.
    if (value.startsWith("neq.")) return row[key] != null && String(row[key]) !== value.slice(4);
    if (value.startsWith("in.(")) return value.slice(4, -1).split(",").includes(String(row[key]));
    if (value === "is.null") return row[key] == null;
    if (value === "not.is.null") return row[key] != null;
    if (value.startsWith("gte.")) return row[key] != null && String(row[key]) >= value.slice(4);
    // like.abc*: starts with abc. The only shape the Worker sends.
    if (value.startsWith("like.") && value.endsWith("*") && !value.slice(5, -1).includes("*")) {
      return row[key] != null && String(row[key]).startsWith(value.slice(5, -1));
    }
    throw new Error(`The database stand-in does not know the filter ${key}=${value}`);
  });
  if (method === "GET") {
    let found = rows.filter(matches);
    const order = u.searchParams.get("order");
    if (order) {
      const [field, direction] = order.split(".");
      found = found.slice().sort((a, b) => (a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0) * (direction === "desc" ? -1 : 1));
    }
    const limit = u.searchParams.get("limit");
    const offset = Number(u.searchParams.get("offset") || 0);
    return reply(200, limit ? found.slice(offset, offset + Number(limit)) : found.slice(offset));
  }
  if (method === "POST") {
    const added = (Array.isArray(sent) ? sent : [sent]).map((row) => ({
      id: `${table}_${++seq}`, created_at: new Date().toISOString(), ...(NEW_ROW[table] || {}), ...row
    }));
    if (breaksUnique([...rows, ...added])) {
      refusedRows.push(table);
      return reply(409, { code: "23505", message: "duplicate key value violates unique constraint" });
    }
    rows.push(...added);
    return reply(201, added);
  }
  if (method === "PATCH") {
    const changed = rows.filter(matches);
    if (breaksUnique(rows.map((row) => (changed.includes(row) ? { ...row, ...sent } : row)))) {
      return reply(409, { code: "23505", message: "duplicate key value violates unique constraint" });
    }
    for (const row of changed) Object.assign(row, sent);
    return reply(200, changed);
  }
  if (method === "DELETE") {
    const gone = rows.filter(matches);
    // An athlete with a plan cannot be deleted while the plan row exists.
    if (table === "athletes" && gone.some((a) => (db.payment_plans || []).some((p) => p.athlete_id === a.id))) {
      return reply(409, { code: "23503", message: "violates foreign key constraint" });
    }
    db[table] = rows.filter((row) => !gone.includes(row));
    // A plan's payments go with it.
    if (table === "payment_plans") db.plan_installments = db.plan_installments.filter((i) => !gone.some((p) => p.id === i.plan_id));
    return reply(204, null);
  }
  throw new Error(`The database stand-in does not know ${method}`);
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const method = init.method || "GET";
  fetches++;
  if (url.startsWith(WHO_AM_I)) return reply(200, { id: "user_1" });
  if (url.startsWith(MAIL)) {
    if (mailFails && mailFails(JSON.parse(init.body))) {
      refusedEmails.push(JSON.parse(init.body));
      return reply(500, { message: "not accepted" });
    }
    emails.push(JSON.parse(init.body));
    return reply(200, { id: "email_placeholder" });
  }
  if (url.startsWith(PROCESSOR)) {
    const call = {
      method,
      path: url.slice(PROCESSOR.length),
      params: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null,
      headers: init.headers || {}
    };
    stripeCalls.push(call);
    const { status = 200, data } = stripeReply(call);
    return reply(status, data);
  }
  if (url.startsWith(`${DB}/`)) return database(url, method, init);
  unexpected.push(url);
  throw new Error(`The Worker tried to reach ${url}, which this test does not expect`);
};

const { default: worker } = await import("./index.js");

// The processor. It remembers the checkout pages and payments it was asked
// for, so they can be looked up, closed and paid like the real ones.
function processor(call) {
  const [path, query = ""] = call.path.split("?");
  if (call.method === "POST" && path === "/checkout/sessions") {
    const id = `cs_${Object.keys(held.sessions).length + 1}`;
    held.sessions[id] = { id, status: "open", mode: call.params.mode, payment_intent: null, params: call.params };
    return { data: { id, client_secret: `${id}_secret`, url: `https://checkout.invalid/pay/${id}` } };
  }
  const page = path.match(/^\/checkout\/sessions\/([^/]+)(\/expire)?$/);
  if (page && held.sessions[page[1]]) {
    const session = held.sessions[page[1]];
    if (call.method === "POST" && page[2]) {
      if (session.status !== "open") return { status: 400, data: { error: { type: "invalid_request_error", message: "This page is not open." } } };
      session.status = "expired";
    }
    return { data: session };
  }
  if (call.method === "POST" && path === "/payment_intents") {
    // The same idempotency key gets the same answer, and no second payment.
    const key = call.headers["Idempotency-Key"];
    const before = Object.values(held.payments).find((p) => p.key === key);
    if (before) return { data: before };
    const id = `pi_auto_${Object.keys(held.payments).length + 1}`;
    held.payments[id] = { id, status: "succeeded", key, customer: call.params.customer, created: Math.floor(Date.now() / 1000), metadata: { plan_id: call.params["metadata[plan_id]"], installment: call.params["metadata[installment]"] } };
    return { data: held.payments[id] };
  }
  // The parent's payments since a time, newest first, a page at a time.
  if (call.method === "GET" && path === "/payment_intents") {
    const q = new URLSearchParams(query);
    const all = Object.values(held.payments)
      .filter((p) => p.customer === q.get("customer") && (p.created || 0) >= Number(q.get("created[gte]")))
      .reverse();
    const from = q.get("starting_after") ? all.findIndex((p) => p.id === q.get("starting_after")) + 1 : 0;
    const size = held.pageSize || Number(q.get("limit"));
    return { data: { data: all.slice(from, from + size), has_more: all.length > from + size } };
  }
  if (call.method === "GET" && path === "/payment_intents/search") {
    const q = new URLSearchParams(query).get("query") || "";
    const found = Object.values(held.payments).filter((p) => p.status === "succeeded" && !p.unsearchable &&
      q.includes(`metadata['plan_id']:'${p.metadata?.plan_id}'`) && q.includes(`metadata['installment']:'${p.metadata?.installment}'`));
    return { data: { data: found } };
  }
  const payment = path.match(/^\/payment_intents\/([^/]+)$/);
  if (call.method === "GET" && payment && held.payments[payment[1]]) return { data: held.payments[payment[1]] };
  if (call.method === "GET" && path.startsWith("/payment_methods/")) return { data: { id: "pm_card", card: { brand: "visa", last4: "4242" } } };
  return { status: 404, data: { error: { type: "invalid_request_error", message: "not expected" } } };
}
// The processor declines the card, and keeps the declined payment.
function declining(call) {
  if (call.method === "POST" && call.path === "/payment_intents") {
    const id = `pi_declined_${Object.keys(held.payments).length + 1}`;
    held.payments[id] = { id, status: "requires_payment_method", key: call.headers["Idempotency-Key"] };
    return { status: 402, data: { error: { type: "card_error", code: "card_declined", decline_code: "generic_decline", payment_intent: { id } } } };
  }
  return processor(call);
}
// The parent pays on an open checkout page.
function payPage(id, paymentIntent) {
  held.sessions[id].status = "complete";
  held.sessions[id].payment_intent = paymentIntent;
  held.payments[paymentIntent] = { id: paymentIntent, status: "succeeded" };
}

// Sets the clock. Every test does, so no result depends on when it is run.
function setNow(iso) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: new Date(iso) });
}
afterEach(() => mock.timers.reset());
// Ten in the morning, US Eastern, on a March date (before the clocks change
// on March 8 it is UTC-5, after it UTC-4; 15:00 UTC is inside the contact
// hours either way).
const morning = (date) => `${date}T15:00:00Z`;

function reset({ now = morning("2026-03-01") } = {}) {
  setNow(now);
  seq = 0;
  role = "playfund_admin";
  migrationMissing = false;
  stripeCalls = [];
  stripeReply = processor;
  held = { sessions: {}, payments: {} };
  dbFails = null;
  paymentsIndex = false;
  refusedRows = [];
  emails = [];
  mailFails = null;
  refusedEmails = [];
  fetches = 0;
  unexpected = [];
  db = {
    user_profiles: [{ id: "user_1", get role() { return role; }, club_id: "club_1" }],
    clubs: [{
      id: "club_1", name: "Test Club", code: "TEST123", stripe_account_id: "acct_club",
      fee_bps: 1000, fee_agreed_at: "2026-01-01T00:00:00Z", playfund_plan_enabled: true
    }],
    teams: [{ id: "team_1", club_id: "club_1", name: "12U", dues_cents: 65001 }],
    athletes: [{
      id: "ath_1", name: "Test Athlete", team_id: "team_1", club_id: "club_1",
      approval_status: "approved", payment_status: "unpaid", parent_email: "parent@family.invalid"
    }],
    payment_plans: [],
    plan_installments: [],
    payments: [],
    suppressed_emails: [],
    events: []
  };
}

async function api(path, { method = "GET", body, signedIn = false, headers = {}, raw } = {}) {
  const res = await worker.fetch(
    new Request(`https://worker.invalid${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(signedIn ? { Authorization: "Bearer placeholder-session" } : {}), ...headers },
      body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body)
    }),
    ENV
  );
  const text = await res.text();
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, text, location: res.headers.get("Location") };
}

const AGREE = { agree: true, terms_version: PLAN_TERMS_VERSION };
const startPlan = (body = AGREE, athlete = "ath_1") => api(`/athlete/${athlete}/plan`, { method: "POST", body });

// The plan's daily cron, as the platform calls it.
async function cron(expression = "0 14-18 * * *", env = ENV) {
  const waiting = [];
  await worker.scheduled({ cron: expression, scheduledTime: Date.now() }, env, { waitUntil: (p) => waiting.push(p) });
  await Promise.all(waiting);
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
}

let eventSeq = 0;
function webhook(type, object, id = `evt_${++eventSeq}`) {
  const raw = JSON.stringify({ id, type, data: { object } });
  const t = "1700000000";
  const v1 = createHmac("sha256", ENV.STRIPE_WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
  return api("/webhook/stripe", { method: "POST", raw, headers: { "stripe-signature": `t=${t},v1=${v1}` } });
}
// A plan payment as the processor reports it.
function planPayment(plan, number, { id = `pi_${number}`, extra = {}, ...fields } = {}) {
  const inst = db.plan_installments.find((i) => i.plan_id === plan.id && i.number === number);
  return {
    id, amount: inst.amount_cents, amount_received: inst.amount_cents, created: 1700000000,
    payment_method_types: ["card"], customer: "cus_parent", payment_method: "pm_card",
    metadata: { athlete_id: plan.athlete_id, payment_choice: "plan", plan_id: plan.id, installment: String(number), ...extra },
    ...fields
  };
}

// A plan already in the database: started on `start`, with the first
// `paid` payments made.
function seedPlan({ start = "2026-03-01", paid = 1, status = "active", athlete = "ath_1", email = "parent@family.invalid", total = 65001, id, reminded = true } = {}) {
  const plan = {
    id: id || `plan_${++seq}`, athlete_id: athlete, club_id: "club_1", parent_email: email, total_cents: total, fee_bps: 1000, status,
    terms_version: PLAN_TERMS_VERSION, consented_at: morning(start), created_at: morning(start),
    ...NEW_ROW.payment_plans, stripe_customer: "cus_parent", stripe_payment_method: "pm_card"
  };
  db.payment_plans.push(plan);
  // As if the daily run had been running: a payment whose reminder day is
  // already behind us has had its reminder.
  const today = new Date().toISOString().slice(0, 10);
  for (const i of planSchedule(total, start)) {
    const remindOn = new Date(Date.parse(`${i.due_date}T15:00:00Z`) - 2 * 86400000).toISOString();
    db.plan_installments.push({
      id: `inst_${plan.id}_${i.number}`, plan_id: plan.id, ...NEW_ROW.plan_installments, ...i,
      status: i.number <= paid ? "paid" : "due",
      reminder_sent_at: reminded && i.number > 1 && remindOn.slice(0, 10) < today ? remindOn : null
    });
  }
  const row = db.athletes.find((a) => a.id === athlete);
  if (row) row.payment_status = status === "paused" ? "plan_paused" : "plan_active";
  return plan;
}
const installment = (plan, number) => db.plan_installments.find((i) => i.plan_id === plan.id && i.number === number);
const charges = () => stripeCalls.filter((c) => c.method === "POST" && c.path === "/payment_intents");
const sessions = () => stripeCalls.filter((c) => c.method === "POST" && c.path === "/checkout/sessions");
const expired = () => stripeCalls.filter((c) => c.method === "POST" && c.path.endsWith("/expire")).map((c) => c.path.split("/")[3]);
const staffAlerts = () => emails.filter((e) => /^ACTION NEEDED/.test(e.subject));
const parentEmails = () => emails.filter((e) => !/^ACTION NEEDED/.test(e.subject));
const sign = (text) => createHmac("sha256", ENV.UNSUBSCRIBE_SECRET).update(text).digest("hex");
// The button on a plan link's page: the signed values sent back as a form.
const pressLink = (path, fields) => api(path, { method: "POST", raw: new URLSearchParams(fields).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
const payLink = (plan, number) => pressLink("/plan/pay", { p: plan.id, i: String(number), sig: sign(`plan:${plan.id}:${number}`) });
const cardLink = (plan) => pressLink("/plan/card", { p: plan.id, sig: sign(`plan:${plan.id}:card`) });

// --- Off by default ----------------------------------------------------------

test("a plan is refused when the club's switch is off, and nothing is stored or sent", async () => {
  reset();
  db.clubs[0].playfund_plan_enabled = false;
  const { status, body } = await startPlan();
  assert.equal(status, 409);
  assert.equal(body.reason, "plan_unavailable");
  assert.equal(db.payment_plans.length, 0);
  assert.equal(stripeCalls.length, 0);
});

test("before the migration is applied the plan is off everywhere and nothing breaks", async () => {
  reset();
  migrationMissing = true;
  const started = await startPlan();
  assert.equal(started.status, 409);
  assert.equal(started.body.reason, "plan_unavailable");
  assert.equal(stripeCalls.length, 0);

  const club = await api("/club/TEST123");
  assert.equal(club.status, 200);
  assert.equal("playfund_plan" in club.body.club, false);

  db.athletes[0].payment_status = "plan_active";
  const athlete = await api("/athlete/ath_1");
  assert.equal(athlete.status, 200);
  assert.equal("plan" in athlete.body, false);

  await cron();
  assert.equal(stripeCalls.length, 0);
  assert.equal(emails.length, 0);

  const sweep = await api("/admin/run-plan-sweep", { method: "POST", signedIn: true });
  assert.equal(sweep.status, 200);
  assert.equal(sweep.body.ok, false);

  const list = await api("/admin/plans", { signedIn: true });
  assert.equal(list.status, 503);

  const clubs = await api("/admin/clubs", { signedIn: true });
  assert.equal(clubs.status, 200);
  assert.equal(clubs.body.clubs[0].playfund_plan_enabled, false);
});

test("the club's page is told about the plan only when it is on", async () => {
  reset();
  const on = await api("/club/TEST123");
  assert.deepEqual(on.body.club.playfund_plan, {
    enabled: true, max_amount_cents: 200000, payments: 4, spacing_days: 14, terms_version: PLAN_TERMS_VERSION
  });
  db.clubs[0].playfund_plan_enabled = false;
  const off = await api("/club/TEST123");
  assert.equal("playfund_plan" in off.body.club, false);
});

// --- Starting a plan ---------------------------------------------------------

test("every other reason a plan is refused", async () => {
  const cases = [
    ["the parent has not agreed", () => {}, { terms_version: PLAN_TERMS_VERSION }, 400, "consent_required"],
    ["agree is not exactly true", () => {}, { agree: "yes", terms_version: PLAN_TERMS_VERSION }, 400, "consent_required"],
    ["the terms agreed to are not the current ones", () => {}, { agree: true, terms_version: "2020-01-01" }, 409, "terms_changed"],
    ["no terms version", () => {}, { agree: true }, 409, "terms_changed"],
    ["the club's rate is not agreed", () => { db.clubs[0].fee_agreed_at = null; }, AGREE, 409, "club_not_ready"],
    ["the club has no account at the processor", () => { db.clubs[0].stripe_account_id = null; }, AGREE, 409, "club_not_ready"],
    ["the club's rate is below the floor", () => { db.clubs[0].fee_bps = 500; }, AGREE, 409, "club_not_ready"],
    ["the dues are above the largest plan", () => { db.teams[0].dues_cents = 200001; }, AGREE, 409, "plan_amount"],
    ["the dues are too small to split", () => { db.teams[0].dues_cents = 199; }, AGREE, 409, "plan_amount"],
    ["the athlete is not approved yet", () => { db.athletes[0].approval_status = "pending"; }, AGREE, 403, "athlete_pending"],
    ["the registration is already paid", () => { db.athletes[0].payment_status = "paid_full"; }, AGREE, 409, "already_paid"],
    ["there is no parent email", () => { db.athletes[0].parent_email = null; }, AGREE, 400, "email_required"],
    ["the athlete already has an active plan", () => { seedPlan(); }, AGREE, 409, "plan_exists"],
    ["the athlete already has a paused plan", () => { seedPlan({ status: "paused" }); }, AGREE, 409, "plan_exists"],
    ["the family has a paused plan for another child", () => {
      db.athletes.push({ id: "ath_2", name: "Sibling", team_id: "team_1", club_id: "club_1", parent_email: "PARENT@family.invalid" });
      seedPlan({ status: "paused", athlete: "ath_2", email: "PARENT@family.invalid" });
    }, AGREE, 409, "family_plan_paused"],
    ["the total outstanding would pass the ceiling", () => {
      // Three other families owe $1,500 each: $4,500 of the $5,000.
      for (const n of [1, 2, 3]) seedPlan({ athlete: `other_${n}`, email: `other${n}@family.invalid`, total: 200000 });
      db.teams[0].dues_cents = 66700;
    }, AGREE, 409, "plan_capacity"]
  ];
  for (const [what, arrange, body, status, reason] of cases) {
    reset();
    arrange();
    const plansBefore = db.payment_plans.length;
    const res = await startPlan(body);
    assert.equal(res.status, status, what);
    assert.equal(res.body.reason, reason, what);
    assert.ok(res.body.error, `${what}: a message a person can read`);
    assert.equal(db.payment_plans.length, plansBefore, `${what}: no plan stored`);
    assert.equal(stripeCalls.length, 0, `${what}: the processor is not asked`);
  }
});

test("a plan that takes the total exactly to the ceiling is allowed", async () => {
  reset();
  for (const n of [1, 2, 3]) seedPlan({ athlete: `other_${n}`, email: `other${n}@family.invalid`, total: 200000 });
  // $4,500 outstanding. $666.67 in four leaves three later payments of
  // $166.66: $499.98, under the $500 left. One more dollar on each is over.
  db.teams[0].dues_cents = 66667;
  assert.equal((await startPlan()).status, 200);
});

test("an email sent with the request is used only when the athlete has none", async () => {
  reset();
  db.athletes[0].parent_email = "";
  const { status } = await startPlan({ ...AGREE, parent_email: " typed@family.invalid " });
  assert.equal(status, 200);
  assert.equal(db.payment_plans[0].parent_email, "typed@family.invalid");

  reset();
  await startPlan({ ...AGREE, parent_email: "someone-else@family.invalid" });
  assert.equal(db.payment_plans[0].parent_email, "parent@family.invalid");

  reset();
  db.athletes[0].parent_email = null;
  const bad = await startPlan({ ...AGREE, parent_email: "not an address <b>" });
  assert.equal(bad.body.reason, "email_required");
});

test("starting a plan stores it as pending with its four payments and the consent", async () => {
  reset();
  const { status, body } = await startPlan();
  assert.equal(status, 200);
  assert.equal(body.client_secret, "cs_1_secret");
  assert.equal(body.checkout_session, "cs_1");
  assert.equal(db.payment_plans.length, 1);
  const plan = db.payment_plans[0];
  assert.deepEqual(
    { athlete_id: plan.athlete_id, club_id: plan.club_id, parent_email: plan.parent_email, total_cents: plan.total_cents, status: plan.status, terms_version: plan.terms_version, consented_at: plan.consented_at },
    { athlete_id: "ath_1", club_id: "club_1", parent_email: "parent@family.invalid", total_cents: 65001, status: "pending", terms_version: PLAN_TERMS_VERSION, consented_at: "2026-03-01T15:00:00.000Z" }
  );
  assert.deepEqual(
    db.plan_installments.map((i) => [i.plan_id, i.number, i.amount_cents, i.due_date, i.status]),
    [[plan.id, 1, 16251, "2026-03-01", "due"], [plan.id, 2, 16250, "2026-03-15", "due"], [plan.id, 3, 16250, "2026-03-29", "due"], [plan.id, 4, 16250, "2026-04-12", "due"]]
  );
  // The page gets the schedule, and nothing of the processor's.
  assert.deepEqual(body.plan, {
    status: "pending", total_cents: 65001, terms_version: PLAN_TERMS_VERSION,
    installments: [
      { number: 1, amount_cents: 16251, due_date: "2026-03-01", status: "due" },
      { number: 2, amount_cents: 16250, due_date: "2026-03-15", status: "due" },
      { number: 3, amount_cents: 16250, due_date: "2026-03-29", status: "due" },
      { number: 4, amount_cents: 16250, due_date: "2026-04-12", status: "due" }
    ]
  });
  // The athlete is not on a plan until the first payment succeeds.
  assert.equal(db.athletes[0].payment_status, "unpaid");
});

test("the plan's dates are US Eastern dates", async () => {
  // 02:00 UTC on March 2 is still the evening of March 1 in New York.
  reset({ now: "2026-03-02T02:00:00Z" });
  await startPlan();
  assert.deepEqual(db.plan_installments.map((i) => i.due_date), ["2026-03-01", "2026-03-15", "2026-03-29", "2026-04-12"]);
});

test("the first-payment checkout is exactly this", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  assert.equal(stripeCalls.length, 1);
  const call = stripeCalls[0];
  assert.equal(call.method, "POST");
  assert.equal(call.path, "/checkout/sessions");
  assert.deepEqual(call.params, {
    "mode": "payment",
    "ui_mode": "embedded_page",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][product_data][name]": "Test Athlete, 12U season dues, payment 1 of 4",
    "line_items[0][price_data][unit_amount]": "16251",
    "line_items[0][quantity]": "1",
    "customer_creation": "always",
    "payment_intent_data[setup_future_usage]": "off_session",
    // 10% of $162.51, the club's own rate.
    "payment_intent_data[application_fee_amount]": "1625",
    "payment_intent_data[transfer_data][destination]": "acct_club",
    "payment_intent_data[metadata][athlete_id]": "ath_1",
    "payment_intent_data[metadata][payment_choice]": "plan",
    "payment_intent_data[metadata][plan_id]": plan.id,
    "payment_intent_data[metadata][installment]": "1",
    "payment_intent_data[metadata][application_fee_cents]": "1625",
    "payment_intent_data[metadata][cashback_offer]": CASHBACK_OFFER_VERSION,
    "metadata[athlete_id]": "ath_1",
    "metadata[payment_choice]": "plan",
    "metadata[plan_id]": plan.id,
    "metadata[installment]": "1",
    "payment_method_configuration": "pmc_placeholder",
    "excluded_payment_method_types[0]": "us_bank_account",
    "custom_text[submit][message]": "This is payment 1 of 4. The other three payments of $162.50 each will be charged to this card automatically on Mar 15, 2026, Mar 29, 2026 and Apr 12, 2026.",
    // The page closes itself 31 minutes after 15:00 UTC on Mar 1, 2026.
    "expires_at": String(Date.UTC(2026, 2, 1, 15, 31) / 1000),
    "return_url": "https://app.invalid/app/?checkout=return&athlete=ath_1&session_id={CHECKOUT_SESSION_ID}"
  });
  assert.equal(Object.keys(call.headers).some((h) => h.toLowerCase() === "stripe-version"), false);
  assert.equal(Object.keys(call.headers).some((h) => h.toLowerCase() === "idempotency-key"), false);
});

test("the fee on the first payment follows the club's rate", async () => {
  reset();
  db.clubs[0].fee_bps = 800;
  await startPlan();
  assert.equal(stripeCalls[0].params["payment_intent_data[application_fee_amount]"], "1300");
});

test("asking again the same day uses the same plan, and an older unfinished one is closed", async () => {
  reset();
  await startPlan();
  await startPlan();
  assert.equal(db.payment_plans.length, 1);
  assert.equal(db.plan_installments.length, 4);
  assert.equal(sessions().length, 2);
  // The first page was closed before the second was opened, and the plan
  // keeps the page that is open now.
  assert.deepEqual(expired(), ["cs_1"]);
  assert.equal(installment(db.payment_plans[0], 1).checkout_session, "cs_2");

  setNow(morning("2026-03-02"));
  await startPlan();
  assert.deepEqual(db.payment_plans.map((p) => p.status), ["cancelled", "pending"]);
  assert.equal(installment(db.payment_plans[1], 1).due_date, "2026-03-02");
  // Cancelling the older plan closed its page too.
  assert.deepEqual(expired(), ["cs_1", "cs_2"]);
});

test("two requests for the same athlete at the same moment leave one plan", async () => {
  reset();
  const both = await Promise.all([startPlan(), startPlan()]);
  // The database allows one unfinished plan per athlete, so one of the two
  // is turned away and nothing of it is left behind.
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 502]);
  assert.deepEqual(db.payment_plans.map((p) => p.status), ["pending"]);
  assert.equal(db.plan_installments.length, 4);
  assert.equal(sessions().length, 1);
});

test("plans still in checkout count toward the ceiling for 35 minutes", async () => {
  const others = (minutesAgo) => {
    reset();
    // Four other families each started a $2,000 plan and have not paid the
    // first payment yet: $1,500 to come on each, $6,000 in all.
    for (const n of [1, 2, 3, 4]) {
      const plan = seedPlan({ athlete: `ath_p${n}`, email: `p${n}@family.invalid`, total: 200000, status: "pending", paid: 0 });
      plan.checkout_started_at = new Date(Date.now() - minutesAgo * 60000).toISOString();
    }
  };
  others(10);
  const held = await startPlan();
  assert.equal(held.status, 409);
  assert.equal(held.body.reason, "plan_capacity");
  assert.equal(sessions().length, 0);
  others(34);
  assert.equal((await startPlan()).body.reason, "plan_capacity");
  // Their pages have closed by now, so they no longer count.
  others(36);
  assert.equal((await startPlan()).status, 200);
});

test("a checkout the processor will not create leaves nothing charged and says so plainly", async () => {
  reset();
  stripeReply = () => ({ status: 400, data: { error: { type: "invalid_request_error", message: "placeholder processor detail" } } });
  const { status, text } = await startPlan();
  assert.equal(status, 502);
  assert.equal(text.includes("placeholder processor detail"), false);
});

// --- Payments arriving -------------------------------------------------------

test("payments one to four: active, active, active, then paid in full", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  const athlete = db.athletes[0];

  await webhook("payment_intent.succeeded", planPayment(plan, 1));
  assert.equal(plan.status, "active");
  assert.equal(plan.stripe_customer, "cus_parent");
  assert.equal(plan.stripe_payment_method, "pm_card");
  assert.equal(athlete.payment_status, "plan_active");
  assert.equal(athlete.payment_method, "card");
  assert.equal(installment(plan, 1).status, "paid");
  assert.equal(installment(plan, 1).stripe_payment_intent, "pi_1");
  assert.equal(db.payments.length, 1);
  assert.equal(db.payments[0].installment_number, 1);
  assert.equal(db.payments[0].amount_cents, 16251);
  // A receipt, and the schedule.
  assert.deepEqual(emails.map((m) => m.subject), ["PlayFund receipt: $162.51 for your payment plan with Test Club", "Your payment plan with Test Club is set up"]);
  assert.ok(emails[0].html.includes("This is payment 1 of 4 on your payment plan. The next payment, $162.50, is due on Mar 15, 2026."));
  assert.ok(!emails[0].html.includes("Nothing else is due"));

  for (const number of [2, 3]) {
    emails = [];
    await webhook("payment_intent.succeeded", planPayment(plan, number));
    assert.equal(plan.status, "active", `after payment ${number}`);
    assert.equal(athlete.payment_status, "plan_active", `after payment ${number}`);
    assert.equal(installment(plan, number).status, "paid");
    assert.equal(emails.length, 1, "a receipt only");
  }

  emails = [];
  await webhook("payment_intent.succeeded", planPayment(plan, 4));
  assert.equal(plan.status, "complete");
  assert.equal(athlete.payment_status, "paid_full");
  assert.deepEqual(db.payments.map((p) => p.installment_number), [1, 2, 3, 4]);
  assert.ok(emails[0].html.includes("This was the last of your 4 payments. Nothing else is due."));
});

test("the same event delivered twice is recorded once", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  const first = await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_same");
  const second = await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_same");
  assert.equal(first.body.duplicate, undefined);
  assert.equal(second.body.duplicate, true);
  assert.equal(db.payments.length, 1);
  assert.equal(emails.length, 2, "one receipt and one schedule, not two of each");
});

test("a failed payment delivered twice is recorded once", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const failed = planPayment(plan, 2, { id: "pi_declined", amount_received: 0, extra: { plan_attempt: "1" }, last_payment_error: { message: "Your card was declined." } });
  const first = await webhook("payment_intent.payment_failed", failed, "evt_failed");
  const second = await webhook("payment_intent.payment_failed", failed, "evt_failed");
  assert.equal(second.body.duplicate, true);
  assert.equal(first.body.duplicate, undefined);
  assert.equal(db.payments.length, 1);
  assert.deepEqual([db.payments[0].status, db.payments[0].installment_number], ["failed", 2]);
  assert.equal(emails.length, 0, "the daily run writes to the parent, not this");
});

test("a failed payment outside a plan is also recorded once", async () => {
  reset();
  const pi = { id: "pi_plain", amount: 65001, payment_method_types: ["card"], metadata: { athlete_id: "ath_1" } };
  await webhook("payment_intent.payment_failed", pi, "evt_plain");
  await webhook("payment_intent.payment_failed", pi, "evt_plain");
  assert.equal(db.payments.length, 1);
  assert.equal("installment_number" in db.payments[0], false);
});

test("an automatic charge that fails is recorded on the payment, and the parent is told once by the daily run", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  // The run made the attempt and never heard how it ended.
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", last_attempt_at: morning("2026-03-15") });
  held.payments.pi_declined = { id: "pi_declined", status: "requires_payment_method" };
  await webhook("payment_intent.payment_failed", planPayment(plan, 2, { id: "pi_declined", amount_received: 0, extra: { plan_attempt: "1" } }));
  assert.equal(installment(plan, 2).status, "failed_retrying");
  assert.equal(installment(plan, 2).attempt_state, "declined");
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_declined");
  assert.equal(installment(plan, 2).attempts, 1, "the run counted the attempt, the webhook does not count it again");
  assert.equal(plan.status, "active");
  assert.equal(emails.length, 0);
  // The run writes to the parent, once, and does not charge again that day.
  await cron();
  await cron();
  assert.deepEqual(emails.map((m) => m.subject), ["A payment didn't go through on your payment plan with Test Club"]);
  assert.equal(charges().length, 0);
});

test("a card declined while the parent is paying in checkout changes nothing on the plan", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  await webhook("payment_intent.payment_failed", planPayment(plan, 2, { amount_received: 0, extra: { plan_source: "link" } }));
  assert.equal(installment(plan, 2).status, "due");
  assert.equal(emails.length, 0);
  assert.equal(db.payments.length, 1);
});

test("a payment outside a plan behaves as it did", async () => {
  reset();
  const pay = (amount, type) => webhook("payment_intent.succeeded", {
    id: `pi_${type}_${amount}`, amount_received: amount, created: 1700000000, payment_method_types: [type], metadata: { athlete_id: "ath_1" }
  });
  await pay(65001, "card");
  assert.equal(db.athletes[0].payment_status, "paid_full");
  assert.equal("installment_number" in db.payments[0], false);

  reset();
  await pay(20000, "klarna");
  assert.equal(db.athletes[0].payment_status, "bnpl_active");
  await pay(45001, "klarna");
  assert.equal(db.athletes[0].payment_status, "bnpl_complete");

  // A card payment for less than the dues, outside a plan, is still
  // recorded the way it always was.
  reset();
  await pay(20000, "card");
  assert.equal(db.athletes[0].payment_status, "bnpl_active");

  // On an athlete with a plan it leaves the plan's status alone.
  reset();
  seedPlan();
  await pay(20000, "card");
  assert.equal(db.athletes[0].payment_status, "plan_active");
});

test("the athlete's page shows the plan and nothing of the processor's", async () => {
  reset();
  const plan = seedPlan({ paid: 2 });
  installment(plan, 1).stripe_payment_intent = "pi_secret_1";
  const { status, body, text } = await api("/athlete/ath_1");
  assert.equal(status, 200);
  assert.deepEqual(body.plan, {
    status: "active", total_cents: 65001, terms_version: PLAN_TERMS_VERSION,
    installments: [
      { number: 1, amount_cents: 16251, due_date: "2026-03-01", status: "paid" },
      { number: 2, amount_cents: 16250, due_date: "2026-03-15", status: "paid" },
      { number: 3, amount_cents: 16250, due_date: "2026-03-29", status: "due" },
      { number: 4, amount_cents: 16250, due_date: "2026-04-12", status: "due" }
    ]
  });
  for (const secret of ["cus_parent", "pm_card", "pi_secret_1"]) assert.equal(text.includes(secret), false, secret);
});

// --- The daily sweep ---------------------------------------------------------

test("two days before a charge the parent gets a reminder, once, with the card and both links", async () => {
  reset({ now: morning("2026-03-13") });
  const plan = seedPlan();
  await cron();
  await cron();
  assert.equal(emails.length, 1);
  const mail = emails[0];
  assert.equal(mail.subject, "Upcoming payment on your payment plan with Test Club");
  assert.deepEqual(mail.to, ["parent@family.invalid"]);
  assert.equal(mail.from, "Test Club via PlayFund <admin@playfundai.com>");
  assert.ok(mail.html.includes("$162.50 will be charged on Mar 15, 2026."));
  assert.ok(mail.html.includes("your Visa card ending in 4242"));
  assert.ok(mail.html.includes(`https://worker.invalid/plan/pay?p=${plan.id}&amp;i=2&amp;sig=${sign(`plan:${plan.id}:2`)}`));
  assert.ok(mail.html.includes(`https://worker.invalid/plan/card?p=${plan.id}&amp;sig=${sign(`plan:${plan.id}:card`)}`));
  assert.ok(installment(plan, 2).reminder_sent_at);
  assert.equal(charges().length, 0, "nothing is charged two days early");
  // The card is read for the email and not kept.
  assert.equal(JSON.stringify(db).includes("4242"), false);
});

test("on the due date the card on the plan is charged, exactly like this", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  await cron();
  assert.equal(charges().length, 1);
  const call = charges()[0];
  assert.deepEqual(call.params, {
    "amount": "16250",
    "currency": "usd",
    "customer": "cus_parent",
    "payment_method": "pm_card",
    "off_session": "true",
    "confirm": "true",
    "automatic_payment_methods[enabled]": "true",
    "automatic_payment_methods[allow_redirects]": "never",
    "application_fee_amount": "1625",
    "transfer_data[destination]": "acct_club",
    "metadata[athlete_id]": "ath_1",
    "metadata[payment_choice]": "plan",
    "metadata[plan_id]": plan.id,
    "metadata[installment]": "2",
    "metadata[plan_attempt]": "1",
    "metadata[application_fee_cents]": "1625",
    "metadata[cashback_offer]": CASHBACK_OFFER_VERSION
  });
  assert.equal(call.headers["Idempotency-Key"], `plan-${plan.id}-2-1`);
  assert.equal(Object.keys(call.headers).some((h) => h.toLowerCase() === "stripe-version"), false);
  assert.equal(installment(plan, 2).attempts, 1);
  // Marked paid at once, with the processor's reference. The webhook
  // records the payment and moves the plan on.
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_auto_1");
  assert.equal(db.payments.length, 0);
  assert.equal(emails.length, 0, "a charge that went through needs no email from the sweep");
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_auto_1", extra: { plan_attempt: "1" } }));
  assert.equal(db.payments.length, 1);
  assert.equal(plan.status, "active");
  assert.equal(installment(plan, 2).status, "paid");
});

test("the sweep is safe to run twice: no second charge", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  await cron();
  await cron();
  await api("/admin/run-plan-sweep", { method: "POST", signedIn: true });
  assert.equal(charges().length, 1);
  assert.equal(installment(plan, 2).attempts, 1);

  // And when the first run's charge failed, the second does not try again
  // the same day or write twice.
  reset({ now: morning("2026-03-15") });
  const second = seedPlan();
  stripeReply = declining;
  await cron();
  await cron();
  assert.equal(charges().length, 1);
  assert.equal(installment(second, 2).attempts, 1);
  assert.equal(emails.length, 1);
});

test("two runs at the same moment charge once", async () => {
  reset({ now: morning("2026-03-15") });
  seedPlan();
  await Promise.all([cron(), cron()]);
  assert.equal(charges().length, 1);
});

test("a failed charge: the parent is told, it is retried on day 3, 7, 10 and 14, and told once more on day 7", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const inst = installment(plan, 2);
  stripeReply = declining;

  await cron();
  assert.equal(inst.status, "failed_retrying");
  assert.equal(inst.attempts, 1);
  assert.equal(inst.attempt_state, "declined");
  assert.equal(inst.stripe_payment_intent, "pi_declined_1");
  assert.deepEqual(emails.map((m) => m.subject), ["A payment didn't go through on your payment plan with Test Club"]);
  assert.ok(emails[0].html.includes("didn&#39;t go through"));
  assert.ok(emails[0].html.includes(`/plan/pay?p=${plan.id}&amp;i=2&amp;sig=`));
  assert.ok(emails[0].html.includes("If it is still unpaid after Mar 29, 2026, the plan will be paused until it&#39;s paid."));

  // Day by day from the day after the due date to the last day of grace.
  const tried = {};
  const written = {};
  for (let day = 1; day <= 14; day++) {
    const date = `2026-03-${String(15 + day).padStart(2, "0")}`;
    const before = [charges().length, emails.length];
    setNow(morning(date));
    await cron();
    await cron();
    const second = charges().slice(before[0]).filter((c) => c.params["metadata[installment]"] === "2");
    if (second.length) tried[day] = second.length;
    if (emails.length > before[1]) written[day] = emails.slice(before[1]).map((m) => m.subject);
  }
  assert.deepEqual(tried, { 3: 1, 7: 1, 10: 1, 14: 1 });
  assert.deepEqual(written, {
    7: ["A payment didn't go through on your payment plan with Test Club"]
  });
  // Payment 3 was due on day 14 (Mar 29). It waits for payment 2: no
  // reminder on day 12, no charge on day 14.
  assert.deepEqual([installment(plan, 3).reminder_sent_at, installment(plan, 3).attempts, installment(plan, 3).status], [null, 0, "due"]);
  assert.equal(charges().filter((c) => c.params["metadata[installment]"] === "3").length, 0);
  assert.ok(emails[1].html.includes("still hasn&#39;t gone through"));
  assert.equal(inst.attempts, 5);
  assert.deepEqual(charges().map((c) => c.headers["Idempotency-Key"]).filter((k) => k.includes("-2-")), [1, 2, 3, 4, 5].map((n) => `plan-${plan.id}-2-${n}`));
  assert.equal(plan.status, "active", "not paused until the grace period is over");
});

test("a retry that goes through stops the retries and the emails", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  let declined = true;
  stripeReply = (call) => (declined ? declining(call) : processor(call));
  await cron();
  declined = false;
  setNow(morning("2026-03-22"));
  await cron();
  assert.equal(charges().length, 2);
  assert.equal(emails.length, 1, "no second email on day 7 when the retry that day went through");
  assert.equal(installment(plan, 2).status, "paid");
  setNow(morning("2026-03-25"));
  await cron();
  assert.equal(charges().length, 2);
});

test("still unpaid after the grace period: missed, paused, charges stop, one email", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  stripeReply = declining;
  await cron();
  Object.assign(installment(plan, 2), { attempts: 5, last_attempt_at: morning("2026-03-29"), failed_email_sent_at: morning("2026-03-15"), retry_email_sent_at: morning("2026-03-22") });
  emails = [];
  stripeCalls = [];

  // The last day of grace: nothing changes yet.
  setNow(morning("2026-03-29"));
  await cron();
  assert.equal(plan.status, "active");

  setNow(morning("2026-03-30"));
  await cron();
  await cron();
  assert.equal(installment(plan, 2).status, "missed");
  assert.equal(plan.status, "paused");
  assert.equal(db.athletes[0].payment_status, "plan_paused");
  assert.deepEqual(emails.map((m) => m.subject), ["Your payment plan with Test Club is paused"]);
  assert.ok(emails[0].html.includes("Payment 2 of 4, $162.50, was due on Mar 15, 2026"));
  assert.ok(emails[0].html.includes(`/plan/pay?p=${plan.id}&amp;i=2&amp;sig=`));
  assert.ok(plan.paused_email_sent_at);
  assert.ok(emails[0].html.includes("with the remaining payments two weeks apart from the day you pay"));

  // Payments 3 and 4 were never tried. However long the plan stays paused
  // they are not missed, charged or reminded, so a plan has one missed
  // payment at a time.
  for (const date of ["2026-04-01", "2026-04-12", "2026-04-13", "2026-06-01"]) {
    setNow(morning(date));
    await cron();
  }
  assert.equal(charges().length, 0);
  assert.deepEqual([3, 4].map((n) => [installment(plan, n).status, installment(plan, n).reminder_sent_at, installment(plan, n).attempts]), [["due", null, 0], ["due", null, 0]]);
  assert.equal(emails.length, 1, "the paused email goes once");
  // The club is owed for the one payment that was tried and missed.
  const owed = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.deepEqual(owed.body.installments.map((i) => i.number), [2]);
});

test("a paused plan picks up again when the missed payment is paid, with the rest two weeks apart from that day", async () => {
  reset({ now: morning("2026-04-02") });
  const plan = seedPlan({ status: "paused" });
  installment(plan, 2).status = "missed";
  plan.paused_email_sent_at = morning("2026-03-30");
  // Payment 3 came due on Mar 29, while the plan was paused, and had been
  // reminded before the pause.
  installment(plan, 3).reminder_sent_at = morning("2026-03-27");

  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_link", customer: "cus_new", payment_method: "pm_new", extra: { plan_source: "link" } }));
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(plan.status, "active");
  // The time the paused email went stays: it still counts toward the
  // limit on emails to the family.
  assert.equal(plan.paused_email_sent_at, morning("2026-03-30"));
  assert.equal(db.athletes[0].payment_status, "plan_active");
  assert.equal(plan.stripe_payment_method, "pm_new", "the card used at the link is the one charged from now on");
  assert.equal(plan.stripe_customer, "cus_new");
  // The two payments left are 14 and 28 days after the day it was paid.
  assert.deepEqual([installment(plan, 3).due_date, installment(plan, 4).due_date], ["2026-04-16", "2026-04-30"]);
  assert.deepEqual([installment(plan, 3).reminder_sent_at, installment(plan, 3).status, installment(plan, 3).attempt_state], [null, "due", null]);
  // The receipt gives the new dates.
  assert.equal(emails.length, 1);
  assert.ok(emails[0].html.includes("Your plan is running again. The remaining payments are now due on Apr 16, 2026 and Apr 30, 2026."));

  // Nothing is charged at once: payment 3 is not due for two weeks.
  await cron();
  assert.equal(charges().length, 0);
  setNow(morning("2026-04-14"));
  await cron();
  assert.deepEqual(parentEmails().map((m) => m.subject).slice(1), ["Upcoming payment on your payment plan with Test Club"]);
  setNow(morning("2026-04-16"));
  await cron();
  assert.equal(charges().length, 1);
  assert.equal(charges()[0].params["metadata[installment]"], "3");
  assert.equal(charges()[0].params.payment_method, "pm_new");
  assert.equal(charges()[0].params.customer, "cus_new");

  // If the plan pauses again, the parent is told again.
  Object.assign(installment(plan, 4), {
    status: "failed_retrying", attempts: 5, attempt_state: "declined", first_attempt_at: morning("2026-04-30"), last_attempt_at: morning("2026-05-14"),
    reminder_sent_at: morning("2026-04-28"), failed_email_sent_at: morning("2026-04-30"), retry_email_sent_at: morning("2026-05-07")
  });
  setNow(morning("2026-05-15"));
  await cron();
  assert.equal(plan.status, "paused");
  assert.equal(parentEmails().pop().subject, "Your payment plan with Test Club is paused");
  assert.equal(plan.paused_email_sent_at.slice(0, 10), "2026-05-15");
});

test("a plan with two missed payments stays paused until both are paid", async () => {
  reset({ now: morning("2026-04-20") });
  const plan = seedPlan({ status: "paused" });
  installment(plan, 2).status = "missed";
  installment(plan, 3).status = "missed";
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { extra: { plan_source: "link" } }));
  assert.equal(plan.status, "paused");
  assert.equal(db.athletes[0].payment_status, "plan_paused");
  await webhook("payment_intent.succeeded", planPayment(plan, 3, { extra: { plan_source: "link" } }));
  assert.equal(plan.status, "active");
});

test("outside the contact hours the sweep still charges, and the email waits", async () => {
  // 03:00 UTC is 11 p.m. the evening before in New York.
  reset({ now: "2026-03-16T03:00:00Z" });
  const plan = seedPlan();
  stripeReply = declining;
  await api("/admin/run-plan-sweep", { method: "POST", signedIn: true });
  assert.equal(charges().length, 1);
  assert.equal(emails.length, 0);
  assert.equal(installment(plan, 2).failed_email_sent_at, null);
  // The next morning's run sends it, and does not charge again.
  setNow(morning("2026-03-16"));
  await cron();
  assert.equal(emails.length, 1);
  assert.equal(charges().length, 1);
});

test("never more than two emails in seven days, and the charge waits for its reminder", async () => {
  reset({ now: morning("2026-03-27") });
  const plan = seedPlan({ paid: 2 });
  // The parent has had two emails this week, about payment 2 before it was paid.
  Object.assign(installment(plan, 2), { failed_email_sent_at: morning("2026-03-24"), retry_email_sent_at: morning("2026-03-25") });
  const dry = await api("/admin/run-plan-sweep?dry=1", { method: "POST", signedIn: true });
  assert.deepEqual(dry.body.actions.map((a) => [a.type, a.installment, a.email]), [["email_held", 3, "reminder"]]);
  await cron();
  assert.equal(emails.length, 0, "the reminder for payment 3 is held back");
  // Its date comes and it is not charged: there has been no reminder.
  setNow(morning("2026-03-29"));
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(emails.length, 0);
  // The week allows an email again on the 31st. The reminder goes then,
  // and says the charge will be two days later.
  setNow(morning("2026-03-31"));
  await cron();
  assert.deepEqual(emails.map((m) => m.subject), ["Upcoming payment on your payment plan with Test Club"]);
  assert.ok(emails[0].html.includes("$162.50 will be charged on Apr 2, 2026."));
  setNow(morning("2026-04-01"));
  await cron();
  assert.equal(charges().length, 0);
  setNow(morning("2026-04-02"));
  await cron();
  assert.equal(charges().filter((c) => c.params["metadata[installment]"] === "3").length, 1);
  // The date it was due is unchanged, and the days after a decline would
  // count from the day it was first tried.
  assert.equal(installment(plan, 3).due_date, "2026-03-29");
  assert.equal(installment(plan, 3).first_attempt_at, morning("2026-04-02").replace("Z", ".000Z"));
});

test("a card that cannot be charged at all is treated as a failed charge", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  plan.stripe_payment_method = null;
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(installment(plan, 2).status, "failed_retrying");
  assert.equal(emails.length, 1);
});

test("with nobody to send the reminder to, the payment is not charged and staff are told", async () => {
  // An address that bounced.
  reset({ now: morning("2026-03-13") });
  const plan = seedPlan();
  db.suppressed_emails.push({ email: "parent@family.invalid", reason: "bounced" });
  await cron();
  assert.equal(parentEmails().length, 0);
  assert.equal(installment(plan, 2).reminder_sent_at, null);
  for (const date of ["2026-03-15", "2026-03-16", "2026-03-20"]) {
    setNow(morning(date));
    await cron();
  }
  assert.equal(charges().length, 0);
  assert.equal(installment(plan, 2).attempts, 0);
  // One email to staff per run, naming the plan and the payment only.
  assert.equal(staffAlerts().length, 4);
  assert.equal(staffAlerts()[0].subject, "ACTION NEEDED: the payment plan run needs a look");
  assert.ok(staffAlerts()[0].html.includes(`Plan ${plan.id}, payment 2: No reminder can be sent to the address on this plan, so this payment is not being charged.`));
  assert.equal(staffAlerts()[0].html.includes("Test Athlete"), false);
  assert.equal(staffAlerts()[0].html.includes("parent@family.invalid"), false);

  // Email not set up at all: nothing is charged either.
  reset({ now: morning("2026-03-13") });
  seedPlan();
  for (const date of ["2026-03-13", "2026-03-15", "2026-03-17"]) {
    setNow(morning(date));
    const waiting = [];
    await worker.scheduled({ cron: "0 14-18 * * *" }, { ...ENV, RESEND_API_KEY: "" }, { waitUntil: (p) => waiting.push(p) });
    await Promise.all(waiting);
  }
  assert.equal(charges().length, 0);
  assert.equal(emails.length, 0);
});

test("a dry run reports what it would do and does none of it", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const before = JSON.stringify(db);
  const { status, body } = await api("/admin/run-plan-sweep?dry=1", { method: "POST", signedIn: true });
  assert.equal(status, 200);
  assert.equal(body.dry, true);
  assert.equal(body.today, "2026-03-15");
  assert.deepEqual(body.actions, [{ type: "charge", plan_id: plan.id, installment: 2, amount_cents: 16250, attempt: 1 }]);
  assert.equal(JSON.stringify(db), before);
  assert.equal(stripeCalls.length, 0);
  assert.equal(emails.length, 0);
});

test("the sweep leaves pending, complete and cancelled plans alone", async () => {
  reset({ now: morning("2026-03-15") });
  for (const status of ["pending", "complete", "cancelled"]) seedPlan({ status, athlete: `ath_${status}`, email: `${status}@family.invalid` });
  await cron();
  assert.equal(stripeCalls.length, 0);
  assert.equal(emails.length, 0);
});

// --- The links ---------------------------------------------------------------

test("a pay link with a bad signature is refused", async () => {
  reset();
  const plan = seedPlan();
  const good = sign(`plan:${plan.id}:2`);
  const attempts = [
    `/plan/pay?p=${plan.id}&i=2&sig=${"0".repeat(64)}`,
    `/plan/pay?p=${plan.id}&i=2&sig=${good.slice(0, 63)}`,
    `/plan/pay?p=${plan.id}&i=2&sig=`,
    `/plan/pay?p=${plan.id}&i=2`,
    // A signature for another payment, for the card link, or for another plan.
    `/plan/pay?p=${plan.id}&i=3&sig=${good}`,
    `/plan/pay?p=${plan.id}&i=2&sig=${sign(`plan:${plan.id}:card`)}`,
    `/plan/pay?p=other_plan&i=2&sig=${good}`,
    `/plan/pay?p=${plan.id}&i=9&sig=${good}`,
    // An unsubscribe signature for the same text without the prefix.
    `/plan/pay?p=${plan.id}&i=2&sig=${sign(`${plan.id}:2`)}`,
    `/plan/card?p=${plan.id}&sig=${good}`,
    `/plan/card/done?p=${plan.id}&sig=${good}&session_id=cs_placeholder`
  ];
  for (const path of attempts) {
    for (const method of ["GET", "POST"]) {
      const res = await api(path, { method });
      assert.ok(res.status === 403 || (method === "POST" && path.includes("/done") && res.status === 404), `${method} ${path}`);
      assert.equal(res.location, null, path);
    }
  }
  assert.equal(stripeCalls.length, 0);
});

test("with no signing secret set, no link opens", async () => {
  reset();
  const plan = seedPlan();
  const res = await worker.fetch(new Request(`https://worker.invalid/plan/pay?p=${plan.id}&i=2&sig=${createHmac("sha256", "").update(`plan:${plan.id}:2`).digest("hex")}`), { ...ENV, UNSUBSCRIBE_SECRET: "" });
  assert.equal(res.status, 403);
});

test("a good pay link sends the parent to the processor's page for that payment", async () => {
  reset();
  const plan = seedPlan();
  const res = await payLink(plan, 2);
  assert.equal(res.status, 303);
  assert.equal(res.location, "https://checkout.invalid/pay/cs_1");
  assert.equal(installment(plan, 2).checkout_session, "cs_1");
  assert.equal(sessions().length, 1);
  assert.deepEqual(sessions()[0].params, {
    "mode": "payment",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][product_data][name]": "Test Athlete, season dues, payment 2 of 4",
    "line_items[0][price_data][unit_amount]": "16250",
    "line_items[0][quantity]": "1",
    // A new parent record at the processor, never the one on the plan, so
    // the page cannot show the saved card to whoever holds the link.
    "customer_creation": "always",
    "payment_intent_data[setup_future_usage]": "off_session",
    "payment_intent_data[application_fee_amount]": "1625",
    "payment_intent_data[transfer_data][destination]": "acct_club",
    "payment_intent_data[metadata][athlete_id]": "ath_1",
    "payment_intent_data[metadata][payment_choice]": "plan",
    "payment_intent_data[metadata][plan_id]": plan.id,
    "payment_intent_data[metadata][installment]": "2",
    "payment_intent_data[metadata][plan_source]": "link",
    "payment_intent_data[metadata][application_fee_cents]": "1625",
    "payment_intent_data[metadata][cashback_offer]": CASHBACK_OFFER_VERSION,
    "metadata[athlete_id]": "ath_1",
    "metadata[payment_choice]": "plan",
    "metadata[plan_id]": plan.id,
    "metadata[installment]": "2",
    "metadata[plan_source]": "link",
    "payment_method_configuration": "pmc_placeholder",
    "excluded_payment_method_types[0]": "us_bank_account",
    "custom_text[submit][message]": "This card will also be used for the remaining payments on your plan.",
    "expires_at": String(Date.UTC(2026, 2, 1, 15, 31) / 1000),
    "success_url": "https://app.invalid/app/?code=TEST123&athlete=ath_1&plan=paid",
    "cancel_url": "https://app.invalid/app/?code=TEST123&athlete=ath_1&plan=cancelled"
  });
  assert.equal(JSON.stringify(sessions()[0].params).includes("cus_parent"), false);

  // When that payment succeeds, the card and the parent record it made are
  // the ones the plan charges from then on.
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_link", customer: "cus_from_link", payment_method: "pm_from_link", extra: { plan_source: "link" } }));
  assert.deepEqual([plan.stripe_customer, plan.stripe_payment_method], ["cus_from_link", "pm_from_link"]);
  assert.equal(installment(plan, 2).checkout_session, null);
});

test("after the club was sent its share of a missed payment, paying it names no club and takes no fee", async () => {
  reset({ now: morning("2026-04-02") });
  const plan = seedPlan({ status: "paused" });
  Object.assign(installment(plan, 2), { status: "missed", shortfall_sent_cents: 14625, shortfall_transfer_id: "tr_shortfall" });
  const res = await payLink(plan, 2);
  assert.equal(res.status, 303);
  const sent = sessions()[0].params;
  assert.equal(Object.keys(sent).some((k) => k.includes("transfer_data")), false);
  assert.equal(Object.keys(sent).some((k) => k.includes("application_fee")), false);
  assert.equal(Object.keys(sent).some((k) => k.includes("on_behalf_of")), false);
  assert.equal(sent["line_items[0][price_data][unit_amount]"], "16250");
  assert.equal(sent["payment_intent_data[setup_future_usage]"], "off_session");
  // A payment the club was not sent anything for still goes to the club.
  await payLink(plan, 3);
  assert.equal(sessions()[1].params["payment_intent_data[transfer_data][destination]"], "acct_club");
});

test("a pay link for a payment already made says so and charges nothing", async () => {
  reset();
  const plan = seedPlan();
  const res = await payLink(plan, 1);
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("Already paid"));
  assert.equal(stripeCalls.length, 0);
});

test("the card link opens the processor's page to save a card, and the new card is kept", async () => {
  reset();
  const plan = seedPlan();
  const sig = sign(`plan:${plan.id}:card`);
  const res = await cardLink(plan);
  assert.equal(res.status, 303);
  assert.deepEqual(sessions()[0].params, {
    "mode": "setup",
    "currency": "usd",
    "customer_creation": "always",
    "payment_method_configuration": "pmc_placeholder",
    "excluded_payment_method_types[0]": "us_bank_account",
    "setup_intent_data[metadata][athlete_id]": "ath_1",
    "setup_intent_data[metadata][payment_choice]": "plan",
    "setup_intent_data[metadata][plan_id]": plan.id,
    "metadata[athlete_id]": "ath_1",
    "metadata[payment_choice]": "plan",
    "metadata[plan_id]": plan.id,
    "custom_text[submit][message]": "This card will be used for the remaining payments on your plan.",
    "expires_at": String(Date.UTC(2026, 2, 1, 15, 31) / 1000),
    "success_url": `https://worker.invalid/plan/card/done?p=${plan.id}&sig=${sig}&session_id={CHECKOUT_SESSION_ID}`,
    "cancel_url": "https://app.invalid/app/?code=TEST123&athlete=ath_1&plan=cancelled"
  });

  assert.equal(JSON.stringify(sessions()[0].params).includes("cus_parent"), false, "the page is not handed the saved parent or card");

  const session = { id: "cs_done", mode: "setup", status: "complete", customer: "cus_new", metadata: { plan_id: plan.id }, setup_intent: { id: "seti_1", status: "succeeded", payment_method: "pm_new" } };
  stripeReply = (call) => (call.method === "GET" && call.path.startsWith("/checkout/sessions/cs_done") ? { data: session } : processor(call));
  const done = await api(`/plan/card/done?p=${plan.id}&sig=${sig}&session_id=cs_done`);
  assert.equal(done.status, 303);
  assert.equal(done.location, "https://app.invalid/app/?code=TEST123&athlete=ath_1&plan=card_saved");
  assert.deepEqual([plan.stripe_customer, plan.stripe_payment_method], ["cus_new", "pm_new"], "the new card and the record it belongs to are saved together");

  // A session that belongs to another plan saves nothing.
  session.metadata.plan_id = "another_plan";
  session.setup_intent.payment_method = "pm_wrong";
  const wrong = await api(`/plan/card/done?p=${plan.id}&sig=${sig}&session_id=cs_done`);
  assert.equal(wrong.status, 403);
  assert.equal(plan.stripe_payment_method, "pm_new");
});

test("a card saved at the processor is also kept when the processor says so itself", async () => {
  reset();
  const plan = seedPlan();
  await webhook("setup_intent.succeeded", { id: "seti_1", customer: "cus_parent", payment_method: "pm_from_event", metadata: { athlete_id: "ath_1", payment_choice: "plan", plan_id: plan.id } });
  assert.equal(plan.stripe_payment_method, "pm_from_event");
});

// --- Staff -------------------------------------------------------------------

test("the plan routes for staff are for PlayFund staff only", async () => {
  const routes = [
    ["GET", "/admin/plans"],
    ["GET", "/admin/clubs/club_1/plans"],
    ["GET", "/admin/clubs/club_1/shortfall"],
    ["POST", "/admin/clubs/club_1/shortfall/sent"],
    ["POST", "/admin/plans/plan_1/move-date"],
    ["POST", "/admin/plans/plan_1/resume-after-dispute"],
    ["POST", "/admin/run-plan-sweep"]
  ];
  for (const [method, path] of routes) {
    reset({ now: morning("2026-03-15") });
    seedPlan();
    role = "club_admin";
    const asClub = await api(path, { method, signedIn: true, body: method === "POST" ? {} : undefined });
    assert.equal(asClub.status, 403, `${method} ${path} as a club admin`);
    const signedOut = await api(path, { method, body: method === "POST" ? {} : undefined });
    assert.equal(signedOut.status, 401, `${method} ${path} signed out`);
    assert.equal(stripeCalls.length, 0);
  }
});

test("staff switch the plan on and off for a club", async () => {
  reset();
  db.clubs[0].playfund_plan_enabled = false;
  const on = await api("/admin/clubs/club_1", { method: "PATCH", signedIn: true, body: { playfund_plan_enabled: true } });
  assert.equal(on.status, 200);
  assert.equal(db.clubs[0].playfund_plan_enabled, true);
  assert.equal(db.clubs[0].fee_agreed_at, "2026-01-01T00:00:00Z", "the rate is not touched");
  const off = await api("/admin/clubs/club_1", { method: "PATCH", signedIn: true, body: { playfund_plan_enabled: false } });
  assert.equal(off.status, 200);
  assert.equal(db.clubs[0].playfund_plan_enabled, false);
  const bad = await api("/admin/clubs/club_1", { method: "PATCH", signedIn: true, body: { playfund_plan_enabled: "yes" } });
  assert.equal(bad.status, 400);
  role = "club_admin";
  const asClub = await api("/admin/clubs/club_1", { method: "PATCH", signedIn: true, body: { playfund_plan_enabled: true } });
  assert.equal(asClub.status, 403);
  assert.equal(db.clubs[0].playfund_plan_enabled, false);
});

test("staff see every plan, what is outstanding and the ceiling", async () => {
  reset();
  const one = seedPlan({ paid: 2 });
  db.athletes.push({ id: "ath_2", name: "Second Athlete", team_id: "team_1", club_id: "club_1", parent_email: "two@family.invalid" });
  seedPlan({ athlete: "ath_2", email: "two@family.invalid", total: 40000, status: "paused" });
  seedPlan({ athlete: "ath_3", email: "three@family.invalid", total: 40000, status: "pending", paid: 0 });
  const { status, body, text } = await api("/admin/plans", { signedIn: true });
  assert.equal(status, 200);
  assert.equal(body.plans.length, 3);
  // $325.00 left on the first, $300.00 on the second, nothing counted on a pending one.
  assert.equal(body.total_outstanding_cents, 32500 + 30000);
  assert.equal(body.ceiling_cents, 500000);
  const first = body.plans.find((p) => p.id === one.id);
  assert.equal(first.athlete_name, "Test Athlete");
  assert.equal(first.club_name, "Test Club");
  assert.equal(first.card_on_file, true);
  assert.equal(first.installments.length, 4);
  assert.deepEqual(first.installments.map((i) => i.status), ["paid", "paid", "due", "due"]);
  assert.equal(text.includes("cus_parent"), false);
  assert.equal(text.includes("pm_card"), false);

  const club = await api("/admin/clubs/club_1/plans", { signedIn: true });
  assert.equal(club.body.plans.length, 3);
  assert.equal(club.body.outstanding_cents, 62500);
  const other = await api("/admin/clubs/club_2/plans", { signedIn: true });
  assert.deepEqual(other.body, { plans: [], limit: 50, offset: 0, more: false, outstanding_cents: 0 });
});

test("staff can move one payment's date later, once per plan, and the amount stays", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  const third = installment(plan, 3);
  third.reminder_sent_at = morning("2026-03-09");
  const move = (body) => api(`/admin/plans/${plan.id}/move-date`, { method: "POST", signedIn: true, body });

  const tooFar = await move({ installment_id: third.id, due_date: "2026-04-13" });
  assert.equal(tooFar.status, 409);
  const earlier = await move({ installment_id: third.id, due_date: "2026-03-20" });
  assert.equal(earlier.status, 409);
  const paid = await move({ installment_id: installment(plan, 1).id, due_date: "2026-03-05" });
  assert.equal(paid.status, 409);
  const notThisPlan = await move({ installment_id: "inst_elsewhere", due_date: "2026-04-05" });
  assert.equal(notThisPlan.status, 409);
  assert.equal(third.due_date, "2026-03-29");
  assert.equal(plan.date_moved_at, null);

  const moved = await move({ installment_id: third.id, due_date: "2026-04-05" });
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.body, { moved: true, installment_id: third.id, number: 3, due_date: "2026-04-05", amount_cents: 16250 });
  assert.equal(third.due_date, "2026-04-05");
  assert.equal(third.amount_cents, 16250);
  assert.equal(third.reminder_sent_at, null, "the reminder goes again before the new date");
  assert.ok(plan.date_moved_at);

  const again = await move({ installment_id: installment(plan, 4).id, due_date: "2026-04-20" });
  assert.equal(again.status, 409);
  assert.equal(installment(plan, 4).due_date, "2026-04-12");

  // The moved payment is charged on its new date and not before.
  installment(plan, 2).status = "paid";
  setNow(morning("2026-03-29"));
  await cron();
  assert.equal(charges().filter((c) => c.params["metadata[installment]"] === "3").length, 0);
  // The reminder for the new date goes two days before it.
  setNow(morning("2026-04-03"));
  await cron();
  assert.ok(emails[emails.length - 1].html.includes("will be charged on Apr 5, 2026."));
  setNow(morning("2026-04-05"));
  await cron();
  assert.equal(charges().filter((c) => c.params["metadata[installment]"] === "3").length, 1);
});

test("what a club is owed for missed payments: its share, what was sent, and the cap", async () => {
  reset({ now: morning("2026-04-20") });
  const plan = seedPlan({ status: "paused" });
  installment(plan, 2).status = "missed";
  installment(plan, 3).status = "missed";
  const { status, body } = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.equal(status, 200);
  assert.equal(body.cap_cents, 250000);
  assert.equal(body.sent_cents, 0);
  // Two payments of $162.50 at 10%: $146.25 each.
  assert.equal(body.left_cents, 29250);
  assert.equal(body.capped, false);
  assert.deepEqual(body.installments.map((i) => [i.number, i.amount_cents, i.club_share_cents, i.left_cents, i.athlete_name]), [
    [2, 16250, 14625, 14625, "Test Athlete"],
    [3, 16250, 14625, 14625, "Test Athlete"]
  ]);

  // Sent for one of them.
  installment(plan, 2).shortfall_sent_cents = 14625;
  const after = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.deepEqual([after.body.sent_cents, after.body.left_cents], [14625, 14625]);

  // Close to the cap, what is left stops at it.
  db.athletes.push({ id: "ath_9", name: "Earlier Athlete", team_id: "team_1", club_id: "club_1", parent_email: "nine@family.invalid" });
  const earlier = seedPlan({ athlete: "ath_9", email: "nine@family.invalid", total: 200000, status: "complete", paid: 4 });
  installment(earlier, 2).shortfall_sent_cents = 230000;
  const capped = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.deepEqual([capped.body.sent_cents, capped.body.left_cents, capped.body.capped], [244625, 5375, true]);
});

test("marking a shortfall sent checks the transfer, records it and labels it, and moves no money", async () => {
  const arrange = () => {
    reset({ now: morning("2026-04-20") });
    const plan = seedPlan({ status: "paused" });
    installment(plan, 2).status = "missed";
    return plan;
  };
  const transfer = { id: "tr_shortfall", amount: 14625, destination: "acct_club", metadata: {} };
  const withTransfer = (t) => (call) => {
    if (call.path === "/transfers/tr_shortfall") return call.method === "GET" && !t ? { status: 404, data: { error: {} } } : { data: t || {} };
    return processor(call);
  };
  const mark = (plan, body) => api("/admin/clubs/club_1/shortfall/sent", {
    method: "POST", signedIn: true, body: { installment_id: installment(plan, 2).id, amount_cents: 14625, reference: "tr_shortfall", ...body }
  });

  let plan = arrange();
  stripeReply = withTransfer(transfer);
  const ok = await mark(plan, {});
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { marked: true, installment_id: installment(plan, 2).id, amount_cents: 14625 });
  assert.equal(installment(plan, 2).shortfall_sent_cents, 14625);
  assert.equal(installment(plan, 2).shortfall_transfer_id, "tr_shortfall");
  const label = stripeCalls.find((c) => c.method === "POST");
  assert.equal(label.path, "/transfers/tr_shortfall");
  assert.deepEqual(label.params, {
    [`metadata[${PLAN_SHORTFALL_LABEL}]`]: installment(plan, 2).id,
    [`metadata[${PLAN_SHORTFALL_LABEL}_marked]`]: "2026-04-20"
  });
  // Reads and one label. Nothing that creates a transfer, a refund or a charge.
  assert.deepEqual(stripeCalls.map((c) => `${c.method} ${c.path}`), ["GET /transfers/tr_shortfall", "POST /transfers/tr_shortfall"]);
  // A second time is refused.
  const twice = await mark(plan, {});
  assert.equal(twice.status, 409);

  const refusals = [
    ["a reference that is not a transfer", {}, { reference: "re_refund_1" }, 400],
    ["no reference", {}, { reference: "" }, 400],
    ["an amount that is not whole cents", {}, { amount_cents: 146.25 }, 400],
    ["a transfer the processor does not have", null, {}, 404],
    ["a transfer to another club", { ...transfer, destination: "acct_other" }, {}, 400],
    ["a family's payment reaching the club", { ...transfer, source_transaction: "ch_1" }, {}, 400],
    ["a reversed transfer", { ...transfer, reversed: true }, {}, 400],
    ["a transfer already labelled as a shortfall", { ...transfer, metadata: { [PLAN_SHORTFALL_LABEL]: "inst_x" } }, {}, 409],
    ["a transfer already labelled as a club's bonus", { ...transfer, metadata: { playfund_cashback: "club" } }, {}, 409],
    ["a transfer for a different amount", { ...transfer, amount: 14000 }, {}, 400],
    ["a transfer reversed in part", { ...transfer, amount_reversed: 100 }, {}, 400],
    ["more than the club's share", { ...transfer, amount: 16250 }, { amount_cents: 16250 }, 400],
    ["less than the club's share", { ...transfer, amount: 10000 }, { amount_cents: 10000 }, 400],
    ["a payment that is not missed", transfer, { installment_id: "nonsense" }, 404]
  ];
  for (const [what, t, body, status] of refusals) {
    plan = arrange();
    stripeReply = withTransfer(t);
    const res = await mark(plan, body);
    assert.equal(res.status, status, what);
    assert.equal(installment(plan, 2).shortfall_sent_cents, 0, what);
    assert.equal(stripeCalls.filter((c) => c.method === "POST").length, 0, `${what}: nothing is labelled`);
  }

  // When the cap cuts the share short, the amount left under the cap is
  // what is owed, and only that amount can be recorded.
  plan = arrange();
  db.athletes.push({ id: "ath_9", name: "Earlier Athlete", team_id: "team_1", club_id: "club_1", parent_email: "nine@family.invalid" });
  const earlier = seedPlan({ athlete: "ath_9", email: "nine@family.invalid", total: 200000, status: "complete", paid: 4 });
  installment(earlier, 2).shortfall_sent_cents = 240000;
  stripeReply = withTransfer(transfer);
  assert.equal((await mark(plan, {})).status, 400, "the full share is more than the cap leaves");
  stripeReply = withTransfer({ ...transfer, amount: 10000 });
  const part = await mark(plan, { amount_cents: 10000 });
  assert.equal(part.status, 200);
  assert.equal(installment(plan, 2).shortfall_sent_cents, 10000);

  // If the label is refused, the record is taken back.
  plan = arrange();
  stripeReply = (call) => (call.method === "POST" ? { status: 500, data: { error: {} } } : withTransfer(transfer)(call));
  const unlabelled = await mark(plan, {});
  assert.equal(unlabelled.status, 502);
  assert.equal(installment(plan, 2).shortfall_sent_cents, 0);
  assert.equal(installment(plan, 2).shortfall_transfer_id, null);
});

test("no plan route ever creates a transfer or a refund", async () => {
  // Every processor call made across a plan's whole life, from this file's
  // heaviest path: start, pay, fail, retry, pause, pay by link.
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  payPage("cs_1", "pi_1");
  await webhook("payment_intent.succeeded", planPayment(plan, 1));
  stripeReply = declining;
  for (let day = 13; day <= 30; day++) {
    setNow(morning(`2026-03-${String(day).padStart(2, "0")}`));
    await cron();
  }
  await payLink(plan, 2);
  const made = new Set(stripeCalls.filter((c) => c.method === "POST").map((c) => c.path));
  assert.deepEqual([...made].sort(), ["/checkout/sessions", "/payment_intents"]);
  for (const call of stripeCalls) {
    assert.equal(Object.keys(call.headers).some((h) => h.toLowerCase() === "stripe-version"), false);
    assert.equal(Object.keys(call.params || {}).some((k) => k.startsWith("payment_method_types")), false);
  }
});

// --- One payment is never taken twice ------------------------------------------

const checkout = (athlete = "ath_1", body = { payment_choice: "card" }) => api(`/athlete/${athlete}/checkout`, { method: "POST", body });
// An ordinary payment, outside a plan, as the processor reports it.
const plainPayment = (amount, fields = {}) => ({
  id: "pi_plain", amount, amount_received: amount, created: 1700000000, payment_method_types: ["card"], metadata: { athlete_id: "ath_1" }, ...fields
});

test("the ordinary checkout is refused while a plan is active or paused", async () => {
  for (const status of ["active", "paused"]) {
    reset();
    seedPlan({ status });
    for (const payment_choice of ["card", "bank", "klarna"]) {
      const res = await checkout("ath_1", { payment_choice });
      assert.equal(res.status, 409, `${status} ${payment_choice}`);
      assert.equal(res.body.reason, "plan_running");
    }
    assert.equal(stripeCalls.length, 0);
  }
});

test("with the plan tables missing, the ordinary checkout sends exactly what it always sent", async () => {
  reset();
  const usual = await checkout();
  assert.equal(usual.status, 200);
  const sent = sessions()[0].params;

  // The same athlete, marked as on a plan, with no plan tables to read.
  reset();
  migrationMissing = true;
  db.athletes[0].payment_status = "plan_active";
  const res = await checkout();
  assert.equal(res.status, 200);
  assert.deepEqual(sessions()[0].params, sent);
  assert.equal(stripeCalls.length, 1);

  // And with the tables there but no plan running, the same again.
  reset();
  db.athletes[0].payment_status = "plan_active";
  assert.equal((await checkout()).status, 200);
  assert.deepEqual(sessions()[0].params, sent);
});

test("paying the registration another way stops the plan, and nothing more is charged", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  // The parent had a pay link open for payment 2.
  await payLink(plan, 2);
  db.payments.push({ id: "pay_1", athlete_id: "ath_1", amount_cents: 16251, status: "succeeded", stripe_payment_intent: "pi_1" });
  // The rest arrives outside the plan and brings the athlete to paid in full.
  await webhook("payment_intent.succeeded", plainPayment(48750));
  assert.equal(db.athletes[0].payment_status, "paid_full");
  assert.equal(plan.status, "cancelled");
  assert.deepEqual(expired(), ["cs_1"], "the open pay page is closed");
  for (const date of ["2026-03-13", "2026-03-15", "2026-03-29", "2026-04-12"]) {
    setNow(morning(date));
    await cron();
  }
  assert.equal(charges().length, 0);
  assert.deepEqual(parentEmails().map((m) => m.subject), ["Receipt: $487.5 for Test Athlete at Test Club"]);
  // The plan had a payment on it, so the family may have paid more than
  // the dues. Staff are told, once, with ids and amounts and no names.
  assert.deepEqual(staffAlerts().map((m) => m.subject), ["ACTION NEEDED: a plan with payments on it was cancelled because the registration was paid another way"]);
  assert.ok(staffAlerts()[0].html.includes(`Plan: ${plan.id}`));
  assert.ok(staffAlerts()[0].html.includes("Paid on the plan: $162.51 in 1 payment"));
  assert.equal(staffAlerts()[0].html.includes("Test Athlete"), false);
});

test("the daily run stops a plan whose athlete is paid in full or paying in installments, and charges nothing", async () => {
  for (const status of ["paid_full", "bnpl_active", "bnpl_complete"]) {
    reset({ now: morning("2026-03-15") });
    const plan = seedPlan();
    await payLink(plan, 2);
    db.athletes[0].payment_status = status;
    await cron();
    assert.equal(plan.status, "cancelled", status);
    assert.equal(charges().length, 0, status);
    assert.equal(parentEmails().length, 0, status);
    assert.equal(staffAlerts().length, 1, `${status}: the plan had a payment on it`);
    assert.deepEqual(expired(), ["cs_1"], status);
    assert.equal(db.athletes[0].payment_status, status, "the athlete's status is left as it is");
    assert.equal(installment(plan, 2).status, "due");
  }
});

test("an athlete who is paid in full never goes back to a plan status", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  db.athletes[0].payment_status = "paid_full";
  await webhook("payment_intent.succeeded", planPayment(plan, 2));
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(db.athletes[0].payment_status, "paid_full");
  // A partial payment outside the plan does not move it back either.
  await webhook("payment_intent.succeeded", plainPayment(100, { id: "pi_small" }));
  assert.equal(db.athletes[0].payment_status, "paid_full");
});

test("a plan payment that cannot be written down in full is answered with an error, and the next delivery finishes it", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  const stages = [
    ["the payment row", (table, method) => table === "payments" && method === "POST"],
    ["the installment", (table, method, sent) => table === "plan_installments" && method === "PATCH" && sent.status === "paid"],
    ["the plan", (table, method, sent) => table === "payment_plans" && method === "PATCH" && sent.status === "active"],
    ["the athlete", (table, method, sent) => table === "athletes" && method === "PATCH" && sent.payment_status === "plan_active"],
    ["reading the plan", (table, method) => table === "payment_plans" && method === "GET"]
  ];
  for (const [what, fails] of stages) {
    dbFails = fails;
    const res = await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_first");
    assert.equal(res.status, 500, what);
    assert.equal(emails.length, 0, `${what}: no receipt for a payment not yet fully recorded`);
  }
  // Each failed delivery left part of it written. The next one finishes
  // the rest, although the payment row is already there.
  dbFails = null;
  assert.equal(db.payments.length, 1);
  assert.equal(installment(plan, 1).status, "paid");
  assert.equal(db.athletes[0].payment_status, "unpaid");
  const res = await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_first");
  assert.equal(res.status, 200);
  assert.equal(plan.status, "active");
  assert.equal(db.athletes[0].payment_status, "plan_active");
  assert.equal(db.payments.length, 1);
  assert.deepEqual(emails.map((m) => m.subject), ["PlayFund receipt: $162.51 for your payment plan with Test Club", "Your payment plan with Test Club is set up"]);
  // And once more changes nothing and sends nothing.
  const again = await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_first");
  assert.equal(again.body.duplicate, true);
  assert.equal(emails.length, 2);
});

test("a charge that went through but was never written down is found at the processor, not made again", async () => {
  reset({ now: morning("2026-03-16") });
  const plan = seedPlan();
  // Yesterday's run charged payment 2 and the answer was lost. The
  // processor took the payment.
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", last_attempt_at: morning("2026-03-15"), stripe_payment_intent: "pi_lost" });
  held.payments.pi_lost = { id: "pi_lost", status: "succeeded" };
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_lost");
  assert.deepEqual(db.payments.map((p) => [p.stripe_payment_intent, p.amount_cents, p.installment_number, p.status]), [["pi_lost", 16250, 2, "succeeded"]]);

  // The processor's own message arrives late. One row, and the receipt.
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_lost" }));
  assert.equal(db.payments.length, 1);
  assert.ok(db.payments[0].stripe_event_id);
  assert.deepEqual(emails.map((m) => m.subject), ["PlayFund receipt: $162.50 for your payment plan with Test Club"]);
});

test("a charge whose reference never came back is looked for at the processor before anything is charged", async () => {
  reset({ now: morning("2026-03-16") });
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", last_attempt_at: morning("2026-03-15") });
  held.payments.pi_unseen = { id: "pi_unseen", status: "succeeded", metadata: { plan_id: plan.id, installment: "2" } };
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_unseen");
  const search = stripeCalls.find((c) => c.path.startsWith("/payment_intents/search"));
  assert.equal(new URLSearchParams(search.path.split("?")[1]).get("query"), `metadata['plan_id']:'${plan.id}' AND metadata['installment']:'2' AND status:'succeeded'`);
});

test("an attempt with no outcome on record is made again with the same idempotency key, and uses no retry day", async () => {
  reset({ now: morning("2026-03-16") });
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", last_attempt_at: morning("2026-03-15") });
  // The processor has no payment for it.
  await cron();
  await cron();
  assert.equal(charges().length, 1);
  assert.equal(charges()[0].headers["Idempotency-Key"], `plan-${plan.id}-2-1`);
  assert.equal(charges()[0].params["metadata[plan_attempt]"], "1");
  assert.equal(installment(plan, 2).attempts, 1);
  assert.equal(installment(plan, 2).status, "paid");
});

test("when the processor cannot say what happened to a payment, nothing is charged and it is not marked missed", async () => {
  reset({ now: morning("2026-03-16") });
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", last_attempt_at: morning("2026-03-15"), stripe_payment_intent: "pi_lost" });
  stripeReply = (call) => (call.method === "GET" && call.path.startsWith("/payment_intents") ? { status: 500, data: { error: { type: "api_error" } } } : processor(call));
  const run = await api("/admin/run-plan-sweep", { method: "POST", signedIn: true });
  assert.equal(charges().length, 0);
  assert.equal(run.body.errors.length, 1);
  assert.equal(installment(plan, 2).status, "due");
  // Past the grace period it is still not missed while its outcome is unknown.
  Object.assign(installment(plan, 2), { status: "failed_retrying", attempt_state: "declined", failed_email_sent_at: morning("2026-03-16"), retry_email_sent_at: morning("2026-03-22") });
  setNow(morning("2026-03-30"));
  await cron();
  assert.equal(installment(plan, 2).status, "failed_retrying");
  assert.equal(plan.status, "active");
  assert.equal(parentEmails().length, 0);
});

test("the first payment is never charged by the daily run", async () => {
  reset({ now: morning("2026-03-20") });
  // A plan that is active with its first payment somehow unpaid.
  const plan = seedPlan({ paid: 0 });
  installment(plan, 2).status = "paid";
  installment(plan, 3).status = "paid";
  installment(plan, 4).status = "paid";
  for (const state of [null, "open", "error"]) {
    Object.assign(installment(plan, 1), { attempt_state: state, attempts: state ? 1 : 0, last_attempt_at: state ? morning("2026-03-01") : null });
    await cron();
  }
  assert.equal(charges().length, 0);
  assert.equal(parentEmails().length, 0);
});

test("a pay page still open is closed before the daily run charges that payment", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  await payLink(plan, 2);
  stripeCalls = [];
  await cron();
  const order = stripeCalls.map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(order.slice(0, 3), ["GET /checkout/sessions/cs_1", "POST /checkout/sessions/cs_1/expire", "POST /payment_intents"]);
  assert.equal(held.sessions.cs_1.status, "expired");
  assert.equal(installment(plan, 2).checkout_session, null);
  assert.equal(installment(plan, 2).status, "paid");
});

test("a pay page the parent has just paid on is not charged again by the daily run", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  await payLink(plan, 2);
  payPage("cs_1", "pi_page");
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(expired().length, 0);
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_page");
});

test("a pay page that cannot be closed means no charge that day", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  await payLink(plan, 2);
  stripeReply = (call) => (call.path.endsWith("/expire") ? { status: 500, data: { error: { type: "api_error" } } } : processor(call));
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(installment(plan, 2).attempts, 0);
  assert.equal(installment(plan, 2).checkout_session, "cs_1");
});

test("opening a pay link again closes the page opened before", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  await payLink(plan, 2);
  const second = await payLink(plan, 2);
  assert.equal(second.location, "https://checkout.invalid/pay/cs_2");
  assert.deepEqual(expired(), ["cs_1"]);
  assert.equal(installment(plan, 2).checkout_session, "cs_2");
  // If the first page was paid in the meantime, no new page is opened.
  payPage("cs_2", "pi_page");
  const third = await payLink(plan, 2);
  assert.equal(third.status, 200);
  assert.ok(third.text.includes("Already paid"));
  assert.equal(sessions().length, 2);
});

test("a pay link opens nothing while an automatic charge for that payment is under way", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", last_attempt_at: morning("2026-03-15") });
  const res = await payLink(plan, 2);
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("Payment in progress"));
  assert.equal(stripeCalls.length, 0);
});

test("a payment taken twice is recorded, sends no receipt, and staff are told to refund it", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_first" }));
  emails = [];
  const res = await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_second" }), "evt_second");
  assert.equal(res.status, 200);
  assert.equal(res.body.plan, "duplicate");
  // On record, and not counted toward the plan.
  assert.deepEqual(db.payments.map((p) => p.stripe_payment_intent), ["pi_first", "pi_second"]);
  assert.ok(db.payments[1].notes.includes("Not counted toward the plan"));
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_first");
  assert.equal(installment(plan, 3).status, "due");
  assert.equal(parentEmails().length, 0, "no receipt");
  assert.equal(staffAlerts().length, 1);
  assert.equal(staffAlerts()[0].subject, "ACTION NEEDED: a plan payment was taken twice and needs a refund");
  // Ids and amounts only. The athlete is not named.
  assert.ok(staffAlerts()[0].html.includes("Athlete id: ath_1"));
  assert.equal(staffAlerts()[0].html.includes("Test Athlete"), false);
  assert.deepEqual(staffAlerts()[0].to, ["admin@playfundai.com"]);
  assert.ok(staffAlerts()[0].html.includes("pi_second"));
  // Delivered again: no second alert, and nothing is refunded by code.
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_second" }), "evt_second");
  assert.equal(staffAlerts().length, 1);
  assert.equal(db.payments.length, 2);
  assert.equal(stripeCalls.some((c) => c.path.includes("refund")), false);
});

test("a plan payment that names another athlete, or the wrong amount, is recorded and not counted", async () => {
  const cases = [
    ["another athlete", (pi) => { pi.metadata.athlete_id = "ath_2"; }, "ACTION NEEDED: a plan payment does not match its plan"],
    ["the wrong amount", (pi) => { pi.amount_received = 100; }, "ACTION NEEDED: a plan payment is for the wrong amount"],
    ["a plan that does not exist", (pi) => { pi.metadata.plan_id = "plan_nowhere"; }, "ACTION NEEDED: a payment names a plan that does not exist"]
  ];
  for (const [what, change, subject] of cases) {
    reset({ now: morning("2026-03-15") });
    db.athletes.push({ id: "ath_2", name: "Other Athlete", team_id: "team_1", club_id: "club_1", payment_status: "unpaid", parent_email: "two@family.invalid" });
    const plan = seedPlan();
    const pi = planPayment(plan, 2);
    change(pi);
    const res = await webhook("payment_intent.succeeded", pi);
    assert.equal(res.status, 200, what);
    assert.equal(res.body.plan, "mismatch", what);
    assert.equal(installment(plan, 2).status, "due", what);
    assert.equal(db.payments.length, 1, what);
    assert.equal(db.athletes[1].payment_status, "unpaid", what);
    assert.equal(parentEmails().length, 0, what);
    assert.deepEqual(staffAlerts().map((m) => m.subject), [subject], what);
  }
});

// --- A charge that could not be made --------------------------------------------

test("only a declined card is a failed payment: any other error tells the family nothing and is made again the next day", async () => {
  const troubles = [
    ["the processor answers with an error of its own", () => ({ status: 500, data: { error: { type: "api_error" } } })],
    ["the processor refuses the request", () => ({ status: 400, data: { error: { type: "invalid_request_error", code: "parameter_invalid" } } })],
    ["the processor is rate limiting", () => ({ status: 429, data: { error: { type: "rate_limit_error" } } })],
    ["the processor cannot be reached", () => { throw new Error("network down"); }]
  ];
  for (const [what, answer] of troubles) {
    reset({ now: morning("2026-03-15") });
    const plan = seedPlan();
    const inst = installment(plan, 2);
    let broken = true;
    stripeReply = (call) => (broken && call.method === "POST" && call.path === "/payment_intents" ? answer() : processor(call));
    await cron();
    await cron();
    assert.equal(charges().length, 1, what);
    assert.deepEqual([inst.status, inst.attempts, inst.attempt_state], ["due", 1, "error"], what);
    assert.ok(inst.last_error, what);
    assert.equal(parentEmails().length, 0, `${what}: the family is not written to`);
    // Still broken the next day: the same attempt, the same key.
    setNow(morning("2026-03-16"));
    await cron();
    assert.equal(inst.attempts, 1, what);
    assert.equal(parentEmails().length, 0, what);
    // Working again the day after: the same attempt goes through.
    broken = false;
    setNow(morning("2026-03-17"));
    await cron();
    assert.deepEqual(charges().map((c) => c.headers["Idempotency-Key"]), [1, 2, 3].map(() => `plan-${plan.id}-2-1`), what);
    assert.deepEqual([inst.status, inst.attempts], ["paid", 1], what);
    assert.equal(parentEmails().length, 0, what);
  }
});

test("a payment is marked missed only when the database says it was", async () => {
  reset({ now: morning("2026-03-30") });
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { status: "failed_retrying", attempts: 5, attempt_state: "declined", last_attempt_at: morning("2026-03-29"), failed_email_sent_at: morning("2026-03-15"), retry_email_sent_at: morning("2026-03-22") });
  Object.assign(installment(plan, 3), { status: "paid" });
  dbFails = (table, method, sent) => table === "plan_installments" && method === "PATCH" && sent.status === "missed";
  const run = await api("/admin/run-plan-sweep", { method: "POST", signedIn: true });
  assert.equal(installment(plan, 2).status, "failed_retrying");
  assert.equal(plan.status, "active", "not paused on a write that did not happen");
  assert.equal(db.athletes[0].payment_status, "plan_active");
  assert.equal(emails.length, 0, "and the parent is not told it is paused");
  assert.equal(run.body.actions.some((a) => a.type === "mark_missed" || a.type === "pause_plan"), false);
  // The next run, with the database working, does it.
  dbFails = null;
  await cron();
  assert.equal(installment(plan, 2).status, "missed");
  assert.equal(plan.status, "paused");
});

// --- Cancelling ----------------------------------------------------------------

test("staff can cancel a plan: nothing more is charged, open pages close, money paid stays", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan({ paid: 2 });
  await payLink(plan, 3);
  role = "club_admin";
  assert.equal((await api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true })).status, 403);
  role = "playfund_admin";
  const res = await api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true });
  assert.equal(res.status, 200);
  // Money was paid on it, so the athlete is not put back to unpaid, and
  // staff are told how much was paid. What happens to it is for a person.
  assert.deepEqual(res.body, { cancelled: true, athlete_payment_status: "plan_cancelled", paid_cents: 32501 });
  assert.equal(plan.status, "cancelled");
  assert.equal(db.athletes[0].payment_status, "plan_cancelled");
  assert.deepEqual(expired(), ["cs_1"]);
  assert.deepEqual([installment(plan, 1).status, installment(plan, 2).status], ["paid", "paid"]);
  // No refund, no transfer, no charge.
  assert.deepEqual(stripeCalls.filter((c) => c.method === "POST").map((c) => c.path), ["/checkout/sessions", "/checkout/sessions/cs_1/expire"]);
  for (const date of ["2026-03-29", "2026-04-12"]) {
    setNow(morning(date));
    await cron();
  }
  assert.equal(charges().length, 0);
  assert.equal((await api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true })).status, 409);
  assert.equal((await api("/admin/plans/plan_nowhere/cancel", { method: "POST", signedIn: true })).status, 404);
  // The parent can pay in the ordinary way again.
  assert.equal((await checkout()).status, 200);
});

test("cancelling a plan leaves an athlete who is paid in full as they are", async () => {
  reset();
  const plan = seedPlan();
  db.athletes[0].payment_status = "paid_full";
  const res = await api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true });
  assert.equal(res.body.athlete_payment_status, "paid_full");
  assert.equal(db.athletes[0].payment_status, "paid_full");
});

test("cancelling a plan that was never paid for closes its checkout, and a payment that still arrives is not counted", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  const res = await api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true });
  assert.equal(res.status, 200);
  assert.deepEqual(expired(), ["cs_1"]);
  assert.equal(db.athletes[0].payment_status, "unpaid");

  // The parent had already paid on the page as it closed.
  const late = await webhook("payment_intent.succeeded", planPayment(plan, 1));
  assert.equal(late.status, 200);
  assert.equal(late.body.plan, "cancelled");
  assert.equal(plan.status, "cancelled", "the plan is not started");
  assert.equal(installment(plan, 1).status, "due");
  assert.equal(db.athletes[0].payment_status, "unpaid");
  assert.equal(db.payments.length, 1, "the payment is on record");
  assert.equal(parentEmails().length, 0, "no receipt and no schedule");
  assert.deepEqual(staffAlerts().map((m) => m.subject), ["ACTION NEEDED: a payment arrived for a cancelled plan and needs a refund"]);
});

test("a first payment that arrives after the registration was paid another way is not counted", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  // Paid in full by the ordinary checkout while the plan's page was open.
  // That closes the plan's page.
  await webhook("payment_intent.succeeded", plainPayment(65001));
  assert.equal(plan.status, "cancelled");
  assert.deepEqual(expired(), ["cs_1"]);
  emails = [];
  const late = await webhook("payment_intent.succeeded", planPayment(plan, 1));
  assert.equal(late.body.plan, "cancelled");
  assert.equal(db.athletes[0].payment_status, "paid_full");
  assert.equal(staffAlerts().length, 1);
  assert.equal(parentEmails().length, 0);
});

test("a plan that cannot be started is answered with an error, so the payment is delivered again", async () => {
  reset();
  await startPlan();
  const pending = db.payment_plans[0];
  // Another plan for the same athlete is already running. The database
  // allows one, so this one cannot become active.
  db.payment_plans.push({ ...pending, id: "plan_running", status: "active" });
  const res = await webhook("payment_intent.succeeded", planPayment(pending, 1));
  assert.equal(res.status, 500);
  assert.equal(pending.status, "pending");
  assert.equal(emails.length, 0);
});

test("an athlete with a plan that has been paid on cannot be removed, and an unpaid plan goes with the athlete", async () => {
  const remove = () => api("/athlete/ath_1", { method: "DELETE", signedIn: true });
  for (const status of ["active", "paused", "complete", "cancelled"]) {
    reset();
    seedPlan({ status });
    const res = await remove();
    assert.equal(res.status, 409, status);
    assert.equal(res.body.reason, "plan_has_payments", status);
    assert.equal(db.athletes.length, 1, status);
    assert.equal(db.payment_plans.length, 1, status);
  }
  // Started and never paid for, and one cancelled before any payment.
  reset();
  await startPlan();
  setNow(morning("2026-03-02"));
  await startPlan();
  assert.deepEqual(db.payment_plans.map((p) => p.status), ["cancelled", "pending"]);
  const res = await remove();
  assert.equal(res.status, 200);
  assert.equal(db.athletes.length, 0);
  assert.equal(db.payment_plans.length, 0);
  assert.equal(db.plan_installments.length, 0);
  assert.deepEqual(expired(), ["cs_1", "cs_2"], "its checkout pages are closed");

  // An athlete with no plan, and one whose plan tables are not there yet,
  // are removed as before.
  reset();
  assert.equal((await remove()).status, 200);
  reset();
  migrationMissing = true;
  assert.equal((await remove()).status, 200);
  assert.equal(db.athletes.length, 0);
});

// --- The schedule ----------------------------------------------------------------

test("the plan's run has its own schedule, an hour after the reminder emails", async () => {
  reset({ now: morning("2026-03-15") });
  seedPlan();
  // The reminder emails' trigger does not run the plan.
  await cron("0 13 * * *");
  assert.equal(charges().length, 0);
  // Nor does the weekly one.
  await cron("0 14 * * 1");
  assert.equal(charges().length, 0);
  // Nor does the expression it used to have.
  await cron("0 14 * * *");
  assert.equal(charges().length, 0);
  await cron("0 14-18 * * *");
  assert.equal(charges().length, 1);
  // The same expression is in the Worker's configuration, and the number
  // of triggers has not grown.
  const { readFileSync } = await import("node:fs");
  const toml = readFileSync(new URL("./wrangler.toml", import.meta.url), "utf8");
  const crons = JSON.parse(toml.match(/^crons = (\[.*\])$/m)[1]);
  assert.deepEqual(crons, ["0 13 * * *", "0 14-18 * * *", "0 14 * * 1"]);
  // 14:00 UTC is inside the hours emails may go, in winter and in summer.
  for (const date of ["2026-01-13", "2026-07-13"]) {
    reset({ now: `${date}T14:00:00Z` });
    const plan = seedPlan({ start: date.replace("-13", "-01") });
    await cron();
    assert.equal(emails.length, 1, date);
    assert.ok(installment(plan, 2).reminder_sent_at, date);
  }
});

// --- Emails to one family ---------------------------------------------------------

test("the limit on emails is for the whole family, and counts what the same run has sent", async () => {
  reset({ now: morning("2026-03-13") });
  // Three children, one parent, three plans with a payment in two days.
  seedPlan();
  for (const n of [2, 3]) {
    db.athletes.push({ id: `ath_${n}`, name: `Child ${n}`, team_id: "team_1", club_id: "club_1", parent_email: "Parent@Family.invalid " });
    seedPlan({ athlete: `ath_${n}`, email: "Parent@Family.invalid " });
  }
  const run = await api("/admin/run-plan-sweep", { method: "POST", signedIn: true });
  assert.equal(emails.length, 2);
  assert.deepEqual(run.body.actions.map((a) => a.type), ["email_reminder", "email_reminder", "email_held"]);
  // Another family is not held back by this one.
  db.athletes.push({ id: "ath_9", name: "Other Child", team_id: "team_1", club_id: "club_1", parent_email: "other@family.invalid" });
  seedPlan({ athlete: "ath_9", email: "other@family.invalid" });
  await cron();
  assert.equal(emails.length, 3);
  assert.deepEqual(emails[2].to, ["other@family.invalid"]);
  // The payments that were reminded are charged on their date. The third
  // child's waits for its reminder, which goes when the week allows.
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges().length, 3);
  setNow(morning("2026-03-20"));
  await cron();
  assert.equal(emails.length, 4);
  setNow(morning("2026-03-22"));
  await cron();
  assert.equal(charges().length, 4);
});

test("no plan email to a family carries the athlete's name in its subject", async () => {
  reset({ now: morning("2026-03-13") });
  db.athletes[0].name = "Unusual Name";
  const plan = seedPlan();
  await cron();
  stripeReply = declining;
  setNow(morning("2026-03-15"));
  await cron();
  setNow(morning("2026-03-22"));
  await cron();
  Object.assign(installment(plan, 3), { status: "paid" });
  setNow(morning("2026-03-30"));
  await cron();
  const kept = emails;
  reset();
  db.athletes[0].name = "Unusual Name";
  await startPlan();
  await webhook("payment_intent.succeeded", planPayment(db.payment_plans[0], 1));
  // A plan payment's receipt has a subject of its own, without the name.
  const receipts = [...kept, ...emails].map((m) => m.subject).filter((subject) => subject.startsWith("PlayFund receipt:"));
  assert.deepEqual(receipts, ["PlayFund receipt: $162.51 for your payment plan with Test Club"]);
  const subjects = [...kept, ...emails].map((m) => m.subject).filter((subject) => !subject.startsWith("PlayFund receipt:"));
  assert.deepEqual(subjects, [
    "Upcoming payment on your payment plan with Test Club",
    "A payment didn't go through on your payment plan with Test Club",
    "A payment didn't go through on your payment plan with Test Club",
    "Your payment plan with Test Club is paused",
    "Your payment plan with Test Club is set up"
  ]);
  for (const subject of subjects) assert.equal(subject.includes("Unusual"), false, subject);
});

// --- The smaller rules -------------------------------------------------------------

test("a plan keeps the club's rate from the day it was made", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  assert.equal(plan.fee_bps, 1000);
  await webhook("payment_intent.succeeded", planPayment(plan, 1));
  // The club's rate changes afterwards.
  db.clubs[0].fee_bps = 2000;
  setNow(morning("2026-03-13"));
  await cron();
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges()[0].params.application_fee_amount, "1625", "10% of $162.50, not 20%");
  await payLink(plan, 3);
  assert.equal(sessions()[1].params["payment_intent_data[application_fee_amount]"], "1625");
  // And what the club is owed for a missed payment uses it too.
  Object.assign(installment(plan, 3), { status: "missed" });
  const owed = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.equal(owed.body.installments[0].club_share_cents, 14625);
});

test("the charge is taken only for the date and the attempt the run read", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const claims = [];
  dbFails = (table, method, sent, u) => {
    if (table === "plan_installments" && method === "PATCH" && sent.attempt_state === "open") claims.push(u.search);
    return false;
  };
  await cron();
  assert.equal(claims.length, 1);
  const filter = new URLSearchParams(claims[0]);
  assert.equal(filter.get("due_date"), "eq.2026-03-15");
  assert.equal(filter.get("attempts"), "eq.0");
  assert.equal(filter.get("status"), "in.(due,failed_retrying)");

  // Staff move the date while the run is under way, after it read the plan
  // and before it takes the attempt. The row no longer matches, so it is
  // not charged.
  reset({ now: morning("2026-03-15") });
  const other = seedPlan();
  dbFails = (table, method, sent) => {
    if (table === "plan_installments" && method === "PATCH" && sent.attempt_state === "open") installment(other, 2).due_date = "2026-03-20";
    return false;
  };
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(installment(other, 2).attempts, 0);
});

test("a date cannot be moved onto or past the next payment's date", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  const move = (due_date) => api(`/admin/plans/${plan.id}/move-date`, { method: "POST", signedIn: true, body: { installment_id: installment(plan, 2).id, due_date } });
  // Payment 3 is due on Mar 29.
  assert.equal((await move("2026-03-29")).status, 409);
  assert.equal(installment(plan, 2).due_date, "2026-03-15");
  assert.equal(plan.date_moved_at, null, "a refused move does not use up the plan's one move");
  assert.equal((await move("2026-03-28")).status, 200);
  assert.equal(installment(plan, 2).due_date, "2026-03-28");
});

test("marking a shortfall closes the parent's open pay page first, and refuses if the parent has just paid", async () => {
  const arrange = async () => {
    reset({ now: morning("2026-04-20") });
    const plan = seedPlan({ status: "paused" });
    installment(plan, 2).status = "missed";
    await payLink(plan, 2);
    return plan;
  };
  const transfer = { id: "tr_shortfall", amount: 14625, destination: "acct_club", metadata: {} };
  const withTransfer = (call) => (call.path === "/transfers/tr_shortfall" ? { data: transfer } : processor(call));
  const mark = (plan) => api("/admin/clubs/club_1/shortfall/sent", {
    method: "POST", signedIn: true, body: { installment_id: installment(plan, 2).id, amount_cents: 14625, reference: "tr_shortfall" }
  });

  // The page is open: it is closed, then the shortfall is recorded.
  let plan = await arrange();
  stripeReply = withTransfer;
  stripeCalls = [];
  assert.equal((await mark(plan)).status, 200);
  assert.deepEqual(stripeCalls.map((c) => `${c.method} ${c.path}`), [
    "GET /checkout/sessions/cs_1", "POST /checkout/sessions/cs_1/expire", "GET /transfers/tr_shortfall", "POST /transfers/tr_shortfall"
  ]);
  assert.equal(installment(plan, 2).shortfall_sent_cents, 14625);
  // A page opened from now on names no club, so the club is not paid twice.
  await payLink(plan, 2);
  assert.equal(Object.keys(sessions()[0].params).some((k) => k.includes("transfer_data")), false);

  // The parent paid on the page a moment ago: refused, nothing recorded.
  plan = await arrange();
  payPage("cs_1", "pi_page");
  stripeReply = withTransfer;
  const paid = await mark(plan);
  assert.equal(paid.status, 409);
  assert.equal(installment(plan, 2).shortfall_sent_cents, 0);
  assert.equal(stripeCalls.some((c) => c.method === "POST" && c.path.startsWith("/transfers")), false);

  // The processor cannot say: refused, nothing recorded.
  plan = await arrange();
  stripeReply = (call) => (call.path.startsWith("/checkout/sessions/cs_1") ? { status: 500, data: { error: {} } } : withTransfer(call));
  assert.equal((await mark(plan)).status, 502);
  assert.equal(installment(plan, 2).shortfall_sent_cents, 0);
});

test("a shortfall cut short by the cap: the late payment stays with PlayFund and staff see what the club is still owed", async () => {
  reset({ now: morning("2026-04-20") });
  const plan = seedPlan({ status: "paused" });
  // Its share was $146.25. The cap left $100.00, and that was sent.
  Object.assign(installment(plan, 2), { status: "missed", shortfall_sent_cents: 10000, shortfall_transfer_id: "tr_part" });
  const before = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.equal(before.body.owed_after_late_payment_cents, 0);

  // The parent pays it late. The whole payment is collected with no club
  // named and no fee.
  await payLink(plan, 2);
  const sent = sessions()[0].params;
  assert.equal(sent["line_items[0][price_data][unit_amount]"], "16250");
  assert.equal(Object.keys(sent).some((k) => k.includes("transfer_data") || k.includes("application_fee")), false);
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { extra: { plan_source: "link" } }));

  // Staff see the $46.25 the club is still owed. Nothing sends it.
  const after = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.equal(after.body.owed_after_late_payment_cents, 4625);
  assert.deepEqual(after.body.late.map((i) => [i.number, i.club_share_cents, i.sent_cents, i.left_cents, i.athlete_name]), [[2, 14625, 10000, 4625, "Test Athlete"]]);
  assert.equal(stripeCalls.some((c) => c.path.startsWith("/transfers")), false);

  // A person sends it, then records it here as a second transfer for the
  // same payment. It is checked the same way as the first.
  const late = { id: "tr_late", amount: 4625, destination: "acct_club", metadata: {} };
  const withLate = (t) => (call) => (call.path === "/transfers/tr_late" ? (call.method === "GET" && !t ? { status: 404, data: { error: {} } } : { data: t || {} }) : processor(call));
  const mark = (body) => api("/admin/clubs/club_1/shortfall/sent", {
    method: "POST", signedIn: true, body: { installment_id: installment(plan, 2).id, amount_cents: 4625, reference: "tr_late", ...body }
  });
  const refusals = [
    ["the whole share again", late, { amount_cents: 14625 }, 400],
    ["a transfer for another amount", { ...late, amount: 4000 }, {}, 400],
    ["a transfer to another club", { ...late, destination: "acct_other" }, {}, 400],
    ["a reversed transfer", { ...late, amount_reversed: 1 }, {}, 400],
    ["the first transfer again", { ...late, metadata: { [PLAN_SHORTFALL_LABEL]: installment(plan, 2).id } }, {}, 409],
    ["a transfer the processor does not have", null, {}, 404]
  ];
  for (const [what, t, body, status] of refusals) {
    stripeReply = withLate(t);
    assert.equal((await mark(body)).status, status, what);
    assert.equal(installment(plan, 2).shortfall_late_cents, 0, what);
  }
  stripeReply = withLate(late);
  stripeCalls = [];
  const done = await mark({});
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { marked: true, installment_id: installment(plan, 2).id, amount_cents: 4625, late: true });
  assert.deepEqual([installment(plan, 2).shortfall_sent_cents, installment(plan, 2).shortfall_late_cents, installment(plan, 2).shortfall_late_transfer_id], [10000, 4625, "tr_late"]);
  // A read and a label. Nothing that moves money.
  assert.deepEqual(stripeCalls.map((c) => `${c.method} ${c.path}`), ["GET /transfers/tr_late", "POST /transfers/tr_late"]);
  assert.equal(stripeCalls[1].params[`metadata[${PLAN_SHORTFALL_LABEL}_late]`], "1");
  // Nothing more is owed for it, it does not count toward the cap, and it
  // cannot be recorded twice.
  const cleared = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.deepEqual([cleared.body.owed_after_late_payment_cents, cleared.body.late.length, cleared.body.sent_cents], [0, 0, 10000]);
  assert.equal((await mark({})).status, 404);
});

test("the staff lists come a page at a time, and no query names more than 40 plans", async () => {
  reset();
  for (let n = 1; n <= 95; n++) {
    db.athletes.push({ id: `ath_many_${n}`, name: `Athlete ${n}`, team_id: "team_1", club_id: "club_1", parent_email: `many${n}@family.invalid` });
    seedPlan({ athlete: `ath_many_${n}`, email: `many${n}@family.invalid`, total: 4000, id: `plan_many_${n}` });
  }
  const longest = { ids: 0 };
  dbFails = (table, method, sent, u) => {
    for (const [, value] of u.searchParams) {
      if (value.startsWith("in.(")) longest.ids = Math.max(longest.ids, value.slice(4, -1).split(",").length);
    }
    return false;
  };
  const first = await api("/admin/plans", { signedIn: true });
  assert.equal(first.body.plans.length, 50);
  assert.deepEqual([first.body.limit, first.body.offset, first.body.more], [50, 0, true]);
  // The total is of every plan, not of the page.
  assert.equal(first.body.total_outstanding_cents, 95 * 3000);
  const second = await api("/admin/plans?offset=50", { signedIn: true });
  assert.equal(second.body.plans.length, 45);
  assert.equal(second.body.more, false);
  const small = await api("/admin/plans?limit=10&offset=90", { signedIn: true });
  assert.equal(small.body.plans.length, 5);
  assert.equal((await api("/admin/plans?limit=5000", { signedIn: true })).body.limit, 100);
  const club = await api("/admin/clubs/club_1/plans?limit=20", { signedIn: true });
  assert.deepEqual([club.body.plans.length, club.body.more, club.body.outstanding_cents], [20, true, 95 * 3000]);
  // The daily run and a new plan read them all the same way.
  setNow(morning("2026-03-13"));
  await cron(undefined, { ...ENV, PLAN_RUN_REQUEST_BUDGET: "2000" });
  assert.equal(emails.length, 95);
  assert.equal((await startPlan()).status, 200);
  assert.ok(longest.ids > 0 && longest.ids <= 40, `the longest list of ids in one query was ${longest.ids}`);
});

test("a card saved through the link is kept with the record it belongs to, and a save that fails is asked for again", async () => {
  reset();
  const plan = seedPlan();
  const saved = { id: "seti_1", customer: "cus_new", payment_method: "pm_new", metadata: { athlete_id: "ath_1", payment_choice: "plan", plan_id: plan.id } };
  dbFails = (table, method) => table === "payment_plans" && method === "PATCH";
  assert.equal((await webhook("setup_intent.succeeded", saved)).status, 500);
  assert.equal(plan.stripe_payment_method, "pm_card");
  dbFails = null;
  assert.equal((await webhook("setup_intent.succeeded", saved)).status, 200);
  assert.deepEqual([plan.stripe_customer, plan.stripe_payment_method], ["cus_new", "pm_new"]);
});

// --- Second review ---------------------------------------------------------------

// Runs `change` once, the first time the database is asked something that
// `when` picks out. For what happens between two steps of one request.
function once(when, change) {
  let done = false;
  dbFails = (table, method, sent, u) => {
    if (!done && when(table, method, sent, u)) {
      done = true;
      change();
    }
    return false;
  };
}
// The daily run reading the plan's status again, just before it takes an attempt.
const rereadsPlan = (table, method, sent, u) => table === "payment_plans" && method === "GET" && u.searchParams.get("select") === "status";

test("a pay page opened while the daily run is under way is closed before the charge", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  // The parent opens a pay page after the run has read the plan.
  once(rereadsPlan, () => {
    held.sessions.cs_late = { id: "cs_late", status: "open" };
    installment(plan, 2).checkout_session = "cs_late";
  });
  await cron();
  const order = stripeCalls.map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(order, ["GET /checkout/sessions/cs_late", "POST /checkout/sessions/cs_late/expire", "POST /payment_intents"]);
  assert.equal(held.sessions.cs_late.status, "expired");
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(installment(plan, 2).attempts, 1);
});

test("a pay page opened and paid while the daily run is under way means no charge", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  once(rereadsPlan, () => {
    held.sessions.cs_late = { id: "cs_late", status: "open" };
    installment(plan, 2).checkout_session = "cs_late";
    payPage("cs_late", "pi_page");
  });
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(expired().length, 0);
  assert.deepEqual([installment(plan, 2).status, installment(plan, 2).stripe_payment_intent, installment(plan, 2).attempts], ["paid", "pi_page", 0]);
});

test("if a pay page keeps appearing the daily run gives up for the day, without charging", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  // A new page is on the payment every time the run goes to take the attempt.
  let pages = 0;
  dbFails = (table, method, sent) => {
    if (table === "plan_installments" && method === "PATCH" && sent.attempt_state === "open") {
      const id = `cs_again_${++pages}`;
      held.sessions[id] = { id, status: "open" };
      installment(plan, 2).checkout_session = id;
    }
    return false;
  };
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(installment(plan, 2).attempts, 0);
  assert.equal(pages, 2, "it looks once more, then leaves it");
});

test("two pay links opened together leave exactly one page open and on record", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  const both = await Promise.all([payLink(plan, 2), payLink(plan, 2)]);
  assert.equal(sessions().length, 2);
  // Whichever way the two fell, one page is on record and open, and the
  // other was closed. (The case where both try to record at once is the
  // "another page was recorded on it" case of the next test.)
  const kept = installment(plan, 2).checkout_session;
  assert.equal(held.sessions[kept].status, "open");
  assert.equal(expired().length, 1);
  assert.notEqual(expired()[0], kept);
  assert.deepEqual(Object.values(held.sessions).map((x) => x.status).sort(), ["expired", "open"]);
  assert.ok(both.some((r) => r.status === 303 && r.location === `https://checkout.invalid/pay/${kept}`));
});

test("a pay page is not kept if the payment changed while the page was being made", async () => {
  const changes = [
    ["the daily run began charging it", (inst) => { Object.assign(inst, { attempts: 1, attempt_state: "open" }); }],
    ["the club was sent money for it", (inst) => { inst.shortfall_sent_cents = 14625; }],
    ["another page was recorded on it", (inst) => { inst.checkout_session = "cs_other"; }],
    ["it was paid", (inst) => { inst.status = "paid"; }]
  ];
  for (const [what, change] of changes) {
    reset({ now: morning("2026-03-10") });
    const plan = seedPlan();
    stripeReply = (call) => {
      if (call.method === "POST" && call.path === "/checkout/sessions") change(installment(plan, 2));
      return processor(call);
    };
    const res = await payLink(plan, 2);
    assert.equal(res.status, 200, what);
    assert.ok(res.text.includes("Payment in progress"), what);
    assert.deepEqual(expired(), ["cs_1"], `${what}: the new page is closed again`);
    assert.notEqual(installment(plan, 2).checkout_session, "cs_1", what);
  }
});

test("when a payment is recorded, a pay page still open for it that did not pay it is closed", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  await payLink(plan, 2);
  // The payment arrives some other way while that page is open.
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_other" }));
  assert.equal(installment(plan, 2).status, "paid");
  assert.deepEqual(expired(), ["cs_1"]);
  assert.equal(installment(plan, 2).checkout_session, null);

  // The page that paid it is not closed: it is already complete.
  reset({ now: morning("2026-03-15") });
  const other = seedPlan();
  await payLink(other, 2);
  payPage("cs_1", "pi_page");
  await webhook("payment_intent.succeeded", planPayment(other, 2, { id: "pi_page", extra: { plan_source: "link" } }));
  assert.equal(installment(other, 2).status, "paid");
  assert.deepEqual(expired(), []);

  // If the open page cannot be closed, the payment is asked for again.
  reset({ now: morning("2026-03-15") });
  const third = seedPlan();
  await payLink(third, 2);
  stripeReply = (call) => (call.path.endsWith("/expire") ? { status: 500, data: { error: { type: "api_error" } } } : processor(call));
  assert.equal((await webhook("payment_intent.succeeded", planPayment(third, 2, { id: "pi_other" }), "evt_retry")).status, 500);
  stripeReply = processor;
  assert.equal((await webhook("payment_intent.succeeded", planPayment(third, 2, { id: "pi_other" }), "evt_retry")).status, 200);
  assert.equal(installment(third, 2).status, "paid");
});

test("a charge the processor's search does not show is still found in the parent's list of payments", async () => {
  reset({ now: morning("2026-03-16") });
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", first_attempt_at: morning("2026-03-15"), last_attempt_at: morning("2026-03-15"), attempt_customer: "cus_parent" });
  held.payments.pi_unseen = { id: "pi_unseen", status: "succeeded", unsearchable: true, customer: "cus_parent", created: Date.parse(morning("2026-03-15")) / 1000, metadata: { plan_id: plan.id, installment: "2" } };
  // Newer payments of the parent's come first in the list, one to a page.
  for (const n of [1, 2, 3]) held.payments[`pi_else_${n}`] = { id: `pi_else_${n}`, status: "succeeded", customer: "cus_parent", created: Date.parse(morning("2026-03-15")) / 1000, metadata: { plan_id: "another", installment: "2" } };
  held.pageSize = 1;
  // The card on the plan was changed since. The charge is looked for
  // under the parent record it was made against.
  plan.stripe_customer = "cus_new";
  await cron();
  assert.equal(charges().length, 0);
  assert.deepEqual([installment(plan, 2).status, installment(plan, 2).stripe_payment_intent], ["paid", "pi_unseen"]);
  const lists = stripeCalls.filter((c) => c.method === "GET" && c.path.startsWith("/payment_intents?"));
  assert.ok(lists.length > 1, "it reads on past the first page");
  const first = new URLSearchParams(lists[0].path.split("?")[1]);
  assert.equal(first.get("customer"), "cus_parent");
  // From a day before the charge was first made.
  assert.equal(first.get("created[gte]"), String(Date.parse(morning("2026-03-14")) / 1000));
  assert.ok(new URLSearchParams(lists[1].path.split("?")[1]).get("starting_after"));
});

test("if either lookup fails, or shows a payment still under way, nothing is charged", async () => {
  const cases = [
    ["the search fails", (call) => call.path.startsWith("/payment_intents/search") && { status: 500, data: { error: {} } }],
    ["the list fails", (call) => call.path.startsWith("/payment_intents?") && { status: 500, data: { error: {} } }],
    ["the list is rate limited", (call) => call.path.startsWith("/payment_intents?") && { status: 429, data: { error: {} } }],
    ["the list shows one still under way", (call) => call.path.startsWith("/payment_intents?") && { data: { data: [{ id: "pi_slow", status: "processing", metadata: { plan_id: "plan_1", installment: "2" } }], has_more: false } }]
  ];
  for (const [what, answer] of cases) {
    reset({ now: morning("2026-03-16") });
    const plan = seedPlan({ id: "plan_1" });
    Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", first_attempt_at: morning("2026-03-15"), last_attempt_at: morning("2026-03-15"), attempt_customer: "cus_parent" });
    stripeReply = (call) => (call.method === "GET" && answer(call)) || processor(call);
    await cron();
    assert.equal(charges().length, 0, what);
    assert.deepEqual([installment(plan, 2).status, installment(plan, 2).attempts, installment(plan, 2).stuck_runs], ["due", 1, 1], what);
  }
  // With both lookups clear, the attempt is made again.
  reset({ now: morning("2026-03-16") });
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "error", first_attempt_at: morning("2026-03-15"), last_attempt_at: morning("2026-03-15"), attempt_customer: "cus_parent" });
  await cron();
  assert.deepEqual(stripeCalls.map((c) => `${c.method} ${c.path.split("?")[0]}`), ["GET /payment_intents/search", "GET /payment_intents", "POST /payment_intents"]);
  assert.equal(installment(plan, 2).attempt_customer, "cus_parent");
});

test("a charge refused because the card changed is made as a new attempt only after both lookups came back clear", async () => {
  reset({ now: morning("2026-03-16") });
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "error", first_attempt_at: morning("2026-03-15"), last_attempt_at: morning("2026-03-15"), attempt_customer: "cus_old" });
  stripeReply = (call) => (call.method === "POST" && call.path === "/payment_intents" && call.headers["Idempotency-Key"].endsWith("-2-1")
    ? { status: 400, data: { error: { type: "idempotency_error" } } } : processor(call));
  await cron();
  assert.deepEqual(stripeCalls.map((c) => `${c.method} ${c.path.split("?")[0]}`), ["GET /payment_intents/search", "GET /payment_intents", "POST /payment_intents", "POST /payment_intents"]);
  assert.deepEqual(charges().map((c) => c.headers["Idempotency-Key"]), [`plan-${plan.id}-2-1`, `plan-${plan.id}-2-2`]);
  assert.equal(installment(plan, 2).status, "paid");
});

test("the scheduled run emails staff once when it had errors, and lists a payment stuck for three runs until it clears", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  let broken = true;
  stripeReply = (call) => (broken && call.method === "POST" && call.path === "/payment_intents" ? { status: 500, data: { error: { type: "api_error" } } } : processor(call));
  const stuckLine = (runs) => `Plan ${plan.id}, payment 2: ${runs} runs`;
  for (const [day, runs] of [["2026-03-15", 1], ["2026-03-16", 2], ["2026-03-17", 3], ["2026-03-18", 4]]) {
    emails = [];
    setNow(morning(day));
    await cron();
    assert.equal(staffAlerts().length, 1, `${day}: one email for the run`);
    assert.equal(parentEmails().length, 0, day);
    const alert = staffAlerts()[0];
    assert.equal(alert.subject, "ACTION NEEDED: the payment plan run needs a look");
    assert.deepEqual(alert.to, ["admin@playfundai.com"]);
    assert.ok(alert.html.includes("1 problem on 1 of 1 plans:"), day);
    assert.ok(alert.html.includes(`Plan ${plan.id}, payment 2: The charge could not be made.`), day);
    assert.equal(alert.html.includes(stuckLine(runs)), runs >= 3, `${day}: listed from the third run`);
    // Ids and counts only.
    assert.equal(alert.html.includes("Test Athlete"), false);
    assert.equal(alert.html.includes("family.invalid"), false);
    assert.equal(installment(plan, 2).stuck_runs, runs);
  }
  // Never marked missed by itself, however long it is stuck.
  setNow(morning("2026-04-20"));
  await cron();
  assert.deepEqual([installment(plan, 2).status, plan.status], ["due", "active"]);
  // It clears when the charge goes through, and the emails stop.
  broken = false;
  emails = [];
  setNow(morning("2026-04-21"));
  await cron();
  assert.deepEqual([installment(plan, 2).status, installment(plan, 2).stuck_runs], ["paid", 0]);
  assert.equal(staffAlerts().length, 0);
  // A run with nothing wrong sends nothing, and neither does one started by hand.
  broken = true;
  Object.assign(installment(plan, 3), { reminder_sent_at: morning("2026-04-19") });
  setNow(morning("2026-04-22"));
  await api("/admin/run-plan-sweep", { method: "POST", signedIn: true });
  assert.equal(staffAlerts().length, 0);
});

test("the scheduled run emails staff when it cannot read the plans, unless the plan is on for no club", async () => {
  reset({ now: morning("2026-03-15") });
  seedPlan();
  dbFails = (table, method) => table === "payment_plans" && method === "GET";
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(staffAlerts().length, 1);
  assert.ok(staffAlerts()[0].html.includes("The plan tables could not be read. Nothing was done."));
  // Switched on for no club: nothing to say.
  emails = [];
  db.clubs[0].playfund_plan_enabled = false;
  await cron();
  assert.equal(emails.length, 0);
});

test("a payment made while it was being retried moves the next ones on when they would land within three days", async () => {
  // Payment 2 was declined on Mar 15. Payment 3 is due on Mar 29.
  const arrange = (now) => {
    reset({ now });
    const plan = seedPlan({ reminded: false });
    Object.assign(installment(plan, 2), {
      status: "failed_retrying", attempts: 2, attempt_state: "declined", first_attempt_at: morning("2026-03-15"), last_attempt_at: morning("2026-03-18"),
      reminder_sent_at: morning("2026-03-13"), failed_email_sent_at: morning("2026-03-15")
    });
    return plan;
  };
  // Paid by the link on the 27th: payment 3 would be two days later.
  let plan = arrange(morning("2026-03-27"));
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { extra: { plan_source: "link" } }));
  assert.equal(plan.status, "active");
  assert.deepEqual([installment(plan, 3).due_date, installment(plan, 4).due_date], ["2026-04-10", "2026-04-24"]);
  assert.ok(emails[0].html.includes("This is payment 2 of 4 on your payment plan. The remaining payments are now due on Apr 10, 2026 and Apr 24, 2026."));
  assert.equal(emails[0].html.includes("running again"), false);
  // They are reminded and charged on the new dates.
  setNow(morning("2026-03-29"));
  await cron();
  assert.equal(charges().length, 0);
  setNow(morning("2026-04-08"));
  await cron();
  assert.ok(emails[emails.length - 1].html.includes("will be charged on Apr 10, 2026."));
  setNow(morning("2026-04-10"));
  await cron();
  assert.equal(charges().length, 1);

  // Paid on the 20th: payment 3 is nine days away, so nothing moves.
  plan = arrange(morning("2026-03-20"));
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { extra: { plan_source: "link" } }));
  assert.deepEqual([installment(plan, 3).due_date, installment(plan, 4).due_date], ["2026-03-29", "2026-04-12"]);
  assert.ok(emails[0].html.includes("The next payment, $162.50, is due on Mar 29, 2026."));

  // A retry by the daily run that goes through does the same.
  plan = arrange(morning("2026-03-29"));
  await cron();
  assert.equal(installment(plan, 2).status, "paid");
  assert.deepEqual([installment(plan, 3).due_date, installment(plan, 4).due_date], ["2026-04-12", "2026-04-26"]);
  assert.equal(charges().length, 1, "payment 3 is not charged the same day");
});

test("an athlete is not removed while a payment may be on its way for their plan", async () => {
  const remove = () => api("/athlete/ath_1", { method: "DELETE", signedIn: true });
  // The first payment was just made on the plan's checkout page.
  reset();
  await startPlan();
  payPage("cs_1", "pi_1");
  const paid = await remove();
  assert.equal(paid.status, 409);
  assert.equal(paid.body.reason, "plan_has_payments");
  assert.equal(db.athletes.length, 1);
  assert.equal(db.payment_plans[0].status, "pending", "the plan is not cancelled either");
  // The payment then arrives and is recorded as usual.
  assert.equal((await webhook("payment_intent.succeeded", planPayment(db.payment_plans[0], 1))).status, 200);
  assert.equal(db.payment_plans[0].status, "active");

  // The processor cannot say whether the page is being paid.
  reset();
  await startPlan();
  stripeReply = (call) => (call.method === "GET" && call.path.startsWith("/checkout/sessions/") ? { status: 500, data: { error: {} } } : processor(call));
  const unknown = await remove();
  assert.equal(unknown.status, 409);
  assert.equal(unknown.body.reason, "plan_checkout_open");
  assert.equal(db.athletes.length, 1);
  assert.equal(db.payment_plans[0].status, "pending");
});

test("staff cannot cancel a plan while a payment may be on its way for it", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  await payLink(plan, 2);
  payPage("cs_1", "pi_page");
  const res = await api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true });
  assert.equal(res.status, 409);
  assert.equal(plan.status, "active");
  assert.equal(db.athletes[0].payment_status, "plan_active");
  held.sessions.cs_1.status = "open";
  stripeReply = (call) => (call.path.endsWith("/expire") ? { status: 500, data: { error: {} } } : processor(call));
  assert.equal((await api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true })).status, 502);
  assert.equal(plan.status, "active");
});

test("a plan payment for an athlete who is no longer on record is answered once, and staff are told to refund it", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  const pi = planPayment(plan, 1);
  db.athletes = [];
  const res = await webhook("payment_intent.succeeded", pi);
  assert.equal(res.status, 200, "not an error, so it is not delivered again and again");
  assert.equal(res.body.plan, "no_athlete");
  assert.equal(db.payments.length, 0);
  assert.equal(plan.status, "pending");
  assert.deepEqual(staffAlerts().map((m) => m.subject), ["ACTION NEEDED: a plan payment arrived for an athlete who is no longer on record and needs a refund"]);
  assert.ok(staffAlerts()[0].html.includes("pi_1"));
  assert.ok(staffAlerts()[0].html.includes("Athlete id: ath_1"));
  assert.equal(parentEmails().length, 0);
});

test("the daily run does not charge a plan that was cancelled after the run began", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  // Staff cancel the plan after the run has read it.
  once((table, method) => table === "clubs" && method === "GET", () => { plan.status = "cancelled"; });
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(installment(plan, 2).attempts, 0);
  assert.equal(plan.status, "cancelled");
});

test("a plan cancelled while its last payment is being recorded is never made complete", async () => {
  reset({ now: morning("2026-04-12") });
  const plan = seedPlan({ paid: 3 });
  once((table, method, sent) => table === "plan_installments" && method === "PATCH" && sent.status === "paid", () => { plan.status = "cancelled"; });
  const res = await webhook("payment_intent.succeeded", planPayment(plan, 4));
  assert.equal(res.status, 200);
  assert.equal(res.body.plan, "cancelled");
  assert.equal(plan.status, "cancelled");
  assert.equal(db.athletes[0].payment_status, "plan_active", "the athlete is not marked paid in full");
  assert.equal(db.payments.length, 1, "the payment is on record");
  assert.equal(parentEmails().length, 0);
  assert.deepEqual(staffAlerts().map((m) => m.subject), ["ACTION NEEDED: a payment arrived for a cancelled plan and needs a refund"]);
});

test("an automatic charge's report never changes the card on the plan", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  await cron();
  assert.equal(charges().length, 1);
  // The parent changes the card before the processor's report arrives.
  Object.assign(plan, { stripe_customer: "cus_new", stripe_payment_method: "pm_new" });
  const report = planPayment(plan, 2, { id: installment(plan, 2).stripe_payment_intent, customer: "cus_parent", payment_method: "pm_card", extra: { plan_attempt: "1" } });
  await webhook("payment_intent.succeeded", report);
  assert.deepEqual([plan.stripe_customer, plan.stripe_payment_method], ["cus_new", "pm_new"]);
  assert.equal(parentEmails().length, 1, "the receipt still goes");
  // A payment made on a pay link does change it.
  await webhook("payment_intent.succeeded", planPayment(plan, 3, { customer: "cus_link", payment_method: "pm_link", extra: { plan_source: "link" } }));
  assert.deepEqual([plan.stripe_customer, plan.stripe_payment_method], ["cus_link", "pm_link"]);
});

test("opening a plan link only shows a page with a button: nothing is created until it is pressed", async () => {
  reset({ now: morning("2026-03-10") });
  db.athletes[0].name = "Ann <b title=\"t\">B</b> & 'C'";
  db.clubs[0].name = "Club <i>X</i>";
  const plan = seedPlan();
  const writes = [];
  dbFails = (table, method) => {
    if (method !== "GET") writes.push(`${method} ${table}`);
    return false;
  };
  const sig = sign(`plan:${plan.id}:2`);
  const pay = await api(`/plan/pay?p=${plan.id}&i=2&sig=${sig}`);
  assert.equal(pay.status, 200);
  assert.equal(pay.location, null);
  assert.ok(pay.text.includes("Pay $162.50"));
  assert.ok(pay.text.includes('<form method="post" action="/plan/pay">'));
  assert.ok(pay.text.includes(`<input type="hidden" name="p" value="${plan.id}">`));
  assert.ok(pay.text.includes('<input type="hidden" name="i" value="2">'));
  assert.ok(pay.text.includes(`<input type="hidden" name="sig" value="${sig}">`));
  // Stored names are shown as text.
  assert.ok(pay.text.includes("Ann &lt;b title=&quot;t&quot;&gt;B&lt;/b&gt; &amp; &#39;C&#39;"));
  assert.ok(pay.text.includes("Club &lt;i&gt;X&lt;/i&gt;"));
  assert.equal(/<b |<i>/.test(pay.text), false);

  const cardSig = sign(`plan:${plan.id}:card`);
  const card = await api(`/plan/card?p=${plan.id}&sig=${cardSig}`);
  assert.equal(card.status, 200);
  assert.ok(card.text.includes('<form method="post" action="/plan/card">'));
  assert.ok(card.text.includes(`<input type="hidden" name="sig" value="${cardSig}">`));
  assert.ok(card.text.includes("Nothing is charged now."));
  assert.equal(/<b |<i>/.test(card.text), false);

  // Looking at either link any number of times asks the processor nothing
  // and writes nothing.
  await api(`/plan/pay?p=${plan.id}&i=2&sig=${sig}`);
  assert.equal(stripeCalls.length, 0);
  assert.deepEqual(writes, []);
  assert.equal(installment(plan, 2).checkout_session, null);

  // Pressing the button sends the same signed values back and opens the page.
  const pressed = await payLink(plan, 2);
  assert.equal(pressed.status, 303);
  assert.equal(sessions().length, 1);
  assert.equal((await cardLink(plan)).status, 303);
  // The button with a signature for something else opens nothing.
  const wrong = await pressLink("/plan/pay", { p: plan.id, i: "3", sig });
  assert.equal(wrong.status, 403);
  assert.equal(sessions().length, 2);
});

test("an athlete whose plan was cancelled with nothing paid goes back to unpaid", async () => {
  reset();
  await startPlan();
  const res = await api(`/admin/plans/${db.payment_plans[0].id}/cancel`, { method: "POST", signedIn: true });
  assert.deepEqual(res.body, { cancelled: true, athlete_payment_status: "unpaid", paid_cents: 0 });
});

test("an athlete whose plan was cancelled after payments can pay the ordinary way, start a new plan, and gets no old-style reminder", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  await api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true });
  assert.equal(db.athletes[0].payment_status, "plan_cancelled");
  // The ordinary checkout sends what it sends for an unpaid athlete.
  assert.equal((await checkout()).status, 200);
  const sent = sessions()[0].params;
  db.athletes[0].payment_status = "unpaid";
  await checkout();
  assert.deepEqual(sessions()[1].params, sent);
  db.athletes[0].payment_status = "plan_cancelled";
  // A new plan can be started.
  assert.equal((await startPlan()).status, 200);
  // The reminder emails for unpaid dues ask only for athletes who are
  // unpaid, so this one is not among them.
  Object.assign(db.clubs[0], { reminders_enabled: true, reminder_pre_due_days: 7, reminder_recurring_interval_days: 7 });
  Object.assign(db.teams[0], { active: true, dues_due_date: "2026-03-12" });
  const asked = [];
  dbFails = (table, method, sent2, u) => {
    if (table === "athletes" && method === "GET" && u.searchParams.has("team_id")) asked.push(u.searchParams.get("or"));
    return false;
  };
  emails = [];
  await cron("0 13 * * *");
  assert.ok(asked.length > 0, "the reminder run looked for athletes");
  for (const filter of asked) assert.equal(filter, "(payment_status.eq.unpaid,payment_status.is.null)");
  assert.equal(emails.length, 0);
});

test("when a plan cannot be cancelled after the registration was paid another way, staff are told then and by the daily run", async () => {
  reset({ now: morning("2026-03-10") });
  const plan = seedPlan();
  await payLink(plan, 2);
  stripeReply = (call) => (call.path.startsWith("/checkout/sessions/cs_1") ? { status: 500, data: { error: {} } } : processor(call));
  db.payments.push({ id: "pay_1", athlete_id: "ath_1", amount_cents: 16251, status: "succeeded", stripe_payment_intent: "pi_1" });
  await webhook("payment_intent.succeeded", plainPayment(48750));
  assert.equal(db.athletes[0].payment_status, "paid_full");
  assert.equal(plan.status, "active");
  assert.deepEqual(staffAlerts().map((m) => m.subject), ["ACTION NEEDED: a plan could not be cancelled after the registration was paid another way"]);
  // The daily run tries again, charges nothing, and says so until it works.
  emails = [];
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(plan.status, "active");
  assert.equal(staffAlerts().length, 1);
  assert.ok(staffAlerts()[0].html.includes(`Plan ${plan.id}: Could not be cancelled. Nothing is charged on it meanwhile.`));
  stripeReply = processor;
  setNow(morning("2026-03-16"));
  await cron();
  assert.equal(plan.status, "cancelled");
  assert.equal(charges().length, 0);
});

test("the migration adds every column on its own as well, in one transaction, and allows the new statuses", async () => {
  const { readFileSync } = await import("node:fs");
  const sql = readFileSync(new URL("../migrations/2026-12-12-playfund-plan.sql", import.meta.url), "utf8");
  const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  assert.match(code, /^\s*begin;/);
  assert.match(code, /commit;\s*$/);
  for (const table of ["payment_plans", "plan_installments"]) {
    const body = code.match(new RegExp(`create table if not exists ${table} \\(([^;]*)\\);`))[1];
    const columns = body.split("\n").map((line) => line.trim().match(/^([a-z_]+) (uuid|text|integer|date|timestamptz|boolean)\b/)).filter(Boolean).map((m) => m[1]).filter((name) => name !== "id");
    assert.ok(columns.length >= 15, table);
    for (const column of columns) {
      assert.ok(code.includes(`alter table ${table} add column if not exists ${column} `), `${table}.${column}`);
    }
  }
  for (const status of ["plan_active", "plan_paused", "plan_cancelled"]) assert.ok(code.includes(`'${status}'`), status);
  // The existing list of statuses is replaced, not refused.
  assert.ok(code.includes("drop constraint"));
  assert.ok(code.includes("add constraint"));
  // Every column the Worker writes is in it, or in the later migration
  // for paying a club in full at the start.
  const later = readFileSync(new URL("../migrations/2026-12-21-plan-club-paid-upfront.sql", import.meta.url), "utf8");
  for (const column of Object.keys(NEW_ROW.plan_installments)) assert.ok((code + later).includes(`add column if not exists ${column} `), column);
  for (const column of Object.keys(NEW_ROW.payment_plans)) assert.ok(code.includes(`add column if not exists ${column} `), column);
  for (const column of ["clubs add column if not exists plan_upfront_enabled boolean not null default false", "payment_plans add column if not exists club_paid_upfront boolean not null default false"]) assert.ok(later.includes(column), column);
});

// --- What the screens read ---------------------------------------------------

test("a club's roster and totals count a plan by the payments made on it", async () => {
  reset();
  role = "club_admin";
  db.teams[0].active = true;
  db.athletes.push(
    { id: "ath_2", name: "Paused Athlete", team_id: "team_1", club_id: "club_1", approval_status: "approved", payment_status: "unpaid", parent_email: "two@family.invalid" },
    { id: "ath_3", name: "Finished Athlete", team_id: "team_1", club_id: "club_1", approval_status: "approved", payment_status: "unpaid", parent_email: "three@family.invalid", payment_method: "card" },
    { id: "ath_4", name: "Card Athlete", team_id: "team_1", club_id: "club_1", approval_status: "approved", payment_status: "paid_full", parent_email: "four@family.invalid", payment_method: "card" },
    { id: "ath_5", name: "Unpaid Athlete", team_id: "team_1", club_id: "club_1", approval_status: "approved", payment_status: "unpaid", parent_email: "five@family.invalid" }
  );
  seedPlan({ paid: 2 });
  seedPlan({ athlete: "ath_2", email: "two@family.invalid", paid: 1, status: "paused" });
  seedPlan({ athlete: "ath_3", email: "three@family.invalid", paid: 4, status: "complete" });
  db.athletes.find((a) => a.id === "ath_3").payment_status = "paid_full";
  const [first, later] = [16251, 16250];
  const share = (n) => clubShareCents(first, 1000) + (n - 1) * clubShareCents(later, 1000);

  const res = await api("/club/TEST123", { signedIn: true });
  assert.equal(res.status, 200);
  const roster = res.body.club.teams[0].athletes;
  const planOf = (id) => roster.find((a) => a.id === id).plan;
  assert.deepEqual(planOf("ath_1"), { status: "active", payments: 4, paid_count: 2, paid_cents: first + later, club_share_paid_cents: share(2) });
  assert.deepEqual(planOf("ath_2"), { status: "paused", payments: 4, paid_count: 1, paid_cents: first, club_share_paid_cents: share(1) });
  assert.deepEqual(planOf("ath_3"), { status: "complete", payments: 4, paid_count: 4, paid_cents: 65001, club_share_paid_cents: share(4) });
  assert.equal("plan" in roster.find((a) => a.id === "ath_4"), false);
  assert.equal("plan" in roster.find((a) => a.id === "ath_5"), false);
  // Funded: the running plan, the finished plan and the card payment. Not
  // the paused plan. The share is of the plan payments made, at the club's
  // rate, plus the card athlete as before.
  assert.equal(res.body.stats.funded_athletes, 3);
  assert.equal(res.body.stats.total_athletes, 5);
  const cardShare = Math.round(65001 * 0.9);
  assert.equal(res.body.stats.fronted_cents, share(2) + share(1) + share(4) + cardShare);

  // The staff list of clubs counts the same way.
  role = "playfund_admin";
  const all = await api("/admin/clubs", { signedIn: true });
  assert.equal(all.status, 200);
  assert.equal(all.body.clubs[0].funded_count, 3);
  assert.equal(all.body.clubs[0].plan_count, 3);
  assert.equal(all.body.clubs[0].fronted_cents, share(2) + share(1) + share(4) + cardShare);
  assert.equal(all.body.totals.fronted_cents, all.body.clubs[0].fronted_cents);

  // A plan keeps the rate it started at.
  db.clubs[0].fee_bps = 800;
  const after = await api("/club/TEST123", { signedIn: true });
  assert.equal(after.body.club.teams[0].athletes.find((a) => a.id === "ath_1").plan.club_share_paid_cents, share(2));

  // A parent's view of the club carries no roster and no plan figures.
  const open = await api("/club/TEST123");
  assert.equal("athletes" in open.body.club.teams[0], false);
});

test("a roster still loads, with no plan figures, when the plan tables cannot be read", async () => {
  reset();
  db.teams[0].active = true;
  db.athletes[0].payment_status = "plan_active";
  migrationMissing = true;
  const res = await api("/club/TEST123", { signedIn: true });
  assert.equal(res.status, 200);
  assert.equal("plan" in res.body.club.teams[0].athletes[0], false);
  assert.equal(res.body.stats.funded_athletes, 1);
  assert.equal(res.body.stats.fronted_cents, 0);
  const all = await api("/admin/clubs", { signedIn: true });
  assert.equal(all.status, 200);
  assert.equal(all.body.clubs[0].fronted_cents, 0);
  assert.equal(all.body.clubs[0].plan_count, 0);
});

test("an athlete's page is told whether a parent's email is on record, never the address, and a finished plan", async () => {
  reset();
  let res = await api("/athlete/ath_1");
  assert.equal(res.body.athlete.has_parent_email, true);
  assert.equal("parent_email" in res.body.athlete, false);
  assert.ok(!res.text.includes("parent@family.invalid"));
  for (const blank of [null, "", "   "]) {
    db.athletes[0].parent_email = blank;
    res = await api("/athlete/ath_1");
    assert.equal(res.body.athlete.has_parent_email, false);
    assert.equal("parent_email" in res.body.athlete, false);
  }
  // A finished plan is shown with the athlete once it is paid in full.
  seedPlan({ paid: 4, status: "complete" });
  db.athletes[0].payment_status = "paid_full";
  res = await api("/athlete/ath_1");
  assert.equal(res.body.plan.status, "complete");
  assert.deepEqual(res.body.plan.installments.map((i) => i.status), ["paid", "paid", "paid", "paid"]);
  // Paid in full with no plan: nothing about a plan.
  db.payment_plans = [];
  db.plan_installments = [];
  res = await api("/athlete/ath_1");
  assert.equal("plan" in res.body, false);
});

test("the plan's pay and card links are given only to the parent signed in to the athlete's account", async () => {
  reset();
  const plan = seedPlan({ paid: 1 });
  const links = (signedIn = true) => api("/athlete/ath_1/plan-links", { signedIn });
  // No session, and a session that is not this athlete's parent.
  assert.equal((await links(false)).status, 401);
  assert.equal((await links()).status, 403);
  db.athletes[0].parent_user_id = "someone_else";
  let res = await links();
  assert.equal(res.status, 403);
  assert.ok(!res.text.includes("sig="));
  // Staff and club sessions are not the parent either.
  role = "club_admin";
  assert.equal((await links()).status, 403);
  // The parent: a link for the next unpaid payment, and one for the card.
  db.athletes[0].parent_user_id = "user_1";
  res = await links();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    pay_url: `https://worker.invalid/plan/pay?p=${plan.id}&i=2&sig=${sign(`plan:${plan.id}:2`)}`,
    pay_number: 2,
    card_url: `https://worker.invalid/plan/card?p=${plan.id}&sig=${sign(`plan:${plan.id}:card`)}`
  });
  // A missed payment comes before the ones after it.
  installment(plan, 2).status = "missed";
  plan.status = "paused";
  assert.equal((await links()).body.pay_number, 2);
  // Nothing is opened at the processor by asking.
  assert.equal(stripeCalls.length, 0);
  // No open plan, no links.
  plan.status = "cancelled";
  assert.equal((await links()).status, 404);
  assert.equal((await api("/athlete/ath_missing/plan-links", { signedIn: true })).status, 404);
});

// --- Third review ----------------------------------------------------------------

test("the last payment taken by the run is recorded and receipted when the processor's report arrives, like any other", async () => {
  reset({ now: morning("2026-04-12") });
  const plan = seedPlan({ paid: 3 });
  await cron();
  assert.equal(charges().length, 1);
  assert.equal(plan.status, "complete");
  assert.equal(db.athletes[0].payment_status, "paid_full");
  const res = await webhook("payment_intent.succeeded", planPayment(plan, 4, { id: installment(plan, 4).stripe_payment_intent, extra: { plan_attempt: "1" } }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { received: true });
  assert.equal(staffAlerts().length, 0);
  assert.equal(db.payments.length, 1);
  assert.equal(db.payments[0].notes.includes("Not counted"), false);
  assert.deepEqual(parentEmails().map((m) => m.subject), ["PlayFund receipt: $162.50 for your payment plan with Test Club"]);
  assert.ok(parentEmails()[0].html.includes("This was the last of your 4 payments. Nothing else is due."));
  // Delivered again: nothing more.
  await webhook("payment_intent.succeeded", planPayment(plan, 4, { id: installment(plan, 4).stripe_payment_intent, extra: { plan_attempt: "1" } }));
  assert.equal(emails.length, 1);
  assert.equal(db.payments.length, 1);
  // A different payment for a finished plan is still set aside for a person.
  const other = await webhook("payment_intent.succeeded", planPayment(plan, 4, { id: "pi_other" }));
  assert.equal(other.body.plan, "duplicate");
  assert.equal(staffAlerts().length, 1);
});

test("the last payment found paid on a pay page by the run is receipted when the processor's report arrives", async () => {
  reset({ now: morning("2026-04-12") });
  const plan = seedPlan({ paid: 3 });
  await payLink(plan, 4);
  payPage("cs_1", "pi_page");
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(plan.status, "complete");
  assert.equal(db.payments.length, 1, "the run put the payment on record");
  const res = await webhook("payment_intent.succeeded", planPayment(plan, 4, { id: "pi_page", extra: { plan_source: "link" } }));
  assert.deepEqual(res.body, { received: true });
  assert.equal(staffAlerts().length, 0);
  assert.equal(db.payments.length, 1);
  assert.ok(db.payments[0].stripe_event_id);
  assert.equal(parentEmails().length, 1);
  assert.ok(parentEmails()[0].subject.startsWith("PlayFund receipt: "));
  assert.equal(db.athletes[0].payment_status, "paid_full");
});

test("a last payment whose report stopped after the plan was complete is finished by the next delivery", async () => {
  reset({ now: morning("2026-04-12") });
  const plan = seedPlan({ paid: 3 });
  dbFails = (table, method) => table === "athletes" && method === "PATCH";
  assert.equal((await webhook("payment_intent.succeeded", planPayment(plan, 4), "evt_last")).status, 500);
  assert.equal(plan.status, "complete");
  assert.equal(db.athletes[0].payment_status, "plan_active");
  assert.equal(emails.length, 0);
  dbFails = null;
  const again = await webhook("payment_intent.succeeded", planPayment(plan, 4), "evt_last");
  assert.deepEqual(again.body, { received: true });
  assert.equal(db.athletes[0].payment_status, "paid_full");
  assert.equal(staffAlerts().length, 0);
  assert.equal(parentEmails().length, 1);
  assert.equal(db.payments.length, 1);
});

test("the limit on emails counts what the same run sent a moment ago, with the clock moving", async () => {
  reset({ now: morning("2026-03-13") });
  seedPlan();
  for (const n of [2, 3]) {
    db.athletes.push({ id: `ath_${n}`, name: `Child ${n}`, team_id: "team_1", club_id: "club_1", parent_email: "parent@family.invalid" });
    seedPlan({ athlete: `ath_${n}` });
  }
  // Time passes with every request, so each email is stamped later than
  // the moment the run began.
  dbFails = () => {
    mock.timers.tick(700);
    return false;
  };
  await cron();
  assert.equal(parentEmails().length, 2);
  assert.equal(db.plan_installments.filter((i) => i.reminder_sent_at).length, 2);
  // A dry run counts the ones it would send in the same way.
  reset({ now: morning("2026-03-13") });
  seedPlan();
  for (const n of [2, 3]) {
    db.athletes.push({ id: `ath_${n}`, name: `Child ${n}`, team_id: "team_1", club_id: "club_1", parent_email: "parent@family.invalid" });
    seedPlan({ athlete: `ath_${n}` });
  }
  const dry = await api("/admin/run-plan-sweep?dry=1", { method: "POST", signedIn: true });
  assert.deepEqual(dry.body.actions.map((a) => a.type), ["email_reminder", "email_reminder", "email_held"]);
});

test("the limit on emails counts the family's finished and cancelled plans too", async () => {
  for (const status of ["complete", "cancelled"]) {
    reset({ now: morning("2026-03-13") });
    // An older child's plan, now over, had two emails this week.
    db.athletes.push({ id: "ath_2", name: "Child 2", team_id: "team_1", club_id: "club_1", parent_email: "parent@family.invalid" });
    const over = seedPlan({ athlete: "ath_2", start: "2026-01-20", paid: 4 });
    over.status = status;
    installment(over, 4).failed_email_sent_at = morning("2026-03-09");
    over.paused_email_sent_at = morning("2026-03-11");
    const plan = seedPlan();
    await cron();
    assert.equal(emails.length, 0, status);
    assert.equal(installment(plan, 2).reminder_sent_at, null, status);
    // Another family's finished plan does not count.
    over.parent_email = "other@family.invalid";
    await cron();
    assert.equal(parentEmails().length, 1, status);
  }
  // If those earlier emails cannot be read, nothing is sent and staff hear of it.
  reset({ now: morning("2026-03-13") });
  const plan = seedPlan();
  dbFails = (table, method, sent, u) => table === "plan_installments" && method === "GET" && u.searchParams.has("or");
  await cron();
  assert.equal(parentEmails().length, 0);
  assert.equal(installment(plan, 2).reminder_sent_at, null);
  assert.ok(staffAlerts()[0].html.includes("Earlier emails to families could not be read, so no email was sent on this run."));
});

test("when two payments are due in one run and the first is declined, the second is not charged", async () => {
  // The run was not made for a month: payments 2 and 3 are both due.
  reset({ now: morning("2026-04-01") });
  let plan = seedPlan();
  await cron();
  assert.deepEqual(charges().map((c) => c.params["metadata[installment]"]), ["2", "3"], "with a good card both are taken");
  reset({ now: morning("2026-04-01") });
  plan = seedPlan();
  stripeReply = declining;
  await cron();
  assert.deepEqual(charges().map((c) => c.params["metadata[installment]"]), ["2"]);
  assert.deepEqual([installment(plan, 3).status, installment(plan, 3).attempts], ["due", 0]);
  // The same when the first could not be made at all.
  reset({ now: morning("2026-04-01") });
  plan = seedPlan();
  stripeReply = (call) => (call.method === "POST" && call.path === "/payment_intents" ? { status: 500, data: { error: { type: "api_error" } } } : processor(call));
  await cron();
  assert.equal(charges().length, 1);
  assert.equal(installment(plan, 3).attempts, 0);
  // And on the days after, while the first is still not settled.
  setNow(morning("2026-04-02"));
  await cron();
  assert.deepEqual(charges().map((c) => c.params["metadata[installment]"]), ["2", "2"]);
});

test("a payment is charged only after a reminder the email service accepted", async () => {
  // The email service refuses the reminder.
  reset({ now: morning("2026-03-13") });
  let plan = seedPlan();
  mailFails = (m) => !/^ACTION NEEDED/.test(m.subject);
  await cron();
  assert.equal(refusedEmails.length, 1);
  assert.deepEqual([installment(plan, 2).reminder_sent_at, installment(plan, 2).reminder_claimed_at], [null, null]);
  // It is tried again on the next run, and nothing is charged on the due date.
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(refusedEmails.length, 2);
  assert.equal(charges().length, 0);
  // When it does go, the charge is two days after that.
  mailFails = null;
  setNow(morning("2026-03-16"));
  await cron();
  assert.ok(parentEmails()[0].html.includes("will be charged on Mar 18, 2026."));
  setNow(morning("2026-03-17"));
  await cron();
  assert.equal(charges().length, 0);
  setNow(morning("2026-03-18"));
  await cron();
  assert.equal(charges().length, 1);

  // Refused, and the claim could not be taken off either: still not
  // counted as sent, left alone for the rest of the day, tried the next.
  reset({ now: morning("2026-03-13") });
  plan = seedPlan();
  mailFails = (m) => !/^ACTION NEEDED/.test(m.subject);
  dbFails = (table, method, sent) => table === "plan_installments" && method === "PATCH" && "reminder_claimed_at" in sent && sent.reminder_claimed_at === null;
  await cron();
  assert.equal(installment(plan, 2).reminder_sent_at, null);
  assert.ok(installment(plan, 2).reminder_claimed_at);
  await cron();
  assert.equal(refusedEmails.length, 1, "not sent twice on one day");
  setNow(morning("2026-03-15"));
  mailFails = null;
  dbFails = null;
  await cron();
  assert.equal(charges().length, 0);
  assert.equal(parentEmails().length, 1);
  assert.ok(installment(plan, 2).reminder_sent_at);

  // Accepted, but that could not be written: not charged, and staff are told.
  reset({ now: morning("2026-03-13") });
  plan = seedPlan();
  dbFails = (table, method, sent) => table === "plan_installments" && method === "PATCH" && !!sent.reminder_sent_at;
  await cron();
  assert.equal(parentEmails().length, 1);
  assert.equal(installment(plan, 2).reminder_sent_at, null);
  assert.ok(staffAlerts()[0].html.includes(`Plan ${plan.id}, payment 2: The reminder was sent but that could not be recorded, so this payment is not being charged.`));
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges().length, 0);
});

test("staff cannot cancel a plan with an automatic charge whose outcome is not on record until it has been looked up", async () => {
  const arrange = () => {
    reset({ now: morning("2026-03-16") });
    const plan = seedPlan();
    Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", first_attempt_at: morning("2026-03-15"), last_attempt_at: morning("2026-03-15"), attempt_customer: "cus_parent", stripe_payment_intent: "pi_lost" });
    return plan;
  };
  const cancel = (plan) => api(`/admin/plans/${plan.id}/cancel`, { method: "POST", signedIn: true });
  // It went through: it is recorded, and the plan is not cancelled.
  let plan = arrange();
  held.payments.pi_lost = { id: "pi_lost", status: "succeeded" };
  let res = await cancel(plan);
  assert.equal(res.status, 409);
  assert.deepEqual([plan.status, installment(plan, 2).status], ["active", "paid"]);
  assert.equal(db.payments.length, 1);
  // The processor cannot say.
  plan = arrange();
  stripeReply = (call) => (call.method === "GET" && call.path.startsWith("/payment_intents") ? { status: 500, data: { error: {} } } : processor(call));
  res = await cancel(plan);
  assert.equal(res.status, 502);
  assert.equal(plan.status, "active");
  // It did not go through: the plan is cancelled.
  plan = arrange();
  held.payments.pi_lost = { id: "pi_lost", status: "requires_payment_method" };
  res = await cancel(plan);
  assert.equal(res.status, 200);
  assert.equal(plan.status, "cancelled");
});

test("when marking a payment paid matches nothing, what is stored decides", async () => {
  // The same payment was written a moment before by something else.
  reset({ now: morning("2026-03-15") });
  let plan = seedPlan();
  once((table, method, sent) => table === "plan_installments" && method === "PATCH" && sent.status === "paid",
    () => Object.assign(installment(plan, 2), { status: "paid", stripe_payment_intent: "pi_2" }));
  let res = await webhook("payment_intent.succeeded", planPayment(plan, 2));
  assert.deepEqual(res.body, { received: true });
  assert.equal(staffAlerts().length, 0);
  assert.equal(parentEmails().length, 1);
  // Another payment paid it a moment before: this one is not the plan's.
  reset({ now: morning("2026-03-15") });
  plan = seedPlan();
  once((table, method, sent) => table === "plan_installments" && method === "PATCH" && sent.status === "paid",
    () => Object.assign(installment(plan, 2), { status: "paid", stripe_payment_intent: "pi_first" }));
  res = await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_second" }));
  assert.equal(res.status, 200);
  assert.equal(res.body.plan, "duplicate");
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_first");
  assert.deepEqual(staffAlerts().map((m) => m.subject), ["ACTION NEEDED: a plan payment was taken twice and needs a refund"]);
  assert.equal(parentEmails().length, 0);
  // It disappeared altogether: an error, so it is delivered again.
  reset({ now: morning("2026-03-15") });
  plan = seedPlan();
  once((table, method, sent) => table === "plan_installments" && method === "PATCH" && sent.status === "paid",
    () => { db.plan_installments = db.plan_installments.filter((i) => i.number !== 2); });
  assert.equal((await webhook("payment_intent.succeeded", planPayment(plan, 2))).status, 500);
});

// --- The run's request budget ------------------------------------------------------

// Twelve families, each with a payment due today and reminded.
function seedMany(count) {
  const plans = [];
  for (let n = 1; n <= count; n++) {
    const id = `ath_b${String(n).padStart(2, "0")}`;
    db.athletes.push({ id, name: `Athlete ${n}`, team_id: "team_1", club_id: "club_1", parent_email: `family${n}@family.invalid` });
    plans.push(seedPlan({ athlete: id, email: `family${n}@family.invalid`, id: `plan_b${String(n).padStart(2, "0")}` }));
  }
  return plans;
}
const sweep = (query = "") => api(`/admin/run-plan-sweep${query}`, { method: "POST", signedIn: true });

test("three runs on a small budget handle every plan exactly once, and nothing is charged twice", async () => {
  reset({ now: "2026-03-15T14:00:00Z" });
  const plans = seedMany(12);
  const done = [];
  for (const hour of [14, 15, 16]) {
    setNow(`2026-03-15T${hour}:00:00Z`);
    const before = fetches;
    const run = await sweep();
    // Two of the requests are the staff sign-in, outside the run.
    assert.ok(run.body.requests.used <= 43, `the run at ${hour}:00 made ${run.body.requests.used} requests`);
    assert.equal(fetches - before - 2, run.body.requests.used, "every request the run made was counted");
    assert.equal(run.body.requests.budget, 45);
    done.push(run.body.actions.filter((a) => a.type === "charge").map((a) => a.plan_id));
    assert.equal(run.body.left_over.count, 12 - done.flat().length);
    assert.deepEqual(run.body.left_over.plan_ids, plans.map((p) => p.id).slice(done.flat().length));
    assert.equal(run.body.errors.length, 0);
  }
  assert.deepEqual(done.map((d) => d.length), [5, 5, 2]);
  assert.deepEqual(done.flat(), plans.map((p) => p.id), "each plan once, in order");
  assert.equal(charges().length, 12);
  assert.equal(new Set(charges().map((c) => c.headers["Idempotency-Key"])).size, 12);
  for (const plan of plans) assert.deepEqual([installment(plan, 2).status, installment(plan, 2).attempts], ["paid", 1]);
  // A fourth and fifth run find nothing to do, and ask only for the plans.
  for (const hour of [17, 18]) {
    setNow(`2026-03-15T${hour}:00:00Z`);
    const run = await sweep();
    assert.deepEqual([run.body.actions.length, run.body.left_over.count, run.body.requests.used], [0, 0, 4]);
  }
  assert.equal(charges().length, 12);
  assert.equal(parentEmails().length, 0);
});

test("plans the run did not reach are in the staff email only after the last run of the day", async () => {
  reset({ now: "2026-03-15T14:00:00Z" });
  const plans = seedMany(12);
  await cron();
  assert.equal(charges().length, 5);
  assert.equal(emails.length, 0, "seven are left, and there are runs still to come");
  setNow("2026-03-15T18:00:00Z");
  const before = fetches;
  await cron();
  assert.equal(charges().length, 10);
  assert.ok(fetches - before <= 45, "the run and its email together stay inside the budget");
  assert.equal(staffAlerts().length, 1);
  assert.ok(staffAlerts()[0].html.includes("2 plans with something to do today were not reached by the last run of the day."));
  assert.ok(staffAlerts()[0].html.includes(`Not reached: ${plans[10].id}, ${plans[11].id}`));
  assert.equal(staffAlerts()[0].html.includes("Athlete"), false);
  // The next day's first run takes them.
  setNow("2026-03-16T14:00:00Z");
  await cron();
  assert.equal(charges().length, 12);
});

test("the budget comes from the setting, and a run that cannot afford a plan starts none", async () => {
  reset({ now: "2026-03-15T14:00:00Z" });
  seedMany(3);
  const run = async (budget) => {
    const waiting = [];
    const before = fetches;
    await worker.scheduled({ cron: "0 14-18 * * *", scheduledTime: Date.now() }, { ...ENV, PLAN_RUN_REQUEST_BUDGET: budget }, { waitUntil: (p) => waiting.push(p) });
    await Promise.all(waiting);
    return fetches - before;
  };
  // Too small for one plan: the plans are read and nothing else happens.
  assert.equal(await run("12"), 4);
  assert.equal(charges().length, 0);
  // Room for exactly one.
  await run("24");
  assert.equal(charges().length, 1);
  // Not a number: the default.
  await run("lots");
  assert.equal(charges().length, 3);
  // With plenty, many plans go in one run.
  reset({ now: "2026-03-15T14:00:00Z" });
  seedMany(12);
  await run("1000");
  assert.equal(charges().length, 12);
});

test("a run that is out of requests partway through a plan stops there, and the next run carries on", async () => {
  reset({ now: "2026-03-15T14:00:00Z" });
  const [plan] = seedMany(1);
  // An attempt from yesterday with no outcome on record, and a parent with
  // many other payments, so looking for it takes ten requests. Then a pay
  // page is opened mid-run, and it all has to be looked up a second time.
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "error", first_attempt_at: morning("2026-03-14"), last_attempt_at: morning("2026-03-14"), attempt_customer: "cus_parent" });
  for (let n = 1; n <= 27; n++) held.payments[`pi_else_${n}`] = { id: `pi_else_${n}`, status: "succeeded", customer: "cus_parent", created: Date.parse(morning("2026-03-14")) / 1000, metadata: { plan_id: "another", installment: "2" } };
  held.pageSize = 3;
  once(rereadsPlan, () => {
    held.sessions.cs_late = { id: "cs_late", status: "open" };
    installment(plan, 2).checkout_session = "cs_late";
  });
  const waiting = [];
  const before = fetches;
  await worker.scheduled({ cron: "0 14-18 * * *", scheduledTime: Date.now() }, { ...ENV, PLAN_RUN_REQUEST_BUDGET: "24" }, { waitUntil: (p) => waiting.push(p) });
  await Promise.all(waiting);
  // It stopped two short of the budget, which is what the email to staff
  // would need, and made no request after that.
  assert.equal(fetches - before, 22);
  assert.equal(charges().length, 0);
  assert.equal(installment(plan, 2).attempts, 1);
  assert.equal(unexpected.length, 0);
  // With room, the lookup finishes and the attempt is made, once.
  dbFails = null;
  setNow("2026-03-15T15:00:00Z");
  await cron(undefined, { ...ENV, PLAN_RUN_REQUEST_BUDGET: "200" });
  assert.equal(charges().length, 1);
  assert.equal(installment(plan, 2).status, "paid");
});

test("charges come first, then missed payments and pauses, then emails, and a dry run says how many requests it would take", async () => {
  reset({ now: morning("2026-03-30") });
  const add = (n, email) => {
    db.athletes.push({ id: `ath_${n}`, name: `Child ${n}`, team_id: "team_1", club_id: "club_1", parent_email: email });
    return `ath_${n}`;
  };
  // In the order the database gives them: a reminder to send, a payment
  // to mark missed, a charge to make, and a plan with nothing to do.
  const reminder = seedPlan({ start: "2026-03-04", athlete: add(2, "two@family.invalid"), email: "two@family.invalid", id: "plan_a" });
  installment(reminder, 2).status = "paid";
  const missed = seedPlan({ athlete: add(3, "three@family.invalid"), email: "three@family.invalid", id: "plan_b" });
  Object.assign(installment(missed, 2), { status: "failed_retrying", attempts: 5, attempt_state: "declined", first_attempt_at: morning("2026-03-15"), last_attempt_at: morning("2026-03-29"), failed_email_sent_at: morning("2026-03-15"), retry_email_sent_at: morning("2026-03-22") });
  const charge = seedPlan({ start: "2026-03-02", athlete: add(4, "four@family.invalid"), email: "four@family.invalid", id: "plan_c" });
  installment(charge, 2).status = "paid";
  const idle = seedPlan({ start: "2026-03-20", athlete: add(5, "five@family.invalid"), email: "five@family.invalid", id: "plan_d" });
  const dry = await sweep("?dry=1");
  assert.deepEqual(dry.body.actions.map((a) => `${a.plan_id} ${a.type}`), [
    "plan_c charge", "plan_b mark_missed", "plan_b pause_plan", "plan_b email_paused", "plan_a email_reminder"
  ]);
  // The plans, their payments, athletes and clubs, and the recent emails:
  // six requests to work it out. Then what each action would take.
  assert.deepEqual(dry.body.requests, { budget: 45, used: 6, would_need: 6 + 6 + 3 + 2 + 3 + 5 });
  assert.equal(stripeCalls.length, 0);
  assert.equal(emails.length, 0);
  // The real run does them in that order, and uses about that many.
  const real = await sweep();
  assert.deepEqual(real.body.actions.map((a) => `${a.plan_id} ${a.type}`), dry.body.actions.map((a) => `${a.plan_id} ${a.type}`));
  assert.ok(Math.abs(real.body.requests.used - dry.body.requests.would_need) <= 3, `used ${real.body.requests.used}`);
  assert.equal(idle.status, "active");
});

// --- Declines not to be tried again --------------------------------------------

// The processor declines the card with the given reason and advice, and
// keeps the declined payment.
const decliningWith = (error) => (call) => {
  if (call.method === "POST" && call.path === "/payment_intents") {
    const id = `pi_declined_${Object.keys(held.payments).length + 1}`;
    held.payments[id] = { id, status: "requires_payment_method", key: call.headers["Idempotency-Key"] };
    return { status: 402, data: { error: { type: "card_error", code: "card_declined", message: "Your card was declined.", ...error, payment_intent: { id } } } };
  }
  return processor(call);
};
// Runs the daily run twice on each day from `from` to `to` (days after Mar
// 15, 2026) and returns the days payment 2 was charged on and the subjects
// of the emails each day.
async function dayByDay(from, to) {
  const tried = {};
  const written = {};
  for (let day = from; day <= to; day++) {
    const before = [charges().length, emails.length];
    setNow(morning(`2026-03-${String(15 + day).padStart(2, "0")}`));
    await cron();
    await cron();
    const second = charges().slice(before[0]).filter((c) => c.params["metadata[installment]"] === "2");
    if (second.length) tried[day] = second.length;
    if (emails.length > before[1]) written[day] = emails.slice(before[1]).map((m) => m.subject);
  }
  return { tried, written };
}
const DIDNT_GO_THROUGH = "A payment didn't go through on your payment plan with Test Club";

test("a decline that must not be tried again is never retried on that card, and everything else goes on as before", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const inst = installment(plan, 2);
  stripeReply = decliningWith({ decline_code: "stolen_card" });
  await cron();
  assert.deepEqual([inst.status, inst.attempts, inst.attempt_state, inst.stripe_payment_intent], ["failed_retrying", 1, "declined", "pi_declined_1"]);
  assert.equal(inst.last_error, "card_not_retried:pm_card");
  assert.deepEqual(emails.map((m) => m.subject), [DIDNT_GO_THROUGH]);

  // The same days as any other decline, with no charge on any of them.
  const { tried, written } = await dayByDay(1, 14);
  assert.deepEqual(tried, {});
  assert.equal(charges().length, 1, "the one charge that was declined");
  assert.equal(inst.attempts, 1);
  assert.deepEqual(written, { 7: [DIDNT_GO_THROUGH] });
  assert.equal(plan.status, "active", "not paused until the grace period is over");
  // Both emails carry the pay link and the link to change the card.
  for (const mail of emails) {
    assert.ok(mail.html.includes(`/plan/pay?p=${plan.id}&amp;i=2&amp;sig=`));
    assert.ok(mail.html.includes(`/plan/card?p=${plan.id}&amp;sig=`));
  }
  // The day after the grace period it is missed and the plan paused.
  setNow(morning("2026-03-30"));
  await cron();
  assert.equal(inst.status, "missed");
  assert.equal(plan.status, "paused");
  assert.equal(emails[emails.length - 1].subject, "Your payment plan with Test Club is paused");
  assert.equal(charges().length, 1);
  assert.equal(staffAlerts().length, 0);
});

test("the advice not to try again is enough, whatever reason comes with it", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  stripeReply = decliningWith({ decline_code: "generic_decline", advice_code: "do_not_try_again" });
  await cron();
  assert.equal(installment(plan, 2).last_error, "card_not_retried:pm_card");
  assert.deepEqual((await dayByDay(1, 14)).tried, {});

  // Advice to try later, or none, is retried as it always was.
  for (const advice_code of ["try_again_later", null]) {
    reset({ now: morning("2026-03-15") });
    const other = seedPlan();
    stripeReply = decliningWith({ decline_code: "insufficient_funds", advice_code });
    await cron();
    assert.equal(installment(other, 2).last_error, null);
    assert.deepEqual((await dayByDay(1, 14)).tried, { 3: 1, 7: 1, 10: 1, 14: 1 }, String(advice_code));
  }
});

test("when the parent saves a different card, the retry days still to come are tried on it", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const inst = installment(plan, 2);
  stripeReply = decliningWith({ decline_code: "lost_card", advice_code: "do_not_try_again" });
  await cron();
  assert.deepEqual((await dayByDay(1, 7)).tried, {});

  // Day 8: a different card is saved through the link.
  setNow(morning("2026-03-23"));
  stripeReply = processor;
  await webhook("setup_intent.succeeded", { id: "seti_1", customer: "cus_new", payment_method: "pm_new", metadata: { athlete_id: "ath_1", payment_choice: "plan", plan_id: plan.id } });
  assert.equal(plan.stripe_payment_method, "pm_new");
  assert.equal(inst.last_error, "card_changed:2026-03-23");
  // The same card reported saved again changes nothing more.
  await webhook("setup_intent.succeeded", { id: "seti_1", customer: "cus_new", payment_method: "pm_new", metadata: { athlete_id: "ath_1", payment_choice: "plan", plan_id: plan.id } });
  assert.equal(inst.last_error, "card_changed:2026-03-23");
  // Nothing is charged that day or the next: day 3 and day 7 are not made
  // up. Day 10 is tried, on the new card.
  const { tried } = await dayByDay(8, 10);
  assert.deepEqual(tried, { 10: 1 });
  const retry = charges()[charges().length - 1];
  assert.deepEqual([retry.params.customer, retry.params.payment_method], ["cus_new", "pm_new"]);
  assert.equal(retry.headers["Idempotency-Key"], `plan-${plan.id}-2-2`);
  assert.equal(inst.status, "paid");
  assert.equal(inst.last_error, null);
});

test("a new card that is declined the ordinary way is retried on the days left, and one that must not be tried again is stopped too", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const inst = installment(plan, 2);
  stripeReply = decliningWith({ decline_code: "pickup_card" });
  await cron();
  setNow(morning("2026-03-17"));
  await webhook("setup_intent.succeeded", { id: "seti_1", customer: "cus_new", payment_method: "pm_new", metadata: { athlete_id: "ath_1", payment_choice: "plan", plan_id: plan.id } });
  stripeReply = decliningWith({ decline_code: "insufficient_funds" });
  assert.deepEqual((await dayByDay(2, 9)).tried, { 3: 1, 7: 1 });
  assert.equal(inst.last_error, null);
  // Day 10: this card too must not be tried again. Day 14 passes.
  stripeReply = decliningWith({ decline_code: "revocation_of_authorization" });
  assert.deepEqual((await dayByDay(10, 14)).tried, { 10: 1 });
  assert.equal(inst.last_error, "card_not_retried:pm_new");
  assert.equal(inst.attempts, 4);
});

test("if the change of card could not be noted on the payment, the old note stops nothing", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const inst = installment(plan, 2);
  stripeReply = decliningWith({ decline_code: "stolen_card" });
  await cron();
  setNow(morning("2026-03-23"));
  dbFails = (table, method) => table === "plan_installments" && method === "PATCH";
  const saved = await webhook("setup_intent.succeeded", { id: "seti_1", customer: "cus_new", payment_method: "pm_new", metadata: { athlete_id: "ath_1", payment_choice: "plan", plan_id: plan.id } });
  dbFails = null;
  assert.equal(saved.status, 200, "the card itself was saved");
  assert.equal(inst.last_error, "card_not_retried:pm_card");
  stripeReply = processor;
  await cron();
  assert.equal(charges().length, 2);
  assert.equal(charges()[1].params.payment_method, "pm_new", "never the card that must not be tried again");
  assert.equal(inst.status, "paid");
});

test("a payment through the link still works after a decline that must not be tried again", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const inst = installment(plan, 2);
  stripeReply = decliningWith({ decline_code: "transaction_not_allowed" });
  await cron();
  stripeReply = processor;
  setNow(morning("2026-03-20"));
  const res = await payLink(plan, 2);
  assert.equal(res.status, 303);
  assert.equal(sessions().length, 1);
  payPage("cs_1", "pi_link");
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_link", customer: "cus_new", payment_method: "pm_new", extra: { plan_source: "link" } }));
  assert.deepEqual([inst.status, inst.last_error, inst.stripe_payment_intent], ["paid", null, "pi_link"]);
  assert.deepEqual([plan.status, plan.stripe_payment_method], ["active", "pm_new"]);
  // Nothing is retried afterwards.
  assert.deepEqual((await dayByDay(6, 10)).tried, {});
});

test("the processor's own report of the decline keeps the note, and writes it when the run never heard the outcome", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  const inst = installment(plan, 2);
  stripeReply = decliningWith({ decline_code: "stolen_card" });
  await cron();
  const report = (error) => planPayment(plan, 2, { id: "pi_declined_1", amount_received: 0, extra: { plan_attempt: "1" }, last_payment_error: error });
  await webhook("payment_intent.payment_failed", report({ type: "card_error", code: "card_declined", decline_code: "stolen_card", advice_code: "do_not_try_again", payment_method: { id: "pm_card" } }));
  assert.equal(inst.last_error, "card_not_retried:pm_card");

  // The run made the attempt and never heard how it ended.
  reset({ now: morning("2026-03-15") });
  const second = seedPlan();
  Object.assign(installment(second, 2), { attempts: 1, attempt_state: "open", last_attempt_at: morning("2026-03-15") });
  held.payments.pi_declined = { id: "pi_declined", status: "requires_payment_method" };
  await webhook("payment_intent.payment_failed", planPayment(second, 2, {
    id: "pi_declined", amount_received: 0, extra: { plan_attempt: "1" },
    last_payment_error: { type: "card_error", code: "card_declined", decline_code: "generic_decline", advice_code: "do_not_try_again" }
  }));
  assert.deepEqual([installment(second, 2).status, installment(second, 2).last_error], ["failed_retrying", "card_not_retried:pm_card"]);
  assert.deepEqual((await dayByDay(1, 14)).tried, {});
});

test("no email about a declined payment says why it was declined", async () => {
  const REASONS = [
    { decline_code: "stolen_card", advice_code: "do_not_try_again", message: "Your card was reported stolen." },
    { decline_code: "lost_card", message: "Your card was reported lost." },
    { decline_code: "insufficient_funds", advice_code: "try_again_later", message: "Your card has insufficient funds." },
    { decline_code: "generic_decline", message: "Your card was declined." }
  ];
  const bodies = [];
  for (const reason of REASONS) {
    reset({ now: morning("2026-03-15") });
    const plan = seedPlan();
    stripeReply = decliningWith(reason);
    await cron();
    await webhook("payment_intent.payment_failed", planPayment(plan, 2, { id: "pi_declined_1", amount_received: 0, extra: { plan_attempt: "1" }, last_payment_error: { type: "card_error", code: "card_declined", ...reason } }));
    setNow(morning("2026-03-22"));
    await cron();
    setNow(morning("2026-03-30"));
    await cron();
    assert.deepEqual(parentEmails().map((m) => m.subject), [DIDNT_GO_THROUGH, DIDNT_GO_THROUGH, "Your payment plan with Test Club is paused"], reason.decline_code);
    for (const mail of parentEmails()) {
      const text = `${mail.subject} ${mail.html}`.toLowerCase();
      for (const word of [reason.decline_code, reason.advice_code, reason.message, "card_declined", "decline", "stolen", "lost", "insufficient", "funds", "fraud", "issuer", "do not try", "not be tried"]) {
        if (word) assert.equal(text.includes(String(word).toLowerCase()), false, `${reason.decline_code}: "${word}" in "${mail.subject}"`);
      }
    }
    bodies.push(parentEmails().map((m) => m.html));
  }
  // Word for word the same whatever the reason was, and true whether or
  // not the card will be tried again.
  for (const other of bodies.slice(1)) assert.deepEqual(other, bodies[0]);
  for (const html of bodies[0].slice(0, 2)) {
    assert.ok(html.includes("You can pay it now with any card, and that card will be used for the payments still to come. We may also try the card we have again."));
    assert.equal(html.includes("coming days"), false);
  }
});

// --- A plan on hold for a dispute ------------------------------------------------

// A dispute as the processor reports it.
const dispute = (paymentIntent, fields = {}) => ({
  id: "dp_1", object: "dispute", amount: 16251, charge: "ch_1", payment_intent: paymentIntent, reason: "general", status: "needs_response", metadata: {}, ...fields
});
// The processor, with the disputes it holds: { id: status }.
const withDisputes = (statuses) => (call) => {
  const found = call.method === "GET" && call.path.match(/^\/disputes\/([^/?]+)$/);
  if (found && statuses[found[1]]) return { data: { id: found[1], object: "dispute", status: statuses[found[1]] } };
  return processor(call);
};
const disputeLookups = () => stripeCalls.filter((c) => c.path.startsWith("/disputes/"));
const resume = (plan) => api(`/admin/plans/${plan.id}/resume-after-dispute`, { method: "POST", signedIn: true });
// A plan whose first payment is on record as pi_1.
function seedPaidPlan(options) {
  const plan = seedPlan(options);
  installment(plan, 1).stripe_payment_intent = "pi_1";
  return plan;
}

test("a dispute on a plan payment puts the plan on hold: no reminder, no charge, staff told, the parent not", async () => {
  reset({ now: morning("2026-03-12") });
  const plan = seedPaidPlan();
  const before = JSON.stringify([plan, db.athletes]);
  const res = await webhook("charge.dispute.created", dispute("pi_1"));
  assert.deepEqual([res.status, res.body], [200, { received: true, plan_dispute: "held" }]);
  assert.equal(installment(plan, 1).last_error, "dispute_open:dp_1");
  assert.equal(JSON.stringify([plan, db.athletes]), before, "the plan and the athlete are as they were");
  // Staff are told, with ids and the amount and nobody's name.
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].to, ["admin@playfundai.com"]);
  assert.equal(emails[0].subject, "ACTION NEEDED: a payment on a plan is under dispute, and the plan's automatic charges are on hold");
  for (const part of [`Plan: ${plan.id}, payment 1 of 4`, "Amount disputed: $162.51", "Dispute at the processor: dp_1"]) assert.ok(emails[0].html.includes(part), part);
  for (const secret of ["Test Athlete", "parent@family.invalid", "Test Club", "cus_parent", "pm_card"]) assert.equal(emails[0].html.includes(secret), false, secret);

  // The reminder day, the due date and the weeks after it: nothing goes
  // to the parent and nothing is charged.
  for (const date of ["2026-03-13", "2026-03-15", "2026-03-18", "2026-03-29", "2026-04-12", "2026-04-30"]) {
    setNow(morning(date));
    await cron();
    await cron();
  }
  assert.equal(charges().length, 0);
  assert.equal(stripeCalls.length, 0);
  assert.equal(parentEmails().length, 0);
  assert.equal(staffAlerts().length, 1, "told once, not on every run");
  assert.equal(plan.status, "active");
  assert.equal(db.athletes[0].payment_status, "plan_active");
  assert.deepEqual([2, 3, 4].map((n) => [installment(plan, n).status, installment(plan, n).attempts, installment(plan, n).reminder_sent_at]), [["due", 0, null], ["due", 0, null], ["due", 0, null]]);
});

test("the parent's page is the same while the plan is on hold, and the pay link still works", async () => {
  reset({ now: morning("2026-03-12") });
  const plan = seedPaidPlan();
  const page = (await api("/athlete/ath_1")).text;
  await webhook("charge.dispute.created", dispute("pi_1"));
  assert.equal((await api("/athlete/ath_1")).text, page);
  const res = await payLink(plan, 2);
  assert.equal(res.status, 303);
  payPage("cs_1", "pi_link");
  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_link", extra: { plan_source: "link" } }));
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(installment(plan, 1).last_error, "dispute_open:dp_1", "paying another payment does not lift the hold");
  assert.deepEqual(parentEmails().map((m) => m.subject), ["PlayFund receipt: $162.50 for your payment plan with Test Club"]);
});

test("a retry already under way stops while the plan is on hold, and the payment still becomes missed on its day", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPaidPlan();
  stripeReply = declining;
  await cron();
  assert.equal(charges().length, 1);
  await webhook("charge.dispute.created", dispute("pi_1"));
  const { tried } = await dayByDay(1, 14);
  assert.deepEqual(tried, {});
  assert.equal(charges().length, 1);
  assert.equal(plan.status, "active");
  setNow(morning("2026-03-30"));
  await cron();
  assert.deepEqual([installment(plan, 2).status, plan.status], ["missed", "paused"]);
});

test("when the dispute is over the plan stays on hold until staff resume it", async () => {
  reset({ now: morning("2026-03-12") });
  const plan = seedPaidPlan();
  await webhook("charge.dispute.created", dispute("pi_1"));
  const closed = await webhook("charge.dispute.closed", dispute("pi_1", { status: "won" }));
  assert.deepEqual(closed.body, { received: true, plan_dispute: "closed" });
  assert.equal(installment(plan, 1).last_error, "dispute_closed:dp_1:won");
  assert.equal(staffAlerts().length, 2);
  assert.equal(staffAlerts()[1].subject, "ACTION NEEDED: a dispute on a plan payment is over, and the plan's automatic charges are still on hold");
  assert.ok(staffAlerts()[1].html.includes("How it ended, in the processor&#39;s words: won"));
  assert.ok(staffAlerts()[1].html.includes(`To resume: POST /admin/plans/${plan.id}/resume-after-dispute`));
  for (const date of ["2026-03-13", "2026-03-15", "2026-03-20"]) {
    setNow(morning(date));
    await cron();
  }
  assert.equal(charges().length, 0);
  assert.equal(parentEmails().length, 0);

  // Staff resume it. Nothing is charged by that. The reminder goes on the
  // next run and the charge two days after it.
  const res = await resume(plan);
  assert.deepEqual([res.status, res.body], [200, { resumed: true, plan_id: plan.id, status: "active", reminded_again: [] }]);
  assert.equal(installment(plan, 1).last_error, null);
  assert.equal(disputeLookups().length, 0, "a dispute on record as over is not looked up");
  assert.equal(charges().length, 0);
  await cron();
  assert.deepEqual(parentEmails().map((m) => m.subject), ["Upcoming payment on your payment plan with Test Club"]);
  assert.ok(parentEmails()[0].html.includes("will be charged on Mar 22, 2026."));
  assert.equal(charges().length, 0);
  setNow(morning("2026-03-22"));
  await cron();
  assert.equal(charges().length, 1);
  assert.equal(installment(plan, 2).status, "paid");
});

test("a plan is not resumed while its dispute is open, and one whose closing was never reported is looked up", async () => {
  reset({ now: morning("2026-03-12") });
  const plan = seedPaidPlan();
  // Not on hold at all.
  assert.equal((await resume(plan)).status, 409);
  assert.equal((await api("/admin/plans/no_such_plan/resume-after-dispute", { method: "POST", signedIn: true })).status, 404);
  await webhook("charge.dispute.created", dispute("pi_1"));

  for (const status of ["needs_response", "under_review", "warning_needs_response", "warning_under_review", "appeal_needs_response", "appeal_under_review"]) {
    stripeReply = withDisputes({ dp_1: status });
    const open = await resume(plan);
    assert.equal(open.status, 409, status);
    assert.ok(open.body.error.includes("still open at the processor"));
    assert.equal(installment(plan, 1).last_error, "dispute_open:dp_1");
  }
  // The processor cannot say: nothing changes.
  stripeReply = processor;
  assert.equal((await resume(plan)).status, 502);
  assert.equal(installment(plan, 1).last_error, "dispute_open:dp_1");

  for (const status of ["won", "lost", "warning_closed", "prevented"]) {
    installment(plan, 1).last_error = "dispute_open:dp_1";
    stripeReply = withDisputes({ dp_1: status });
    const done = await resume(plan);
    assert.equal(done.status, 200, status);
    assert.equal(installment(plan, 1).last_error, null);
  }
  assert.deepEqual(disputeLookups().map((c) => [c.method, c.path]).filter(([method]) => method !== "GET"), [], "disputes are only ever read");
  assert.equal(charges().length, 0);
  assert.equal(parentEmails().length, 0);
});

test("a payment whose charge day passed during the hold is reminded again before it is charged", async () => {
  reset({ now: morning("2026-03-14") });
  const plan = seedPaidPlan();
  assert.ok(installment(plan, 2).reminder_sent_at, "reminded on Mar 13, before the dispute");
  await webhook("charge.dispute.created", dispute("pi_1"));
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges().length, 0);
  await webhook("charge.dispute.closed", dispute("pi_1", { status: "won" }));
  setNow(morning("2026-03-25"));
  const res = await resume(plan);
  assert.deepEqual(res.body.reminded_again, [2]);
  assert.equal(installment(plan, 2).reminder_sent_at, null);
  await cron();
  assert.equal(charges().length, 0, "not charged the moment it is resumed");
  assert.ok(parentEmails()[0].html.includes("will be charged on Mar 27, 2026."));
  setNow(morning("2026-03-27"));
  await cron();
  assert.equal(charges().length, 1);

  // Resumed before the charge day: the reminder already sent still stands.
  reset({ now: morning("2026-03-14") });
  const second = seedPaidPlan();
  await webhook("charge.dispute.created", dispute("pi_1", { status: "warning_needs_response" }));
  await webhook("charge.dispute.closed", dispute("pi_1", { status: "warning_closed" }));
  assert.deepEqual((await resume(second)).body.reminded_again, []);
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges().length, 1);
  assert.equal(parentEmails().length, 0);
});

test("a dispute reported twice, out of order, or already over is recorded once", async () => {
  reset({ now: morning("2026-03-12") });
  const plan = seedPaidPlan();
  await webhook("charge.dispute.created", dispute("pi_1"), "evt_d1");
  const again = await webhook("charge.dispute.created", dispute("pi_1"), "evt_d1");
  assert.equal(again.body.plan_dispute, "duplicate");
  assert.equal(staffAlerts().length, 1);
  await webhook("charge.dispute.closed", dispute("pi_1", { status: "lost" }));
  assert.equal((await webhook("charge.dispute.closed", dispute("pi_1", { status: "lost" }))).body.plan_dispute, "duplicate");
  // The report that it began, arriving after the report that it is over.
  assert.equal((await webhook("charge.dispute.created", dispute("pi_1"))).body.plan_dispute, "duplicate");
  assert.equal(installment(plan, 1).last_error, "dispute_closed:dp_1:lost");
  assert.equal(staffAlerts().length, 2);

  // Over before it was ever reported as open: still on hold for staff.
  reset({ now: morning("2026-03-12") });
  const second = seedPaidPlan();
  assert.equal((await webhook("charge.dispute.closed", dispute("pi_1", { status: "lost" }))).body.plan_dispute, "closed");
  assert.equal(installment(second, 1).last_error, "dispute_closed:dp_1:lost");
  reset({ now: morning("2026-03-12") });
  const third = seedPaidPlan();
  assert.equal((await webhook("charge.dispute.created", dispute("pi_1", { status: "prevented" }))).body.plan_dispute, "closed");
  assert.equal(installment(third, 1).last_error, "dispute_closed:dp_1:prevented");
  // A second dispute on the same payment takes the place of the first.
  await webhook("charge.dispute.created", dispute("pi_1", { id: "dp_2" }));
  assert.equal(installment(third, 1).last_error, "dispute_open:dp_2");
});

test("a dispute on a payment that is not a plan's changes nothing, and one that cannot be recorded is asked for again", async () => {
  reset({ now: morning("2026-03-12") });
  const plan = seedPaidPlan();
  const before = JSON.stringify(db);
  for (const object of [dispute("pi_other"), dispute(null), dispute("pi_1", { id: "not a reference" }), {}]) {
    const res = await webhook("charge.dispute.created", object);
    assert.deepEqual([res.status, res.body], [200, { received: true, plan_dispute: "none" }]);
  }
  assert.equal(JSON.stringify(db), before);
  assert.equal(emails.length, 0);
  // The payment is given expanded: its reference is still read.
  dbFails = (table, method) => table === "plan_installments" && method === "PATCH";
  assert.equal((await webhook("charge.dispute.created", dispute({ id: "pi_1", object: "payment_intent" }))).status, 500);
  assert.equal(emails.length, 0, "staff are told once it is on record");
  dbFails = (table, method) => table === "plan_installments" && method === "GET";
  assert.equal((await webhook("charge.dispute.created", dispute("pi_1"))).status, 500);
  dbFails = null;
  assert.equal((await webhook("charge.dispute.created", dispute({ id: "pi_1", object: "payment_intent" }))).body.plan_dispute, "held");
  assert.equal(installment(plan, 1).last_error, "dispute_open:dp_1");
  assert.equal(staffAlerts().length, 1);
  // A dispute event with a bad signature is refused like any other.
  const unsigned = await api("/webhook/stripe", { method: "POST", raw: JSON.stringify({ id: "evt_x", type: "charge.dispute.created", data: { object: dispute("pi_1") } }), headers: { "stripe-signature": "t=1,v1=00" } });
  assert.equal(unsigned.status, 401);
});

test("the run's report, dry or not, and the staff list show the plans on hold for a dispute", async () => {
  reset({ now: morning("2026-03-15") });
  const held = seedPaidPlan({ id: "plan_held" });
  db.athletes.push({ id: "ath_2", name: "Second Athlete", team_id: "team_1", club_id: "club_1", parent_email: "two@family.invalid" });
  const free = seedPlan({ athlete: "ath_2", email: "two@family.invalid", id: "plan_free" });
  installment(held, 2).status = "paid";
  installment(held, 2).stripe_payment_intent = "pi_2";
  installment(held, 2).last_error = "dispute_closed:dp_9:won";
  await webhook("charge.dispute.created", dispute("pi_1"));
  emails = [];
  const before = JSON.stringify(db);
  const dry = await sweep("?dry=1");
  assert.deepEqual(dry.body.held_for_dispute, [{ plan_id: "plan_held", status: "active", installments: [1, 2] }]);
  assert.deepEqual(dry.body.actions, [{ type: "charge", plan_id: "plan_free", installment: 2, amount_cents: 16250, attempt: 1 }]);
  assert.equal(JSON.stringify(db), before);
  const real = await sweep();
  assert.deepEqual(real.body.held_for_dispute, dry.body.held_for_dispute);
  assert.deepEqual(real.body.actions.map((a) => `${a.plan_id} ${a.type}`), ["plan_free charge"]);
  assert.equal(charges().length, 1);
  assert.equal(charges()[0].params["metadata[plan_id]"], "plan_free");
  const list = await api("/admin/plans", { signedIn: true });
  assert.deepEqual(Object.fromEntries(list.body.plans.map((p) => [p.id, p.held_for_dispute])), { plan_held: true, plan_free: false });
  // Both disputes must be over before the plan is resumed.
  stripeReply = withDisputes({ dp_1: "under_review" });
  assert.equal((await resume(held)).status, 409);
  assert.equal(installment(held, 2).last_error, "dispute_closed:dp_9:won", "nothing is lifted unless all of it can be");
  stripeReply = withDisputes({ dp_1: "lost" });
  assert.equal((await resume(held)).status, 200);
  // A run with no plan on hold says so with an empty list.
  assert.deepEqual((await sweep("?dry=1")).body.held_for_dispute, []);
  assert.equal(emails.length, 0);
});

test("the dispute routes create nothing at the processor and move no money", async () => {
  reset({ now: morning("2026-03-12") });
  const plan = seedPaidPlan();
  stripeReply = withDisputes({ dp_1: "won" });
  await webhook("charge.dispute.created", dispute("pi_1"));
  await webhook("charge.dispute.closed", dispute("pi_1", { status: "won" }));
  installment(plan, 1).last_error = "dispute_open:dp_1";
  await resume(plan);
  assert.deepEqual(stripeCalls.map((c) => `${c.method} ${c.path}`), ["GET /disputes/dp_1"]);
  assert.equal(parentEmails().length, 0);
});

// --- What the parent has in writing, and the page for a missed payment -----------

test("the email that the plan is set up names the card and says how charges change and stop", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  await webhook("payment_intent.succeeded", planPayment(plan, 1));
  const mail = emails.find((m) => m.subject === "Your payment plan with Test Club is set up");
  for (const part of [
    "The other three payments will be charged automatically to your Visa card ending in 4242, on the dates below.",
    "Your card issuer may update your card details automatically, for example when a card is replaced. The updated details are then used for these payments.",
    "If anything about your plan changes, we email you before the next payment.",
    "To stop the automatic charges, email admin@playfundai.com at least 3 days before a payment is due. The payments are still owed to your club on their dates.",
    "These payments are owed to Test Club.",
    "mailto:admin@playfundai.com"
  ]) assert.ok(mail.html.includes(part), part);
  for (const date of ["Mar 15, 2026", "Mar 29, 2026", "Apr 12, 2026"]) assert.ok(mail.html.includes(date), date);
  // The card is read for the email and never kept.
  assert.equal(JSON.stringify(db).includes("4242"), false);

  // When the card cannot be read, the email goes without naming it.
  reset();
  await startPlan();
  stripeReply = (call) => (call.path.startsWith("/payment_methods/") ? { status: 500, data: { error: { type: "api_error" } } } : processor(call));
  await webhook("payment_intent.succeeded", planPayment(db.payment_plans[0], 1));
  const plain = emails.find((m) => m.subject === "Your payment plan with Test Club is set up");
  assert.ok(plain.html.includes("charged automatically to the card you used, on the dates below."));
  assert.equal(plain.html.includes("ending in"), false);
  assert.ok(plain.html.includes("To stop the automatic charges, email admin@playfundai.com at least 3 days before a payment is due."));
});

test("the pay page for a missed payment does not take American Express, and every other pay page is as it was", async () => {
  const BLOCKED = "payment_method_options[card][restrictions][brands_blocked]";
  const blocked = (params) => Object.entries(params).filter(([key]) => key.startsWith("payment_method_options"));
  reset({ now: morning("2026-04-02") });
  const paused = seedPlan({ status: "paused" });
  installment(paused, 2).status = "missed";
  assert.equal((await payLink(paused, 2)).status, 303);
  assert.deepEqual(blocked(sessions()[0].params), [[`${BLOCKED}[0]`, "american_express"]]);
  assert.equal(sessions()[0].params.mode, "payment");
  assert.equal("ui_mode" in sessions()[0].params, false, "the processor's own page, where the restriction is allowed");
  // Everything else on the page is what the page for a payment that is
  // due has.
  const { [`${BLOCKED}[0]`]: brand, ...rest } = sessions()[0].params;
  reset({ now: morning("2026-04-02") });
  const other = seedPlan({ id: paused.id });
  await payLink(other, 2);
  assert.deepEqual(blocked(sessions()[0].params), [], "a payment that is due");
  assert.deepEqual(rest, sessions()[0].params);

  for (const status of ["due", "failed_retrying"]) {
    reset({ now: morning("2026-03-20") });
    const plan = seedPlan();
    Object.assign(installment(plan, 2), status === "due" ? {} : { status, attempts: 1, attempt_state: "declined", last_attempt_at: morning("2026-03-15") });
    assert.equal((await payLink(plan, 2)).status, 303);
    assert.deepEqual(blocked(sessions()[0].params), [], status);
  }
  // The first checkout and the page that saves a card carry no restriction.
  reset();
  await startPlan();
  assert.deepEqual(blocked(sessions()[0].params), []);
  reset();
  await cardLink(seedPlan());
  assert.deepEqual(blocked(sessions()[0].params), []);
});

// --- One row per payment ---------------------------------------------------------

// Another report of the same payment writes its row in the moment between
// this report looking for one and adding its own.
const otherReportFirst = (row) => once((table, method) => table === "payments" && method === "POST", () => {
  db.payments.push({ id: "payments_other", athlete_id: "ath_1", stripe_event_id: "evt_other", status: "succeeded", payment_method: "card", ...row });
});

test("two reports of one plan payment at the same moment leave one row, once the index is there", async () => {
  reset();
  paymentsIndex = true;
  await startPlan();
  const plan = db.payment_plans[0];
  otherReportFirst({ stripe_payment_intent: "pi_1", amount_cents: 16251, installment_number: 1 });
  const res = await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_mine");
  assert.deepEqual([res.status, res.body], [200, { received: true, duplicate: true }]);
  assert.deepEqual(refusedRows, ["payments"], "it looked, found no row, and tried to add one");
  assert.deepEqual(db.payments.map((p) => p.stripe_event_id), ["evt_other"]);
  // The other report does the rest: this one writes nothing and sends
  // nothing, so there is one receipt and not two.
  assert.equal(emails.length, 0);
  assert.equal(installment(plan, 1).status, "due");
  assert.equal(staffAlerts().length, 0);
  // The other report, sent again, finishes it.
  dbFails = null;
  const other = await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_other");
  assert.equal(other.status, 200);
  assert.deepEqual([plan.status, installment(plan, 1).status, db.payments.length], ["active", "paid", 1]);
});

test("two reports of one ordinary payment at the same moment leave one row and one receipt, once the index is there", async () => {
  reset();
  paymentsIndex = true;
  otherReportFirst({ stripe_payment_intent: "pi_plain", amount_cents: 65001 });
  const res = await webhook("payment_intent.succeeded", plainPayment(65001), "evt_mine");
  assert.deepEqual([res.status, res.body], [200, { received: true, duplicate: true }]);
  assert.deepEqual(refusedRows, ["payments"], "it looked, found no row, and tried to add one");
  assert.equal(db.payments.length, 1);
  assert.equal(emails.length, 0, "the receipt is the other report's to send");
  assert.equal(db.athletes[0].payment_status, "unpaid", "and so is the athlete's status");
  // A declined payment may still be reported any number of times over.
  dbFails = null;
  const failed = { id: "pi_plain", amount: 65001, payment_method_types: ["card"], metadata: { athlete_id: "ath_1" } };
  await webhook("payment_intent.payment_failed", failed, "evt_f1");
  await webhook("payment_intent.payment_failed", failed, "evt_f2");
  assert.deepEqual(db.payments.map((p) => p.status), ["succeeded", "failed", "failed"]);
});

test("a row the daily run added while the report was arriving is taken by the report, which still sends the receipt", async () => {
  reset({ now: morning("2026-03-15") });
  paymentsIndex = true;
  const plan = seedPlan();
  await cron();
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_auto_1");
  // The report looks for the row and finds none. Before it writes its own,
  // the run puts one on record.
  once((table, method) => table === "payments" && method === "POST", () => {
    db.payments.push({ id: "payments_run", athlete_id: "ath_1", stripe_payment_intent: "pi_auto_1", amount_cents: 16250, status: "succeeded", payment_method: "card", installment_number: 2 });
  });
  const res = await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_auto_1", extra: { plan_attempt: "1" } }), "evt_report");
  assert.deepEqual(res.body, { received: true });
  assert.equal(db.payments.length, 1);
  assert.equal(db.payments[0].stripe_event_id, "evt_report");
  assert.deepEqual(parentEmails().map((m) => m.subject), ["PlayFund receipt: $162.50 for your payment plan with Test Club"]);
});

test("the run's own row for a payment the report has just recorded is not an error", async () => {
  reset({ now: morning("2026-03-15") });
  paymentsIndex = true;
  const plan = seedPlan();
  Object.assign(installment(plan, 2), { attempts: 1, attempt_state: "open", last_attempt_at: morning("2026-03-14"), first_attempt_at: morning("2026-03-14"), stripe_payment_intent: "pi_found" });
  held.payments.pi_found = { id: "pi_found", status: "succeeded" };
  once((table, method) => table === "payments" && method === "POST", () => {
    db.payments.push({ id: "payments_report", athlete_id: "ath_1", stripe_payment_intent: "pi_found", stripe_event_id: "evt_report", amount_cents: 16250, status: "succeeded", payment_method: "card", installment_number: 2 });
  });
  const run = await sweep();
  assert.deepEqual(run.body.errors, []);
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(db.payments.length, 1);
});

test("before the index is there, payments are recorded exactly as they were", async () => {
  reset();
  await startPlan();
  const plan = db.payment_plans[0];
  await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_a");
  assert.equal((await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_b")).body.duplicate, true);
  assert.equal(db.payments.length, 1);
  assert.equal(emails.length, 2);
  // Any other refusal of the row is still an error, so it is sent again.
  reset();
  await startPlan();
  dbFails = (table, method) => table === "payments" && method === "POST";
  assert.equal((await webhook("payment_intent.succeeded", planPayment(db.payment_plans[0], 1))).status, 500);
});

test("the payments migration adds the index in one transaction, stops on rows that repeat, and removes nothing", async () => {
  const { readFileSync } = await import("node:fs");
  const sql = readFileSync(new URL("../migrations/2026-12-13-payments-one-succeeded-per-intent.sql", import.meta.url), "utf8");
  const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  assert.match(code, /^\s*begin;/);
  assert.match(code, /commit;\s*$/);
  assert.match(code, /create unique index if not exists payments_one_succeeded_per_intent\s+on payments \(stripe_payment_intent\) where status = 'succeeded';/);
  assert.match(code, /raise exception/);
  assert.ok(code.indexOf("raise exception") < code.indexOf("create unique index"), "it looks for repeats before it adds the index");
  for (const word of ["delete", "update ", "drop ", "truncate"]) assert.equal(code.toLowerCase().includes(word), false, word);
});

// --- Two at the same moment ----------------------------------------------------

test("a plan that passed the ceiling at the same moment as another is backed out before any checkout is opened", async () => {
  reset();
  for (const n of [1, 2, 3]) seedPlan({ athlete: `other_${n}`, email: `other${n}@family.invalid`, total: 200000 });
  // $4,500 outstanding. A $666.67 plan adds $499.98: one fits, two do not.
  db.teams[0].dues_cents = 66667;
  // Another family's plan is written after this one passed the first check.
  once((table, method) => table === "plan_installments" && method === "POST", () => {
    seedPlan({ athlete: "rival", email: "rival@family.invalid", total: 66667, status: "pending", paid: 0, id: "plan_rival" }).checkout_started_at = new Date().toISOString();
  });
  const res = await startPlan();
  assert.deepEqual([res.status, res.body.reason], [409, "plan_capacity"]);
  const mine = db.payment_plans.find((p) => p.athlete_id === "ath_1");
  assert.equal(mine.status, "cancelled");
  assert.equal(sessions().length, 0, "no checkout was opened, so nothing can have been charged");
  assert.equal(stripeCalls.length, 0);
  assert.equal(db.athletes[0].payment_status, "unpaid");
  assert.equal(emails.length, 0);
  // Once the other plan's page has closed unpaid, this family can start.
  dbFails = null;
  db.payment_plans.find((p) => p.id === "plan_rival").status = "cancelled";
  assert.equal((await startPlan()).status, 200);
  assert.equal(sessions().length, 1);
});

test("two families starting at the very same moment never both get a plan that takes the total over the ceiling", async () => {
  reset();
  for (const n of [1, 2, 3]) seedPlan({ athlete: `other_${n}`, email: `other${n}@family.invalid`, total: 200000 });
  db.teams[0].dues_cents = 66667;
  db.athletes.push({ id: "ath_2", name: "Second Athlete", team_id: "team_1", club_id: "club_1", approval_status: "approved", payment_status: "unpaid", parent_email: "two@family.invalid" });
  const both = await Promise.all([startPlan(AGREE, "ath_1"), startPlan(AGREE, "ath_2")]);
  const started = both.filter((r) => r.status === 200).length;
  assert.ok(started <= 1, `${started} started`);
  assert.equal(sessions().length, started);
  assert.equal(db.payment_plans.filter((p) => p.status === "pending").length, started);
  for (const r of both.filter((x) => x.status !== 200)) assert.equal(r.body.reason, "plan_capacity");
  // Whoever was turned away can ask again and is treated on what is there.
  const again = await Promise.all([startPlan(AGREE, "ath_1"), startPlan(AGREE, "ath_2")]);
  assert.ok(db.payment_plans.filter((p) => p.status === "pending").length <= 1);
  assert.ok(again.every((r) => r.status === 200 || r.body.reason === "plan_capacity"));
});

test("when the ceiling cannot be checked again the plan is not started, and a plan well under it starts as before", async () => {
  reset();
  let plansRead = 0;
  dbFails = (table, method) => table === "payment_plans" && method === "GET" && ++plansRead === 2;
  const res = await startPlan();
  assert.equal(res.status, 502);
  assert.equal(sessions().length, 0);
  assert.deepEqual(db.payment_plans.map((p) => p.status), ["cancelled"]);
  dbFails = null;
  assert.equal((await startPlan()).status, 200);
  assert.deepEqual(db.payment_plans.map((p) => p.status), ["cancelled", "pending"]);
});

test("a shortfall marked at the same moment as another, taking the club over its cap, is taken off again", async () => {
  reset({ now: morning("2026-04-20") });
  const plan = seedPlan({ status: "paused" });
  installment(plan, 2).status = "missed";
  // The club has been sent all but $146.25 of its cap for other payments.
  db.athletes.push({ id: "ath_2", name: "Second Athlete", team_id: "team_1", club_id: "club_1", parent_email: "two@family.invalid" });
  const other = seedPlan({ athlete: "ath_2", email: "two@family.invalid", status: "paused" });
  Object.assign(installment(other, 2), { status: "missed", shortfall_sent_cents: 14625, shortfall_transfer_id: "tr_before" });
  Object.assign(installment(other, 3), { status: "missed" });
  const filler = seedPlan({ athlete: "ath_3", email: "three@family.invalid", status: "paused", total: 2000000 });
  Object.assign(installment(filler, 2), { status: "missed", shortfall_sent_cents: 250000 - 2 * 14625, shortfall_transfer_id: "tr_filler" });
  const transfer = { id: "tr_shortfall", amount: 14625, destination: "acct_club", metadata: {} };
  stripeReply = (call) => (call.path === "/transfers/tr_shortfall" ? { data: transfer } : processor(call));
  const mark = () => api("/admin/clubs/club_1/shortfall/sent", { method: "POST", signedIn: true, body: { installment_id: installment(plan, 2).id, amount_cents: 14625, reference: "tr_shortfall" } });
  // Another payment of the club's is marked in the moment this one is.
  once((table, method, sent) => table === "plan_installments" && method === "PATCH" && sent && sent.shortfall_transfer_id === "tr_shortfall", () => {
    Object.assign(installment(other, 3), { shortfall_sent_cents: 14625, shortfall_transfer_id: "tr_rival" });
  });
  const res = await mark();
  assert.equal(res.status, 409);
  assert.ok(res.body.error.includes("over the club's cap"));
  assert.deepEqual([installment(plan, 2).shortfall_sent_cents, installment(plan, 2).shortfall_transfer_id], [0, null]);
  assert.deepEqual(stripeCalls.filter((c) => c.method === "POST"), [], "nothing was labelled at the processor");
  // The other mark stands, and the club is at its cap.
  assert.equal(installment(other, 3).shortfall_sent_cents, 14625);
  const owed = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.deepEqual([owed.body.sent_cents, owed.body.left_cents], [250000, 0]);
});

test("if the processor refuses the brand restriction, the missed payment's page is made once more without it and staff are told", async () => {
  const restricted = (call) => Object.keys(call.params).some((key) => key.startsWith("payment_method_options"));
  const arrange = () => {
    reset({ now: morning("2026-04-02") });
    const plan = seedPlan({ status: "paused" });
    installment(plan, 2).status = "missed";
    return plan;
  };
  const refusing = (status, error, when = restricted) => (call) => (
    call.method === "POST" && call.path === "/checkout/sessions" && when(call) ? { status, data: { error } } : processor(call)
  );

  // Accepted with the restriction: one page, nobody told.
  let plan = arrange();
  assert.equal((await payLink(plan, 2)).status, 303);
  assert.deepEqual(sessions().map(restricted), [true]);
  assert.equal(emails.length, 0);

  // Refused as an invalid request: made again without it.
  plan = arrange();
  stripeReply = refusing(400, { type: "invalid_request_error", param: "payment_method_options", message: "placeholder processor detail" });
  const res = await payLink(plan, 2);
  assert.equal(res.status, 303);
  assert.equal(res.location, "https://checkout.invalid/pay/cs_1");
  assert.deepEqual(sessions().map(restricted), [true, false]);
  const { "payment_method_options[card][restrictions][brands_blocked][0]": brand, ...rest } = sessions()[0].params;
  assert.deepEqual(sessions()[1].params, rest, "the same page in every other way");
  assert.equal(installment(plan, 2).checkout_session, "cs_1");
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].to, ["admin@playfundai.com"]);
  assert.equal(emails[0].subject, "ACTION NEEDED: the card brand restriction was not accepted for a missed payment's page on a plan");
  assert.ok(emails[0].html.includes(`Plan: ${plan.id}`));
  for (const secret of ["Test Athlete", "parent@family.invalid", "Test Club", "placeholder processor detail", "cus_parent"]) assert.equal(emails[0].html.includes(secret), false, secret);

  // Refused for any other reason: no second try, and the parent is told
  // nothing was charged, as before.
  for (const [status, error] of [[402, { type: "card_error" }], [500, { type: "api_error" }], [429, { type: "invalid_request_error" }], [400, { type: "idempotency_error" }]]) {
    plan = arrange();
    stripeReply = refusing(status, error);
    assert.equal((await payLink(plan, 2)).status, 502, `${status} ${error.type}`);
    assert.equal(sessions().length, 1, `${status} ${error.type}`);
    assert.equal(emails.length, 0);
    assert.equal(installment(plan, 2).checkout_session, null);
  }
  // Refused both times: an error, and staff are not told a page was opened.
  plan = arrange();
  stripeReply = refusing(400, { type: "invalid_request_error" }, () => true);
  assert.equal((await payLink(plan, 2)).status, 502);
  assert.equal(sessions().length, 2);
  assert.equal(emails.length, 0);
  // A page for a payment that is due is never made a second time.
  reset({ now: morning("2026-03-20") });
  plan = seedPlan();
  stripeReply = refusing(400, { type: "invalid_request_error" }, () => true);
  assert.equal((await payLink(plan, 2)).status, 502);
  assert.equal(sessions().length, 1);
});

// --- Paying a club in full at the start --------------------------------------

// The processor, also making transfers from PlayFund's balance. The same
// idempotency key gets the first answer again.
function transferring(call) {
  if (call.method === "POST" && call.path === "/transfers") {
    held.transfers = held.transfers || {};
    const key = call.headers["Idempotency-Key"];
    if (!held.transfers[key]) held.transfers[key] = { id: `tr_start_${Object.keys(held.transfers).length + 1}`, amount: Number(call.params.amount) };
    return { data: held.transfers[key] };
  }
  return processor(call);
}
const transfers = () => stripeCalls.filter((c) => c.method === "POST" && c.path === "/transfers");

test("paying a club in full at the start is off unless staff switch it on", async () => {
  reset();
  stripeReply = transferring;
  const page = await api("/club/TEST123");
  assert.equal("club_paid_upfront" in page.body.club.playfund_plan, false);
  await startPlan();
  const plan = db.payment_plans[0];
  assert.equal("club_paid_upfront" in plan, false);
  await webhook("payment_intent.succeeded", planPayment(plan, 1));
  assert.equal(transfers().length, 0);
  assert.deepEqual([2, 3, 4].map((n) => installment(plan, n).advance_cents), [0, 0, 0]);
  assert.equal(staffAlerts().length, 0);
});

test("with it on, the first payment also sends the club its share of the other three, once", async () => {
  reset();
  stripeReply = transferring;
  db.clubs[0].plan_upfront_enabled = true;
  const page = await api("/club/TEST123");
  assert.equal(page.body.club.playfund_plan.club_paid_upfront, true);
  await startPlan();
  const plan = db.payment_plans[0];
  assert.equal(plan.club_paid_upfront, true);
  // The first payment itself still reaches the club in the ordinary way.
  assert.equal(sessions()[0].params["payment_intent_data[transfer_data][destination]"], "acct_club");

  await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_first");
  const share = clubShareCents(16250, 1000);
  assert.equal(transfers().length, 1);
  assert.deepEqual(transfers()[0].params, {
    "amount": String(share * 3),
    "currency": "usd",
    "destination": "acct_club",
    "transfer_group": `plan_${plan.id}`,
    "description": "Payment plan: the club's share of the payments still to come",
    [`metadata[${PLAN_ADVANCE_LABEL}]`]: plan.id,
    "metadata[athlete_id]": "ath_1"
  });
  assert.equal(transfers()[0].headers["Idempotency-Key"], `plan-advance-${plan.id}`);
  for (const n of [2, 3, 4]) {
    assert.equal(installment(plan, n).advance_cents, share);
    assert.equal(installment(plan, n).advance_transfer_id, "tr_start_1");
  }
  assert.equal(installment(plan, 1).advance_cents, 0);
  assert.equal(staffAlerts().length, 0);
  assert.equal(parentEmails().length, 2, "the receipt and the schedule, as on any plan");

  // The same event again, and a second report of the same payment.
  await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_first");
  await webhook("payment_intent.succeeded", planPayment(plan, 1), "evt_again");
  assert.equal(transfers().length, 1);

  // The roster counts the club as paid for all four.
  role = "club_admin";
  db.teams[0].active = true;
  const roster = await api("/club/TEST123", { signedIn: true });
  const row = roster.body.club.teams[0].athletes.find((a) => a.id === "ath_1");
  assert.equal(row.plan.club_share_paid_cents, clubShareCents(16251, 1000) + share * 3);
  assert.equal(row.plan.paid_count, 1, "the parent has still made one payment");
});

test("a later payment of a plan the club was paid for at the start stays with PlayFund", async () => {
  reset();
  stripeReply = transferring;
  db.clubs[0].plan_upfront_enabled = true;
  await startPlan();
  const plan = db.payment_plans[0];
  await webhook("payment_intent.succeeded", planPayment(plan, 1));
  Object.assign(plan, { stripe_customer: "cus_parent", stripe_payment_method: "pm_card" });
  installment(plan, 2).reminder_sent_at = morning("2026-03-13");
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges().length, 1);
  const sent = charges()[0].params;
  assert.equal(sent.amount, "16250");
  assert.equal(Object.keys(sent).some((k) => k.includes("transfer_data")), false);
  assert.equal(Object.keys(sent).some((k) => k.includes("application_fee")), false);
  assert.equal(transfers().length, 1, "nothing more is sent to the club");
});

test("when the transfer at the start is refused, the club is paid as each payment is made and staff are told", async () => {
  reset();
  stripeReply = (call) => (call.method === "POST" && call.path === "/transfers"
    ? { status: 400, data: { error: { type: "invalid_request_error", code: "balance_insufficient" } } }
    : processor(call));
  db.clubs[0].plan_upfront_enabled = true;
  await startPlan();
  const plan = db.payment_plans[0];
  const res = await webhook("payment_intent.succeeded", planPayment(plan, 1));
  assert.equal(res.status, 200);
  assert.deepEqual([2, 3, 4].map((n) => installment(plan, n).advance_cents), [0, 0, 0]);
  assert.deepEqual([2, 3, 4].map((n) => installment(plan, n).advance_transfer_id), [null, null, null]);
  assert.equal(staffAlerts().length, 1);
  assert.ok(staffAlerts()[0].html.includes("balance_insufficient"));
  assert.ok(staffAlerts()[0].html.includes("The club is paid for each of this plan&#39;s payments as the parent makes it.") ||
    staffAlerts()[0].html.includes("The club is paid for each of this plan's payments as the parent makes it."));
  assert.equal(parentEmails().length, 2, "the parent's emails are unchanged");

  Object.assign(plan, { stripe_customer: "cus_parent", stripe_payment_method: "pm_card" });
  installment(plan, 2).reminder_sent_at = morning("2026-03-13");
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges()[0].params["transfer_data[destination]"], "acct_club");
  assert.equal(charges()[0].params["application_fee_amount"], "1625");
});

test("a missed payment the club was paid for at the start leaves the club owed nothing", async () => {
  reset({ now: morning("2026-04-02") });
  const plan = seedPlan({ status: "paused" });
  plan.club_paid_upfront = true;
  for (const n of [2, 3, 4]) Object.assign(installment(plan, n), { advance_cents: 14625, advance_transfer_id: "tr_start_1" });
  installment(plan, 2).status = "missed";
  const owed = await api("/admin/clubs/club_1/shortfall", { signedIn: true });
  assert.equal(owed.status, 200);
  assert.equal(owed.body.left_cents, 0);
  assert.deepEqual(owed.body.installments, []);
  // And the parent paying it late sends nothing to the club.
  const res = await payLink(plan, 2);
  assert.equal(res.status, 303);
  assert.equal(Object.keys(sessions()[0].params).some((k) => k.includes("transfer_data") || k.includes("application_fee")), false);
});

test("only staff can switch paying a club at the start, and only on or off", async () => {
  reset();
  const on = await api("/admin/clubs/club_1", { method: "PATCH", signedIn: true, body: { plan_upfront_enabled: true } });
  assert.equal(on.status, 200);
  assert.equal(db.clubs[0].plan_upfront_enabled, true);
  const list = await api("/admin/clubs", { signedIn: true });
  assert.equal(list.body.clubs[0].plan_upfront_enabled, true);
  const wrong = await api("/admin/clubs/club_1", { method: "PATCH", signedIn: true, body: { plan_upfront_enabled: "yes" } });
  assert.equal(wrong.status, 400);
  role = "club_admin";
  const asClub = await api("/admin/clubs/club_1", { method: "PATCH", signedIn: true, body: { plan_upfront_enabled: false } });
  assert.equal(asClub.status, 403);
  assert.equal(db.clubs[0].plan_upfront_enabled, true);
});
