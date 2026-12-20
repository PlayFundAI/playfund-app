// Checks POST /athlete/:id/paid-outside, where a club marks an athlete whose
// family paid it directly (cash, a check, an app), or takes the mark back,
// and that a marked athlete cannot then be charged through a payment link.
//
// Nothing here touches a real service. Every outgoing request the Worker makes
// is answered by the stand-in below. A request the stand-in does not expect is
// refused and recorded. All keys, ids and addresses are made-up placeholders.
//
//   node --test            from the repo root, runs every *.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

const ENV = {
  SUPABASE_URL: "https://database.invalid",
  SUPABASE_SERVICE_KEY: "placeholder-not-a-key",
  SUPABASE_ANON_KEY: "placeholder-not-a-key",
  STRIPE_SECRET_KEY: "placeholder-not-a-key",
  APP_URL: "https://app.invalid/app/"
};
const DB = `${ENV.SUPABASE_URL}/rest/v1`;
const AUTH = `${ENV.SUPABASE_URL}/auth/v1/user`;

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

// One request to mark or unmark. `athlete` is the row in the stand-in
// database; a change the Worker makes is applied to it only when the row
// still matches the filter the Worker sent, as the real database would.
// Returns the reply, the row afterwards, and each change the Worker asked for.
async function mark(requestBody, {
  athlete = { id: "ath_1", club_id: "club_1", team_id: "team_1", approval_status: "approved", payment_status: "unpaid" },
  profile = { role: "club_admin", club_id: "club_1", team_id: null },
  token = "placeholder-token",
  patchFails = false,
  changeBeforePatch = null
} = {}) {
  const row = athlete ? { ...athlete } : null;
  const patches = [];
  unexpected = [];
  routes = [
    [AUTH, () => (token === "bad" ? { status: 401, data: {} } : { data: { id: "user_1" } })],
    [`${DB}/user_profiles`, () => ({ data: profile ? [profile] : [] })],
    [`${DB}/athletes`, ({ url, method, body }) => {
      if (method === "GET") return { data: row ? [row] : [] };
      if (method === "PATCH") {
        const change = JSON.parse(body);
        patches.push({ url, change });
        if (patchFails) return { status: 400, data: { code: "23514", message: "violates check constraint" } };
        if (changeBeforePatch) Object.assign(row, changeBeforePatch);
        const current = row.payment_status;
        const query = decodeURIComponent(url.split("?")[1]);
        const matches = query.includes("payment_status=eq.paid_outside")
          ? current === "paid_outside"
          : current === "unpaid" || current === null || current === undefined || current === "plan_cancelled";
        if (matches) Object.assign(row, change);
        return { status: 200, data: [] };
      }
      return { status: 405, data: {} };
    }]
  ];
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(
    new Request("https://worker.invalid/athlete/ath_1/paid-outside", {
      method: "POST",
      headers,
      body: typeof requestBody === "string" ? requestBody : JSON.stringify(requestBody)
    }),
    ENV
  );
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
  return { status: res.status, body: await res.json(), row, patches };
}

test("a club marks an athlete who is awaiting payment", async () => {
  const r = await mark({ paid: true, method: "cash" });
  assert.equal(r.status, 200);
  assert.equal(r.body.payment_status, "paid_outside");
  assert.equal(r.row.payment_status, "paid_outside");
  assert.equal(r.row.paid_outside_method, "cash");
  assert.ok(!Number.isNaN(Date.parse(r.row.paid_outside_at)));
  assert.equal(r.patches.length, 1);
  assert.match(decodeURIComponent(r.patches[0].url), /or=\(payment_status\.eq\.unpaid,payment_status\.is\.null,payment_status\.eq\.plan_cancelled\)/);
});

test("a method that is not on the list is saved as other", async () => {
  const r = await mark({ paid: true, method: "a typed note about the family" });
  assert.equal(r.row.paid_outside_method, "other");
  const none = await mark({ paid: true });
  assert.equal(none.row.paid_outside_method, "other");
});

test("an athlete with no status yet, or a cancelled plan, can be marked", async () => {
  for (const payment_status of [null, "plan_cancelled"]) {
    const r = await mark({ paid: true }, { athlete: { id: "ath_1", club_id: "club_1", team_id: "team_1", approval_status: "approved", payment_status } });
    assert.equal(r.status, 200, String(payment_status));
    assert.equal(r.row.payment_status, "paid_outside");
  }
});

test("an athlete who paid, or is paying, through PlayFund is never marked", async () => {
  for (const payment_status of ["paid_full", "bnpl_active", "bnpl_complete", "plan_active", "plan_paused"]) {
    const r = await mark({ paid: true }, { athlete: { id: "ath_1", club_id: "club_1", team_id: "team_1", approval_status: "approved", payment_status } });
    assert.equal(r.status, 409, payment_status);
    assert.equal(r.body.reason, "not_unpaid");
    assert.equal(r.row.payment_status, payment_status);
    assert.equal(r.patches.length, 0);
  }
});

