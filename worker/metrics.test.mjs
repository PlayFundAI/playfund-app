// Checks what reaches the events table and what the weekly metrics email
// says: customers apart from our own testing, inquiries with where they came
// from, and settled payments apart from submitted ones.
//
// Nothing here touches a real service. Every outgoing request the Worker makes
// is answered by the stand-in below, and one it does not expect is refused.
//
//   node --test            from the repo root, runs every *.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BANK_CLEARING_DAYS } from "./timing-config.js";

const ENV = {
  SUPABASE_URL: "https://database.invalid",
  SUPABASE_SERVICE_KEY: "placeholder-not-a-key",
  RESEND_API_KEY: "placeholder-not-a-key"
};
const DB = `${ENV.SUPABASE_URL}/rest/v1`;
const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

let events = [];
let emails = [];
let metrics = null;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url === `${DB}/events`) { events.push(JSON.parse(init.body)); return reply([{}], 201); }
  if (url === `${DB}/rpc/weekly_metrics`) return reply(metrics);
  if (url === "https://api.resend.com/emails") { emails.push(JSON.parse(init.body)); return reply({ id: "email_placeholder" }); }
  throw new Error(`The Worker tried to reach ${url}, which this test does not expect`);
};
const { default: worker } = await import("./index.js");

async function post(path, body, origin = "https://www.playfundai.com") {
  events = [];
  emails = [];
  const res = await worker.fetch(new Request(`https://worker.invalid${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body)
  }), ENV);
  assert.ok(res.ok, `${path} answered ${res.status}`);
  return events.filter((e) => e.event_name !== "email_sent");
}

async function digest(data) {
  metrics = data;
  emails = [];
  const waiting = [];
  await worker.scheduled({ cron: "0 14 * * 1" }, ENV, { waitUntil: (p) => waiting.push(p) });
  await Promise.all(waiting);
  assert.equal(emails.length, 1);
  return emails[0].html;
}
// The cells of the table row that starts with this label.
function cells(html, label) {
  const row = html.split("<tr>").find((r) => r.replace(/<[^>]+>/g, "|").split("|").filter(Boolean)[0] === label);
  assert.ok(row, `the email has a row for ${label}`);
  return [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1]);
}

test("an event from a preview copy is marked by the Worker, and a page cannot set the mark", async () => {
  const sent = { event_name: "screen_view", properties: { screen: "home", preview: true, from_us: true } };
  const [live] = await post("/events", sent);
  assert.deepEqual(live.properties, { screen: "home" });
  const [preview] = await post("/events", sent, "https://some-branch.playfund-app.pages.dev");
  assert.deepEqual(preview.properties, { screen: "home", preview: true });
});

test("a checkout event keeps the processor's references", async () => {
  const properties = { payment_type: "full", checkout_session: "cs_placeholder", payment_intent: "pi_placeholder" };
  const [e] = await post("/events", { event_name: "checkout_confirmed", properties });
  assert.deepEqual(e.properties, properties);
});

test("source labels are short labels, and an address or a phone number is dropped", async () => {
  const [e] = await post("/events", { event_name: "site_page_view", properties: { path: "/", source: " Face Book ", medium: "kid@family.invalid", campaign: "555-123-4567" } });
  assert.deepEqual(e.properties, { path: "/", source: "face-book", medium: null, campaign: null });
});

test("a club inquiry and a parent request carry their source and nobody's details", async () => {
  const source = { source: "newsletter", medium: "email", campaign: "january" };
  const [contact] = await post("/contact", { name: "Pat Placeholder", club: "Test Club", email: "pat@family.invalid", message: "hello", source });
  assert.equal(contact.event_name, "site_contact_submitted");
  assert.deepEqual(contact.properties, { club: "Test Club", ...source, from_us: false });

  const [request] = await post("/parent-request", { parent_name: "Pat Placeholder", club: "Test Club", email: "pat@playfundai.com", club_contact: "Sam Placeholder", source });
  assert.equal(request.event_name, "parent_request_submitted");
  assert.equal(request.properties.from_us, true);
  assert.equal(request.properties.source, "newsletter");
  for (const e of [contact, request]) assert.ok(!/Pat|Sam|@/.test(JSON.stringify(e)), "no name or address is in the event");
});

test("an inquiry from a page loaded before this change is still counted", async () => {
  const [e] = await post("/contact", { name: "Pat", club: "Test Club", email: "pat@family.invalid" });
  assert.equal(e.properties.source, null);
});

const OLD_SHAPE = {
  period: { days: 7, start: "2026-01-01T14:00:00Z", end: "2026-01-08T14:00:00Z" },
  site: { now: { visitors: 3 } }, email: {},
  app: [{ event_name: "checkout_mounted", n: 9, prev_n: 1 }]
};
const NEW_SHAPE = {
  ...OLD_SHAPE,
  site: { now: { visitors: 3, test_visitors: 2 } },
  app: [
    { event_name: "checkout_mounted", n: 9, prev_n: 1, customer: 2, test: 6, unknown: 1, prev_customer: 0 },
    { event_name: "club_registered", n: 1, prev_n: 0, customer: 1, test: 0, unknown: 0, prev_customer: 0 }
  ],
  payments: [{ state: "settled", customer: 1, test: 4, unknown: 0, prev_customer: 2 }, { state: "clearing", customer: 0, test: 1, unknown: 0, prev_customer: 0 }],
  inquiries: {
    totals: [{ kind: "parent", customer: 3, test: 1, prev_customer: 0 }, { kind: "club", customer: 0, test: 0, prev_customer: 0 }],
    sources: [{ kind: "parent", source: "<b>ad</b>", campaign: null, n: 3 }]
  },
  test_clubs: 1
};

test("the email shows customers, test and no club apart", async () => {
  const html = await digest(NEW_SHAPE);
  assert.deepEqual(cells(html, "checkout_mounted").slice(1), ["2", "6", "1", "0"]);
  assert.deepEqual(cells(html, "Settled").slice(1), ["1", "4", "0", "2"]);
  assert.deepEqual(cells(html, "Bank payment clearing now").slice(1), ["0", "1", "0", ""]);
  assert.deepEqual(cells(html, "Parent requests").slice(1), ["3", "1", "0"]);
  assert.ok(!html.includes("club_registered"), "an inquiry is not listed a second time as a product event");
  assert.ok(html.includes("&lt;b&gt;ad&lt;/b&gt;") && !html.includes("<b>ad</b>"), "a source is shown as text");
  assert.ok(html.includes("Our own visits left out: 2."));
  assert.ok(!html.includes("No club is marked"));
});

test("the email says so when no club is marked as a test club", async () => {
  assert.ok((await digest({ ...NEW_SHAPE, test_clubs: 0 })).includes("No club is marked as a test club"));
});

test("before the migration is applied the email still goes, and says testing is included", async () => {
  const html = await digest(OLD_SHAPE);
  assert.deepEqual(cells(html, "checkout_mounted").slice(1), ["9", "1"]);
  assert.ok(html.includes("Our own testing is included in every number here"));
  assert.ok(!html.includes("Customers") && !html.includes("undefined"));
});

test("the migration counts a bank payment as clearing for as long as the Worker does", () => {
  const sql = readFileSync(new URL("../migrations/2026-12-27-weekly-metrics-test-and-customer.sql", import.meta.url), "utf8");
  assert.ok(sql.includes(`bank_pending_at > now() - make_interval(days => ${BANK_CLEARING_DAYS})`));
});

// ---------------------------------------------------------------------------
// The website pages' own copy of the source reader
// ---------------------------------------------------------------------------

function sourceReader(file) {
  const page = readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8");
  const start = page.indexOf(file === "app/index.html" ? "  function visitSource(){" : "    window.pfVisitSource = function(){");
  const body = page.slice(page.indexOf("{", start), page.indexOf("} catch(e){ return {}; }", start)) + "} catch(e){ return {}; } }";
  const kept = new Map();
  const sessionStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
  return (search, referrer = "") => new Function("location", "document", "sessionStorage", "window", body)({ search }, { referrer }, sessionStorage, { location: { search } });
}

for (const file of ["index.html", "for-parents.html", "vision.html", "app/index.html"]) {
  test(`${file} keeps how the visit began, and a new campaign link replaces it`, () => {
    const read = sourceReader(file);
    assert.equal(read("", "https://search.invalid/results?q=private").source, "search.invalid");
    assert.equal(read("", "https://www.playfundai.com/").source, "search.invalid", "a later page keeps the first source");
    assert.deepEqual(read("?utm_source=ad&utm_campaign=jan"), { source: "ad", medium: null, campaign: "jan" });
    assert.equal(sourceReader(file)("", "https://www.playfundai.com/for-parents").source, null, "our own pages are not a source");
  });
}
