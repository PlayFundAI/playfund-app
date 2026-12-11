// Checks the four-payment plan end to end: starting one, the payments
// arriving, the daily sweep, the links in the emails, and the staff routes.
//
// Nothing here touches a real service. Every outgoing request the Worker
// makes is answered by the stand-ins below: a small database held in memory
// that applies the filters the Worker sends, a processor that records what
// it is asked, and a mail service that keeps what it is handed. A request
// none of them expects is refused and recorded, and each test fails if any
// were recorded. The clock is set by each test. All keys, ids and addresses
// are made-up placeholders.
//
//   node --test            from the repo root, runs every *.test.mjs
import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { planSchedule } from "./plan.js";
import { PLAN_TERMS_VERSION, PLAN_SHORTFALL_LABEL } from "./plan-config.js";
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
let emails;
let unexpected;

const NEW_ROW = {
  payment_plans: { stripe_customer: null, stripe_payment_method: null, date_moved_at: null, paused_email_sent_at: null },
  plan_installments: {
    attempts: 0, last_attempt_at: null, paid_at: null, stripe_payment_intent: null, reminder_sent_at: null,
    failed_email_sent_at: null, retry_email_sent_at: null, shortfall_sent_cents: 0, shortfall_transfer_id: null
  }
};

function reply(status, data) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function database(url, method, init) {
  const u = new URL(url);
  const table = u.pathname.split("/").pop();
  const sent = init.body ? JSON.parse(init.body) : null;
  if (migrationMissing) {
    if (table === "payment_plans" || table === "plan_installments") return reply(404, { message: "relation does not exist" });
    const names = `${u.searchParams.get("select") || ""} ${sent ? Object.keys(sent).join(" ") : ""}`;
    if (table === "clubs" && names.includes("playfund_plan_enabled")) return reply(400, { message: "column does not exist" });
  }
  const rows = db[table] || (db[table] = []);
  const matches = (row) => [...u.searchParams].every(([key, value]) => {
    if (["select", "order", "limit", "or"].includes(key)) return true;
    if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
    if (value.startsWith("neq.")) return String(row[key]) !== value.slice(4);
    if (value.startsWith("in.(")) return value.slice(4, -1).split(",").includes(String(row[key]));
    if (value === "is.null") return row[key] == null;
    if (value === "not.is.null") return row[key] != null;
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
    return reply(200, limit ? found.slice(0, Number(limit)) : found);
  }
  if (method === "POST") {
    const added = (Array.isArray(sent) ? sent : [sent]).map((row) => ({
      id: `${table}_${++seq}`, created_at: new Date().toISOString(), ...(NEW_ROW[table] || {}), ...row
    }));
    rows.push(...added);
    return reply(201, added);
  }
  if (method === "PATCH") {
    const changed = rows.filter(matches);
    for (const row of changed) Object.assign(row, sent);
    return reply(200, changed);
  }
  throw new Error(`The database stand-in does not know ${method}`);
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const method = init.method || "GET";
  if (url.startsWith(WHO_AM_I)) return reply(200, { id: "user_1" });
  if (url.startsWith(MAIL)) {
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

const DECLINED = { status: 402, data: { error: { type: "card_error", code: "card_declined", decline_code: "generic_decline", payment_intent: { id: "pi_declined" } } } };
function processor(call) {
  if (call.method === "POST" && call.path === "/checkout/sessions") {
    return { data: { id: "cs_placeholder", client_secret: "cs_placeholder_secret", url: "https://checkout.invalid/pay/cs_placeholder" } };
  }
  if (call.method === "POST" && call.path === "/payment_intents") return { data: { id: `pi_auto_${stripeCalls.length}`, status: "succeeded" } };
  if (call.method === "GET" && call.path.startsWith("/payment_methods/")) return { data: { id: "pm_card", card: { brand: "visa", last4: "4242" } } };
  return { status: 404, data: { error: { message: "not expected" } } };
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
  emails = [];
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

// The daily cron, as the platform calls it.
async function cron() {
  const waiting = [];
  await worker.scheduled({ cron: "0 13 * * *" }, ENV, { waitUntil: (p) => waiting.push(p) });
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
function seedPlan({ start = "2026-03-01", paid = 1, status = "active", athlete = "ath_1", email = "parent@family.invalid", total = 65001, id } = {}) {
  const plan = {
    id: id || `plan_${++seq}`, athlete_id: athlete, club_id: "club_1", parent_email: email, total_cents: total, status,
    terms_version: PLAN_TERMS_VERSION, consented_at: morning(start), created_at: morning(start),
    ...NEW_ROW.payment_plans, stripe_customer: "cus_parent", stripe_payment_method: "pm_card"
  };
  db.payment_plans.push(plan);
  for (const i of planSchedule(total, start)) {
    db.plan_installments.push({
      id: `inst_${plan.id}_${i.number}`, plan_id: plan.id, ...NEW_ROW.plan_installments, ...i,
      status: i.number <= paid ? "paid" : "due"
    });
  }
  const row = db.athletes.find((a) => a.id === athlete);
  if (row) row.payment_status = status === "paused" ? "plan_paused" : "plan_active";
  return plan;
}
const installment = (plan, number) => db.plan_installments.find((i) => i.plan_id === plan.id && i.number === number);
const charges = () => stripeCalls.filter((c) => c.method === "POST" && c.path === "/payment_intents");
const sessions = () => stripeCalls.filter((c) => c.method === "POST" && c.path === "/checkout/sessions");
const sign = (text) => createHmac("sha256", ENV.UNSUBSCRIBE_SECRET).update(text).digest("hex");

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
  assert.equal(body.client_secret, "cs_placeholder_secret");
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

  setNow(morning("2026-03-02"));
  await startPlan();
  assert.deepEqual(db.payment_plans.map((p) => p.status), ["cancelled", "pending"]);
  assert.equal(installment(db.payment_plans[1], 1).due_date, "2026-03-02");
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
  assert.deepEqual(emails.map((m) => m.subject), ["Receipt: $162.51 for Test Athlete — Test Club", "Payment plan set up for Test Athlete"]);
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
  assert.equal(emails.length, 1, "one email about it");
});

test("a failed payment outside a plan is also recorded once", async () => {
  reset();
  const pi = { id: "pi_plain", amount: 65001, payment_method_types: ["card"], metadata: { athlete_id: "ath_1" } };
  await webhook("payment_intent.payment_failed", pi, "evt_plain");
  await webhook("payment_intent.payment_failed", pi, "evt_plain");
  assert.equal(db.payments.length, 1);
  assert.equal("installment_number" in db.payments[0], false);
});

test("an automatic charge that fails is recorded on the payment, and the parent is told once", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  installment(plan, 2).attempts = 1;
  await webhook("payment_intent.payment_failed", planPayment(plan, 2, { id: "pi_declined", amount_received: 0, extra: { plan_attempt: "1" } }));
  assert.equal(installment(plan, 2).status, "failed_retrying");
  assert.equal(installment(plan, 2).stripe_payment_intent, "pi_declined");
  assert.equal(installment(plan, 2).attempts, 1, "the sweep counted the attempt, the webhook does not count it again");
  assert.equal(plan.status, "active");
  assert.deepEqual(emails.map((m) => m.subject), ["Payment didn't go through for Test Athlete"]);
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
  assert.equal(mail.subject, "Upcoming payment for Test Athlete on Mar 15, 2026");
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
  stripeReply = (call) => (call.path === "/payment_intents" ? DECLINED : processor(call));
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
  stripeReply = (call) => (call.path === "/payment_intents" ? DECLINED : processor(call));

  await cron();
  assert.equal(inst.status, "failed_retrying");
  assert.equal(inst.attempts, 1);
  assert.equal(inst.stripe_payment_intent, "pi_declined");
  assert.deepEqual(emails.map((m) => m.subject), ["Payment didn't go through for Test Athlete"]);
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
  // The reminder for payment 3 (due Mar 29) goes on day 12 as usual. That
  // payment is charged on day 14, fails too, and the parent is told.
  assert.deepEqual(written, {
    7: ["Payment didn't go through for Test Athlete"],
    12: ["Upcoming payment for Test Athlete on Mar 29, 2026"],
    14: ["Payment didn't go through for Test Athlete"]
  });
  assert.ok(emails[1].html.includes("still hasn&#39;t gone through"));
  assert.equal(inst.attempts, 5);
  assert.deepEqual(charges().map((c) => c.headers["Idempotency-Key"]).filter((k) => k.includes("-2-")), [1, 2, 3, 4, 5].map((n) => `plan-${plan.id}-2-${n}`));
  assert.equal(plan.status, "active", "not paused until the grace period is over");
});

test("a retry that goes through stops the retries and the emails", async () => {
  reset({ now: morning("2026-03-15") });
  const plan = seedPlan();
  let declined = true;
  stripeReply = (call) => (call.path === "/payment_intents" && declined ? DECLINED : processor(call));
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
  stripeReply = (call) => (call.path === "/payment_intents" ? DECLINED : processor(call));
  await cron();
  installment(plan, 2).attempts = 5;
  installment(plan, 2).last_attempt_at = morning("2026-03-29");
  // Payment 3 was due on the 29th, was tried and failed too.
  Object.assign(installment(plan, 3), { status: "failed_retrying", attempts: 1, last_attempt_at: morning("2026-03-29"), failed_email_sent_at: morning("2026-03-20") });
  installment(plan, 2).failed_email_sent_at = morning("2026-03-15");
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
  assert.deepEqual(emails.map((m) => m.subject), ["Payment plan paused for Test Athlete"]);
  assert.ok(emails[0].html.includes("Payment 2 of 4, $162.50, was due on Mar 15, 2026"));
  assert.ok(emails[0].html.includes(`/plan/pay?p=${plan.id}&amp;i=2&amp;sig=`));
  assert.ok(plan.paused_email_sent_at);

  // Paused: payment 3's retries stop, and payment 4 is neither reminded nor charged.
  for (const date of ["2026-04-01", "2026-04-05", "2026-04-10", "2026-04-12"]) {
    setNow(morning(date));
    await cron();
  }
  assert.equal(charges().length, 0);
  assert.equal(emails.length, 1);
  // Payment 3 becomes missed in its turn, 14 days after its own date.
  assert.equal(installment(plan, 3).status, "failed_retrying");
  setNow(morning("2026-04-13"));
  await cron();
  assert.equal(installment(plan, 3).status, "missed");
  assert.equal(installment(plan, 4).status, "due");
  assert.equal(emails.length, 1, "the paused email goes once");
});

test("a paused plan picks up again when the missed payment is paid", async () => {
  reset({ now: morning("2026-04-02") });
  const plan = seedPlan({ status: "paused" });
  installment(plan, 2).status = "missed";
  plan.paused_email_sent_at = morning("2026-03-30");

  await webhook("payment_intent.succeeded", planPayment(plan, 2, { id: "pi_link", payment_method: "pm_new", extra: { plan_source: "link" } }));
  assert.equal(installment(plan, 2).status, "paid");
  assert.equal(plan.status, "active");
  assert.equal(db.athletes[0].payment_status, "plan_active");
  assert.equal(plan.stripe_payment_method, "pm_new", "the card used at the link is the one charged from now on");

  // Payment 3 came due while the plan was paused. The next sweep charges it.
  await cron();
  assert.equal(charges().length, 1);
  assert.equal(charges()[0].params["metadata[installment]"], "3");
  assert.equal(charges()[0].params.payment_method, "pm_new");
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
  stripeReply = (call) => (call.path === "/payment_intents" ? DECLINED : processor(call));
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

test("never more than two emails in seven days", async () => {
  reset({ now: morning("2026-03-27") });
  const plan = seedPlan();
  // Payment 2 failed and the parent has had two emails this week.
  Object.assign(installment(plan, 2), { status: "failed_retrying", attempts: 3, last_attempt_at: morning("2026-03-25"), failed_email_sent_at: morning("2026-03-24"), retry_email_sent_at: morning("2026-03-22") });
  installment(plan, 2).retry_email_sent_at = morning("2026-03-25");
  const dry = await api("/admin/run-plan-sweep?dry=1", { method: "POST", signedIn: true });
  assert.deepEqual(dry.body.actions.map((a) => [a.type, a.installment, a.email]), [["email_held", 3, "reminder"]]);
  await cron();
  assert.equal(emails.length, 0, "the reminder for payment 3 is held back");
  // It is still charged on its date.
  setNow(morning("2026-03-29"));
  await cron();
  assert.equal(charges().filter((c) => c.params["metadata[installment]"] === "3").length, 1);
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

test("an address that bounced gets no plan email, and the charge still runs", async () => {
  reset({ now: morning("2026-03-13") });
  seedPlan();
  db.suppressed_emails.push({ email: "parent@family.invalid", reason: "bounced" });
  await cron();
  assert.equal(emails.length, 0);
  setNow(morning("2026-03-15"));
  await cron();
  assert.equal(charges().length, 1);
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
    const res = await api(path);
    assert.equal(res.status, 403, path);
    assert.equal(res.location, null, path);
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
  const res = await api(`/plan/pay?p=${plan.id}&i=2&sig=${sign(`plan:${plan.id}:2`)}`);
  assert.equal(res.status, 303);
  assert.equal(res.location, "https://checkout.invalid/pay/cs_placeholder");
  assert.equal(sessions().length, 1);
  assert.deepEqual(sessions()[0].params, {
    "mode": "payment",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][product_data][name]": "Test Athlete, season dues, payment 2 of 4",
    "line_items[0][price_data][unit_amount]": "16250",
    "line_items[0][quantity]": "1",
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
    "success_url": "https://app.invalid/app/?code=TEST123&athlete=ath_1&plan=paid",
    "cancel_url": "https://app.invalid/app/?code=TEST123&athlete=ath_1&plan=cancelled",
    "customer": "cus_parent"
  });
});

test("after the club was sent its share of a missed payment, paying it names no club and takes no fee", async () => {
  reset({ now: morning("2026-04-02") });
  const plan = seedPlan({ status: "paused" });
  Object.assign(installment(plan, 2), { status: "missed", shortfall_sent_cents: 14625, shortfall_transfer_id: "tr_shortfall" });
  const res = await api(`/plan/pay?p=${plan.id}&i=2&sig=${sign(`plan:${plan.id}:2`)}`);
  assert.equal(res.status, 303);
  const sent = sessions()[0].params;
  assert.equal(Object.keys(sent).some((k) => k.includes("transfer_data")), false);
  assert.equal(Object.keys(sent).some((k) => k.includes("application_fee")), false);
  assert.equal(Object.keys(sent).some((k) => k.includes("on_behalf_of")), false);
  assert.equal(sent["line_items[0][price_data][unit_amount]"], "16250");
  assert.equal(sent["payment_intent_data[setup_future_usage]"], "off_session");
  // A payment the club was not sent anything for still goes to the club.
  await api(`/plan/pay?p=${plan.id}&i=3&sig=${sign(`plan:${plan.id}:3`)}`);
  assert.equal(sessions()[1].params["payment_intent_data[transfer_data][destination]"], "acct_club");
});

test("a pay link for a payment already made says so and charges nothing", async () => {
  reset();
  const plan = seedPlan();
  const res = await api(`/plan/pay?p=${plan.id}&i=1&sig=${sign(`plan:${plan.id}:1`)}`);
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("Already paid"));
  assert.equal(stripeCalls.length, 0);
});

test("the card link opens the processor's page to save a card, and the new card is kept", async () => {
  reset();
  const plan = seedPlan();
  const sig = sign(`plan:${plan.id}:card`);
  const res = await api(`/plan/card?p=${plan.id}&sig=${sig}`);
  assert.equal(res.status, 303);
  assert.deepEqual(sessions()[0].params, {
    "mode": "setup",
    "currency": "usd",
    "customer": "cus_parent",
    "payment_method_configuration": "pmc_placeholder",
    "excluded_payment_method_types[0]": "us_bank_account",
    "setup_intent_data[metadata][athlete_id]": "ath_1",
    "setup_intent_data[metadata][payment_choice]": "plan",
    "setup_intent_data[metadata][plan_id]": plan.id,
    "metadata[athlete_id]": "ath_1",
    "metadata[payment_choice]": "plan",
    "metadata[plan_id]": plan.id,
    "success_url": `https://worker.invalid/plan/card/done?p=${plan.id}&sig=${sig}&session_id={CHECKOUT_SESSION_ID}`,
    "cancel_url": "https://app.invalid/app/?code=TEST123&athlete=ath_1&plan=cancelled"
  });

  const session = { id: "cs_done", mode: "setup", status: "complete", customer: "cus_parent", metadata: { plan_id: plan.id }, setup_intent: { id: "seti_1", status: "succeeded", payment_method: "pm_new" } };
  stripeReply = (call) => (call.method === "GET" && call.path.startsWith("/checkout/sessions/cs_done") ? { data: session } : processor(call));
  const done = await api(`/plan/card/done?p=${plan.id}&sig=${sig}&session_id=cs_done`);
  assert.equal(done.status, 303);
  assert.equal(done.location, "https://app.invalid/app/?code=TEST123&athlete=ath_1&plan=card_saved");
  assert.equal(plan.stripe_payment_method, "pm_new");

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
  assert.deepEqual(other.body, { plans: [], outstanding_cents: 0 });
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
    ["more than the club's share", { ...transfer, amount: 16250 }, { amount_cents: 16250 }, 400],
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

  // Less than the full share can be recorded, as when the cap cuts it short.
  plan = arrange();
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
  await webhook("payment_intent.succeeded", planPayment(plan, 1));
  stripeReply = (call) => (call.path === "/payment_intents" ? DECLINED : processor(call));
  for (let day = 13; day <= 30; day++) {
    setNow(morning(`2026-03-${String(day).padStart(2, "0")}`));
    await cron();
  }
  await api(`/plan/pay?p=${plan.id}&i=2&sig=${sign(`plan:${plan.id}:2`)}`);
  const made = new Set(stripeCalls.filter((c) => c.method === "POST").map((c) => c.path));
  assert.deepEqual([...made].sort(), ["/checkout/sessions", "/payment_intents"]);
  for (const call of stripeCalls) {
    assert.equal(Object.keys(call.headers).some((h) => h.toLowerCase() === "stripe-version"), false);
    assert.equal(Object.keys(call.params || {}).some((k) => k.startsWith("payment_method_types")), false);
  }
});