test("a payment that lands while the club is marking is not written over", async () => {
  const r = await mark({ paid: true }, { changeBeforePatch: { payment_status: "paid_full" } });
  assert.equal(r.status, 409);
  assert.equal(r.body.reason, "changed");
  assert.equal(r.row.payment_status, "paid_full");
  assert.equal(r.row.paid_outside_method, undefined);
});

test("an athlete waiting for approval is not marked", async () => {
  const r = await mark({ paid: true }, { athlete: { id: "ath_1", club_id: "club_1", team_id: "team_1", approval_status: "pending", payment_status: "unpaid" } });
  assert.equal(r.status, 409);
  assert.equal(r.body.reason, "pending_approval");
  assert.equal(r.patches.length, 0);
});

test("marking twice changes nothing the second time", async () => {
  const r = await mark({ paid: true }, { athlete: { id: "ath_1", club_id: "club_1", team_id: "team_1", approval_status: "approved", payment_status: "paid_outside", paid_outside_method: "check" } });
  assert.equal(r.status, 200);
  assert.equal(r.patches.length, 0);
  assert.equal(r.row.paid_outside_method, "check");
});

test("the mark is taken back, and only from a marked athlete", async () => {
  const marked = { id: "ath_1", club_id: "club_1", team_id: "team_1", approval_status: "approved", payment_status: "paid_outside", paid_outside_method: "cash", paid_outside_at: "2026-12-20T00:00:00Z" };
  const r = await mark({ paid: false }, { athlete: marked });
  assert.equal(r.status, 200);
  assert.equal(r.row.payment_status, "unpaid");
  assert.equal(r.row.paid_outside_method, null);
  assert.equal(r.row.paid_outside_at, null);
  assert.match(r.patches[0].url, /payment_status=eq\.paid_outside/);

  const paid = await mark({ paid: false }, { athlete: { ...marked, payment_status: "paid_full" } });
  assert.equal(paid.status, 409);
  assert.equal(paid.body.reason, "not_marked");
  assert.equal(paid.row.payment_status, "paid_full");
  assert.equal(paid.patches.length, 0);

  const already = await mark({ paid: false });
  assert.equal(already.status, 200);
  assert.equal(already.patches.length, 0);
});

test("only the athlete's own club, its team's admin, or staff can mark", async () => {
  const allowed = [
    { role: "club_admin", club_id: "club_1", team_id: null },
    { role: "team_admin", club_id: "club_1", team_id: "team_1" },
    { role: "playfund_admin", club_id: null, team_id: null }
  ];
  for (const profile of allowed) {
    const r = await mark({ paid: true }, { profile });
    assert.equal(r.status, 200, profile.role);
  }
  const refused = [
    { role: "club_admin", club_id: "club_2", team_id: null },
    { role: "team_admin", club_id: "club_1", team_id: "team_2" },
    { role: "parent", club_id: "club_1", team_id: "team_1" },
    null
  ];
  for (const profile of refused) {
    const r = await mark({ paid: true }, { profile });
    assert.equal(r.status, 403, JSON.stringify(profile));
    assert.equal(r.row.payment_status, "unpaid");
    assert.equal(r.patches.length, 0);
  }
});

test("a request with no sign-in, or a bad one, is refused", async () => {
  assert.equal((await mark({ paid: true }, { token: "" })).status, 401);
  assert.equal((await mark({ paid: true }, { token: "bad" })).status, 401);
});

test("paid has to be true or false", async () => {
  for (const body of [{}, { paid: "yes" }, { paid: 1 }, "not json"]) {
    const r = await mark(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.patches.length, 0);
  }
});

test("an athlete that does not exist is not found", async () => {
  assert.equal((await mark({ paid: true }, { athlete: null })).status, 404);
});

test("before the database change has run, marking is refused with a message and nothing changes", async () => {
  const r = await mark({ paid: true }, { patchFails: true });
  assert.equal(r.status, 503);
  assert.equal(r.body.reason, "unavailable");
  assert.equal(r.row.payment_status, "unpaid");
});

// A marked athlete's payment link is closed: neither a payment in full nor a
// four-payment plan can be started for them.
test("a marked athlete cannot be charged through the payment link", async () => {
  unexpected = [];
  routes = [
    [`${DB}/athletes`, () => ({ data: [{ id: "ath_1", name: "Test Athlete", team_id: "team_1", club_id: "club_1", approval_status: "approved", payment_status: "paid_outside" }] })]
  ];
  const res = await worker.fetch(
    new Request("https://worker.invalid/athlete/ath_1/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payment_choice: "card" })
    }),
    ENV
  );
  assert.deepEqual(unexpected, [], "the Worker went past the athlete, toward the processor");
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.reason, "paid_outside");
  assert.match(body.error, /marked this registration as paid/);
});
