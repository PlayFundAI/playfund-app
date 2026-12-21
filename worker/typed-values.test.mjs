// Checks that what a person types stays text.
//
// Two layers, tested separately:
//
//   1. Every email the Worker sends, and the one page it serves, shows typed
//      values as text. These tests hand the Worker rows that hold markup, the
//      way a row stored before the second layer existed might, and read what
//      it sends.
//   2. The routes that store typed names refuse an angle bracket or a control
//      character, and leave every real name alone.
//
// Nothing here touches a real service. Every outgoing request the Worker makes
// is answered by the stand-in below, which is installed for the whole file and
// never removed. A request the stand-in does not expect is refused and
// recorded, and each call below fails if any were recorded. All keys, tokens
// and addresses are made-up placeholders.
//
//   node --test                              from the repo root, runs every *.test.mjs
//   node --test worker/typed-values.test.mjs
//
// Needs Node 22.12 or newer, which can load index.js as a module directly.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

const ENV = {
  SUPABASE_URL: "https://database.invalid",
  SUPABASE_SERVICE_KEY: "placeholder-not-a-key",
  SUPABASE_ANON_KEY: "placeholder-not-a-key",
  RESEND_API_KEY: "placeholder-not-a-key",
  STRIPE_SECRET_KEY: "placeholder-not-a-key",
  STRIPE_WEBHOOK_SECRET: "placeholder-signing-secret",
  UNSUBSCRIBE_SECRET: "placeholder-unsubscribe-secret",
  APP_URL: "https://app.invalid/app/",
  WORKER_URL: "https://worker.invalid"
};
const DB = `${ENV.SUPABASE_URL}/rest/v1`;
const WHO_AM_I = `${ENV.SUPABASE_URL}/auth/v1/user`;
const SETUP_LINK = `${ENV.SUPABASE_URL}/auth/v1/admin/generate_link`;
const PROCESSOR = "https://api.stripe.com/v1";
const MAIL = "https://api.resend.com/emails";

// A value that holds markup, an attribute, an entity and both kinds of quote.
// Shown as text it reads exactly like this. Read as markup it would add a tag.
const MARKED = `Ann <b title="t">B</b> & 'C'`;
const AS_TEXT = `Ann &lt;b title=&quot;t&quot;&gt;B&lt;/b&gt; &amp; &#39;C&#39;`;
const mark = (label) => `${label} ${MARKED}`;
const asText = (label) => `${label} ${AS_TEXT}`;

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

// One call to the Worker. `tables` maps a table name to the rows the database
// stand-in answers a read with. Every write is recorded and echoed back. The
// caller is signed in as `role` when one is given.
async function call(path, { method = "POST", body, headers = {}, tables = {}, role, setupLink, raw, refuseWrites, session } = {}) {
  const emails = [];
  const writes = [];
  unexpected = [];
  routes = [
    [WHO_AM_I, () => ({ data: { id: "user_1" } })],
    [SETUP_LINK, () => setupLink || { data: { id: "user_2", hashed_token: "placeholder-token", verification_type: "magiclink" } }],
    [`${PROCESSOR}/accounts/`, () => ({ data: { charges_enabled: true } })],
    ...(session ? [[`${PROCESSOR}/checkout/sessions/`, () => ({ data: session })]] : []),
    // The card a plan charges, read for the plan's emails.
    [`${PROCESSOR}/payment_methods/`, () => ({ data: { id: "pm_placeholder", card: { brand: "visa", last4: "4242" } } })],
    [MAIL, ({ body: sent }) => {
      emails.push(JSON.parse(sent));
      return { data: { id: "email_placeholder" } };
    }],
    [`${DB}/`, ({ url, method: verb, body: sent }) => {
      const table = url.slice(DB.length + 1).split("?")[0];
      if (verb === "GET") {
        if (table === "user_profiles") return { data: role ? [{ role, club_id: "club_1", team_id: "team_1" }] : [] };
        return { data: tables[table] || [] };
      }
      const row = sent ? JSON.parse(sent) : null;
      if (refuseWrites && refuseWrites.includes(table)) return { status: 400, data: { code: "23514", message: "placeholder" } };
      writes.push({ table, verb, row });
      return { status: verb === "POST" ? 201 : 200, data: [{ id: `${table}_new`, ...row }] };
    }]
  ];
  const res = await worker.fetch(
    new Request(`https://worker.invalid${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(role ? { Authorization: "Bearer placeholder-session" } : {}), ...headers },
      body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body)
    }),
    ENV
  );
  const text = await res.text();
  assert.deepEqual(unexpected, [], "the Worker made a request this test does not expect");
  return { status: res.status, text, emails, writes, stored: (table) => writes.filter((w) => w.table === table && w.verb === "POST").map((w) => w.row) };
}

// Rows as they might already sit in the database.
const STORED = {
  clubs: [{
    id: "club_1", code: "TESTCLB", name: mark("Club"), city: mark("City"), state: "TX",
    admin_email: "treasurer@club.invalid", fee_agreed_at: "2026-01-01T00:00:00Z", stripe_account_id: "acct_placeholder"
  }],
  teams: [{ id: "team_1", club_id: "club_1", name: mark("Team"), dues_cents: 50000 }],
  athletes: [{
    id: "ath_1", club_id: "club_1", team_id: "team_1", name: mark("Athlete"),
    parent_email: `parent@family.invalid`, payment_status: "unpaid"
  }]
};

// What every email body must satisfy, whatever else it says.
function assertTextOnly(html, what) {
  assert.ok(!html.includes("<b title"), `${what}: a stored value must not open a tag`);
  assert.ok(!html.includes(`title="t"`), `${what}: a stored value must not add an attribute`);
  assert.ok(!html.includes(MARKED), `${what}: a stored value must not appear unescaped`);
}
// The sender line is "Name <address>". Nothing typed may add a second address.
function assertOneSender(from) {
  assert.equal(from.split("<").length, 2, `one address in the sender line: ${from}`);
  assert.equal(from.split(">").length, 2, `one address in the sender line: ${from}`);
  assert.ok(from.endsWith("<admin@playfundai.com>"), `the sender is PlayFund's own address: ${from}`);
  assert.ok(!from.includes('"'), `no quotation mark in the sender line: ${from}`);
}

test("a parent's registration: the two emails show stored names as text", async () => {
  const { status, emails } = await call("/athlete", {
    body: { club_code: "TESTCLB", team_id: "team_1", athlete_name: "Zoë O'Brien-Smith", parent_email: "parent@family.invalid" },
    tables: { ...STORED, clubs: [{ ...STORED.clubs[0], fee_agreed_at: null }] }
  });
  assert.equal(status, 201);
  assert.equal(emails.length, 2, "one email to the club and one to the parent");
  for (const m of emails) {
    assertTextOnly(m.html, m.subject);
    assert.ok(m.html.includes(asText("Club")), "the club's name is shown as text");
    assert.ok(m.html.includes(asText("Team")), "the team's name is shown as text");
    assert.ok(m.html.includes("Zoë O&#39;Brien-Smith"), "the athlete's name is shown as typed");
    assertOneSender(m.from);
  }
});

test("a reminder shows stored names as text, and its links are intact", async () => {
  const { status, emails } = await call("/remind", { body: { team_id: "team_1" }, tables: STORED, role: "playfund_admin" });
  assert.equal(status, 200);
  assert.equal(emails.length, 1);
  const [m] = emails;
  assertTextOnly(m.html, "reminder");
  for (const label of ["Club", "Team", "Athlete"]) assert.ok(m.html.includes(asText(label)), `${label} name is shown as text`);
  assert.ok(m.html.includes(`href="${ENV.APP_URL}?code=TESTCLB&athlete=ath_1&method=full"`), "the pay link is unchanged");
  assert.ok(m.html.includes(`href="${ENV.WORKER_URL}/unsubscribe?email=parent%40family.invalid&sig=`), "the unsubscribe link is unchanged");
  assertOneSender(m.from);
});

test("an approval shows stored names as text", async () => {
  const { status, emails } = await call("/athlete/ath_1/approve", { tables: STORED, role: "club_admin" });
  assert.equal(status, 200);
  assert.equal(emails.length, 1);
  assertTextOnly(emails[0].html, "approval");
  for (const label of ["Club", "Team", "Athlete"]) assert.ok(emails[0].html.includes(asText(label)), `${label} name is shown as text`);
  assert.ok(emails[0].html.includes(`href="${ENV.APP_URL}?code=TESTCLB&athlete=ath_1&method=bnpl"`), "the pay link is unchanged");
  assertOneSender(emails[0].from);
});

test("a note to the club about paying directly shows stored values as text", async () => {
  const tables = { ...STORED, athletes: [{ ...STORED.athletes[0], parent_email: mark("parent@family.invalid") }] };
  const { status, emails } = await call("/athlete/ath_1/notify-club", { tables });
  assert.equal(status, 200);
  assert.equal(emails.length, 1);
  assertTextOnly(emails[0].html, "note to the club");
  for (const label of ["Club", "Team", "Athlete", "parent@family.invalid"]) {
    assert.ok(emails[0].html.includes(asText(label)), `${label} is shown as text`);
  }
});

// A payment processor event, signed the way the Worker checks it.
function signedEvent(event) {
  const raw = JSON.stringify(event);
  const t = "1700000000";
  const v1 = createHmac("sha256", ENV.STRIPE_WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
  return { raw, headers: { "stripe-signature": `t=${t},v1=${v1}` } };
}

test("a receipt shows stored names as text", async () => {
  const { raw, headers } = signedEvent({
    id: "evt_placeholder",
    type: "payment_intent.succeeded",
    data: { object: {
      id: mark("pi_placeholder"), amount_received: 50000, created: 1700000000,
      payment_method_types: ["card"], metadata: { athlete_id: "ath_1" }
    } }
  });
  const { status, emails } = await call("/webhook/stripe", { raw, headers, tables: { ...STORED, payments: [] } });
  assert.equal(status, 200);
  assert.equal(emails.length, 1);
  assertTextOnly(emails[0].html, "receipt");
  for (const label of ["Club", "Athlete", "pi_placeholder"]) assert.ok(emails[0].html.includes(asText(label)), `${label} is shown as text`);
  assertOneSender(emails[0].from);
});

test("the staff alert about a club with no rate shows stored values as text", async () => {
  const { raw, headers } = signedEvent({
    id: "evt_placeholder_2",
    type: "account.updated",
    data: { object: { id: "acct_placeholder", charges_enabled: true } }
  });
  const tables = { clubs: [{ ...STORED.clubs[0], fee_agreed_at: null, code: mark("CODE") }] };
  const { status, emails } = await call("/webhook/stripe", { raw, headers, tables });
  assert.equal(status, 200);
  assert.equal(emails.length, 1);
  assertTextOnly(emails[0].html, "rate alert");
  for (const label of ["Club", "City", "CODE"]) assert.ok(emails[0].html.includes(asText(label)), `${label} is shown as text`);
});

test("the staff alert about a new club shows what was typed as text", async () => {
  // Angle brackets are refused at the door (see below), so this is what can
  // still be typed: an ampersand and both kinds of quotation mark.
  const typed = `Bell & "Sons" 'A'`;
  const typedAsText = `Bell &amp; &quot;Sons&quot; &#39;A&#39;`;
  const { status, emails } = await call("/club/register", {
    body: { name: typed, sport: typed, city: typed, state: "", admin_name: typed, admin_email: "treasurer@club.invalid", athlete_count: 20 },
    // The account service's own words end up in the alert when a link fails.
    setupLink: { status: 500, data: { error_code: "unexpected_failure", msg: MARKED } }
  });
  assert.equal(status, 201);
  const alert = emails.find((m) => m.to.includes("admin@playfundai.com"));
  assert.ok(alert, "an internal alert is sent");
  assertTextOnly(alert.html, "new club alert");
  assert.ok(!alert.html.includes(typed), "typed values do not appear unescaped");
  assert.ok(alert.html.includes(`>${typedAsText}</h2>`), "the club name is shown as text");
  assert.ok(alert.html.includes(`<td>${typedAsText} (treasurer@club.invalid)</td>`), "the contact is shown as text");
  assert.ok(alert.html.includes(`<td>${typedAsText}</td>`), "sport and city are shown as text");
  assert.ok(alert.html.includes(AS_TEXT), "the failure detail is shown as text");
});

test("the unsubscribe page shows the address as text", async () => {
  const email = mark("parent@family.invalid");
  const sig = createHmac("sha256", ENV.UNSUBSCRIBE_SECRET).update(email.toLowerCase().trim()).digest("hex");
  const { status, text } = await call(`/unsubscribe?email=${encodeURIComponent(email)}&sig=${sig}`, { method: "GET" });
  assert.equal(status, 200);
  assert.match(text, /<h2>You&#39;re unsubscribed<\/h2>/);
  assertTextOnly(text, "unsubscribe page");
  assert.ok(text.includes(asText("parent@family.invalid")), "the address is shown as text");
});

test("the sender name drops what an address line reads as structure", async () => {
  const tables = { ...STORED, clubs: [{ ...STORED.clubs[0], name: `Northside <other@elsewhere.invalid> "FC"\r\nBcc: x` }] };
  const { emails } = await call("/remind", { body: { team_id: "team_1" }, tables, role: "playfund_admin" });
  assert.equal(emails.length, 1);
  assertOneSender(emails[0].from);
  assert.equal(emails[0].from, "Northside other@elsewhere.invalid FC Bcc: x via PlayFund <admin@playfundai.com>");
});

// ---------------------------------------------------------------------------
// The second layer: what the routes accept and refuse.
// ---------------------------------------------------------------------------

const REAL_NAMES = [
  "Zoë O'Brien-Smith", "José Ángel de la Cruz", "Seán Ó Súilleabháin", "D’Angelo Russell Jr.",
  "Anne-Marie St. Pierre", "李小龙", "Мария Иванова", "محمد علي", "Nguyễn Thị Minh Khai", "Åsa Björk",
  "Ng", "Mary-Kate & Ashley", `Robert "Bobby" Tables`
];
const REFUSED_TEXT = [
  ["a tag", "Sam <b>Jones</b>"],
  ["one angle bracket", "Sam < Jones"],
  ["a closing angle bracket", "Sam > Jones"],
  ["a null character", "Sam\u0000Jones"],
  ["an escape character", "Sam\u001bJones"],
  ["only spaces, which is no name at all", "   "],
  ["too many characters", "S".repeat(300)],
  ["a number", 42],
  ["a list", ["Sam"]],
  ["an object", { name: "Sam" }]
];
test("a family's payment email lists the club's fee lines and offers four payments", async () => {
  const withFees = (fees) => ({ ...STORED, teams: [{ ...STORED.teams[0], fees }] });
  const listed = await call("/athlete/ath_1/approve", { tables: withFees([{ label: mark("Fee"), amount: 350 }, { label: "Uniforms", amount: 150 }]), role: "club_admin" });
  const html = listed.emails[0].html;
  assertTextOnly(html, "approval with fee lines");
  assert.ok(html.includes(asText("Fee")), "the fee name is shown as text");
  assert.ok(html.includes(">Uniforms</td>") && html.includes(">$150</td>") && html.includes(">$350</td>"));
  assert.ok(html.includes('>$125<span style="font-size:13px;font-weight:500;color:#9CA3AF;"> x 4</span>'), "a quarter of the dues, four times");
  assert.ok(html.includes("Commonly 4 payments, if approved"));
  assert.ok(!html.includes("/mo"), "nothing is described as monthly");

  // Lines that do not add up to the dues are left out, and so is an empty list.
  for (const fees of [[{ label: "Uniforms", amount: 150 }], [], null, undefined]) {
    const plain = await call("/athlete/ath_1/approve", { tables: withFees(fees), role: "club_admin" });
    assert.ok(!plain.emails[0].html.includes("Uniforms"), JSON.stringify(fees));
    assert.ok(plain.emails[0].html.includes("Season dues"));
  }

  // Dues that do not divide evenly show cents.
  const odd = await call("/athlete/ath_1/approve", { tables: { ...STORED, teams: [{ ...STORED.teams[0], dues_cents: 5000 }] }, role: "club_admin" });
  assert.ok(odd.emails[0].html.includes(">$12.50<span"));
});

const ATHLETE = { club_code: "TESTCLB", team_id: "team_1", athlete_name: "Sam Jones", parent_email: "parent@family.invalid" };
const UNPAID_CLUB = { ...STORED, clubs: [{ ...STORED.clubs[0], fee_agreed_at: null }] };

test("POST /athlete keeps real names exactly as typed", async () => {
  for (const name of REAL_NAMES) {
    const { status, stored } = await call("/athlete", { body: { ...ATHLETE, athlete_name: `  ${name} ` }, tables: UNPAID_CLUB });
    assert.equal(status, 201, name);
    assert.equal(stored("athletes").length, 1, name);
    assert.equal(stored("athletes")[0].name, name, "stored as typed, trimmed");
  }
});

test("POST /athlete refuses a name that is not a name, and stores and sends nothing", async () => {
  for (const [what, name] of REFUSED_TEXT) {
    const { status, text, writes, emails } = await call("/athlete", { body: { ...ATHLETE, athlete_name: name }, tables: UNPAID_CLUB });
    assert.equal(status, 400, what);
    assert.match(JSON.parse(text).error, /name/i, what);
    assert.deepEqual(writes, [], `${what}: nothing is stored`);
    assert.deepEqual(emails, [], `${what}: nothing is sent`);
  }
});

test("a tab or a line break inside a name becomes a space", async () => {
  // A name pasted from a spreadsheet can carry either.
  const athlete = await call("/athlete", { body: { ...ATHLETE, athlete_name: "Sam\tJones \r\n Jr." }, tables: UNPAID_CLUB });
  assert.equal(athlete.status, 201);
  assert.equal(athlete.stored("athletes")[0].name, "Sam Jones Jr.");
  const team = await call("/team", { body: { ...TEAM, name: "12U\tGirls", fees: [{ label: "Kit\tand ball", amount: 100 }] }, role: "club_admin" });
  assert.equal(team.status, 201);
  assert.equal(team.stored("teams")[0].name, "12U Girls");
  assert.deepEqual(team.stored("teams")[0].fees, [{ label: "Kit and ball", amount: 100 }]);
});

test("a field left as spaces counts as left empty", async () => {
  const athlete = await call("/athlete", { body: { ...ATHLETE, parent_phone: "   " }, tables: UNPAID_CLUB });
  assert.equal(athlete.status, 201);
  assert.equal(athlete.stored("athletes")[0].parent_phone, null);
  const team = await call("/team", { body: { ...TEAM, age_group: "  " }, role: "club_admin" });
  assert.equal(team.status, 201);
  assert.equal(team.stored("teams")[0].age_group, null);
  const club = await call("/club/register", { body: { ...CLUB, city: " ", state: "", admin_name: "   " } });
  assert.equal(club.status, 201);
  assert.equal(club.stored("clubs")[0].city, null);
  assert.equal(club.stored("clubs")[0].state, null);
  assert.ok(!("admin_name" in club.stored("clubs")[0]));

  // A required field left as spaces is refused, and the reply says why.
  const noName = await call("/athlete", { body: { ...ATHLETE, athlete_name: "   " }, tables: UNPAID_CLUB });
  assert.equal(noName.status, 400);
  assert.equal(JSON.parse(noName.text).error, "The athlete's name is required.");
  const noClub = await call("/club/register", { body: { ...CLUB, name: "   " } });
  assert.equal(noClub.status, 400);
  assert.equal(JSON.parse(noClub.text).error, "The club name is required.");
  assert.deepEqual(noClub.writes, []);
});

test("a refusal says what the rule is", async () => {
  const { status, text } = await call("/athlete", { body: { ...ATHLETE, athlete_name: "Sam <b>Jones</b>" }, tables: UNPAID_CLUB });
  assert.equal(status, 400);
  assert.equal(JSON.parse(text).error, "The athlete's name can't include <, > or control characters, and must be 120 characters or fewer.");
});

test("a long fee name is cut to 80 characters, as it always was", async () => {
  const { status, stored } = await call("/team", { body: { ...TEAM, fees: [{ label: "K".repeat(200), amount: 100 }] }, role: "club_admin" });
  assert.equal(status, 201);
  assert.deepEqual(stored("teams")[0].fees, [{ label: "K".repeat(80), amount: 100 }]);
});

test("POST /athlete applies the same rule to the parent's email and phone", async () => {
  for (const field of ["parent_email", "parent_phone"]) {
    for (const value of [`"Pat" <parent@family.invalid>`, "parent@family.invalid\r\nBcc: x@elsewhere.invalid", "x".repeat(300)]) {
      const { status, writes, emails } = await call("/athlete", { body: { ...ATHLETE, [field]: value }, tables: UNPAID_CLUB });
      assert.equal(status, 400, `${field}: ${value.slice(0, 30)}`);
      assert.deepEqual(writes, []);
      assert.deepEqual(emails, []);
    }
  }
  const { status, stored } = await call("/athlete", {
    body: { ...ATHLETE, parent_email: "  Pat.O'Neil+kids@Family.Invalid ", parent_phone: " +1 (555) 010-0199 " },
    tables: UNPAID_CLUB
  });
  assert.equal(status, 201);
  assert.equal(stored("athletes")[0].parent_email, "pat.o'neil+kids@family.invalid");
  assert.equal(stored("athletes")[0].parent_phone, "+1 (555) 010-0199");
});

// A team needs a season start, and a deadline at least 7 days before it.
const TEAM = { club_id: "club_1", name: "12U Girls", dues_cents: 50000, season_start: "2027-01-30", dues_due_date: "2027-01-15" };

test("POST /team keeps real names and refuses the rest", async () => {
  for (const name of ["12U Girls – Año 2", "Under-10s (Red)", "Boys' A & B", "U12"]) {
    const { status, stored } = await call("/team", {
      body: { ...TEAM, name, age_group: "12U", fees: [{ label: "Coach's fee & kit", amount: 100 }] },
      role: "club_admin"
    });
    assert.equal(status, 201, name);
    assert.equal(stored("teams")[0].name, name);
    assert.equal(stored("teams")[0].age_group, "12U");
    assert.deepEqual(stored("teams")[0].fees, [{ label: "Coach's fee & kit", amount: 100 }]);
  }
  for (const [what, name] of REFUSED_TEXT) {
    const { status, writes } = await call("/team", { body: { ...TEAM, name }, role: "club_admin" });
    assert.equal(status, 400, what);
    assert.deepEqual(writes, [], `${what}: nothing is stored`);
  }
  for (const extra of [{ age_group: "12U <b>" }, { fees: [{ label: "Kit <b>", amount: 100 }] }]) {
    const { status, writes } = await call("/team", { body: { ...TEAM, ...extra }, role: "club_admin" });
    assert.equal(status, 400, JSON.stringify(extra));
    assert.deepEqual(writes, []);
  }
});

const CLUB = {
  name: "Test Club", sport: "Basketball", city: "Testville", state: "TX",
  admin_email: "treasurer@club.invalid", admin_name: "Test Treasurer", athlete_count: 20,
  teams: [{ name: "12U", age_group: "12U", dues: 500 }]
};

test("POST /club/register keeps real names exactly as typed", async () => {
  const typed = { name: "  São Paulo FC Juniors – O'Fallon  ", city: " Coeur d'Alene ", admin_name: " Zoë O'Brien-Smith " };
  const { status, stored } = await call("/club/register", { body: { ...CLUB, ...typed } });
  assert.equal(status, 201);
  const [club] = stored("clubs");
  assert.equal(club.name, "São Paulo FC Juniors – O'Fallon");
  assert.equal(club.city, "Coeur d'Alene");
  assert.equal(club.state, "TX");
  assert.equal(club.sport, "Basketball");
  assert.equal(club.admin_name, "Zoë O'Brien-Smith");
  assert.equal(club.admin_email, "treasurer@club.invalid");
  assert.equal(stored("teams")[0].name, "12U");
});

test("POST /club/register refuses markup in any typed field, and stores and sends nothing", async () => {
  const bad = "Sam <b>Jones</b>";
  for (const change of [
    { name: bad }, { sport: bad }, { city: bad }, { state: bad }, { admin_name: bad },
    { admin_email: `treasurer@club.invalid <b>` }, { teams: [{ name: bad }] }, { teams: [{ name: "12U", age_group: bad }] }
  ]) {
    const { status, writes, emails } = await call("/club/register", { body: { ...CLUB, ...change } });
    assert.equal(status, 400, JSON.stringify(change));
    assert.deepEqual(writes, [], `${JSON.stringify(change)}: nothing is stored`);
    assert.deepEqual(emails, [], `${JSON.stringify(change)}: nothing is sent`);
  }
});

test("POST /invite refuses markup in the name or the address", async () => {
  const INVITE = { email: "coach@club.invalid", display_name: "Coach Kim", role: "team_admin", club_id: "club_1", team_id: "team_1" };
  for (const change of [{ display_name: "Coach <b>Kim</b>" }, { email: "coach@club.invalid <b>" }]) {
    const { status, writes } = await call("/invite", { body: { ...INVITE, ...change }, role: "club_admin" });
    assert.equal(status, 400, JSON.stringify(change));
    assert.deepEqual(writes, []);
  }
});

// The invite is our own email: it names the club and the team as text, links
// to our page and never to the database's own verify address.
test("POST /invite sends one PlayFund email naming the club and the team", async () => {
  // The Worker refuses markup in a typed name, so the stored club and team carry the marks.
  const INVITE = { email: "Coach@Club.invalid", display_name: "Kim O'Neil", role: "team_admin", club_id: "club_1", team_id: "team_1" };
  const { status, emails, stored } = await call("/invite", { body: INVITE, role: "club_admin", tables: STORED });
  assert.equal(status, 201);
  assert.equal(emails.length, 1);
  const [mail] = emails;
  assert.deepEqual(mail.to, ["coach@club.invalid"]);
  assert.equal(mail.from, "PlayFund <admin@playfundai.com>");
  assert.equal(mail.subject, `${mark("Club")} invited you to manage ${mark("Team")} on PlayFund`);
  assertTextOnly(mail.html, "invite");
  assert.ok(mail.html.includes(asText("Club")) && mail.html.includes(asText("Team")));
  assert.ok(mail.html.includes("Hi Kim. "));
  assert.match(mail.html, /href="https:\/\/[^"?]+\?club_verify=placeholder-token&verify_type=magiclink"/);
  assert.ok(!mail.html.includes("/auth/v1/verify"), "the link is to our page");
  assert.ok(!/—|stripe|klarna/i.test(mail.html + mail.text + mail.subject));
  assert.deepEqual(stored("user_profiles"), []);
});

test("POST /invite: a team from another club, or a link that could not be made, sends nothing", async () => {
  const INVITE = { email: "coach@club.invalid", display_name: "Coach Kim", role: "team_admin", club_id: "club_1", team_id: "team_1" };
  const noTeam = await call("/invite", { body: INVITE, role: "club_admin", tables: { clubs: STORED.clubs } });
  assert.equal(noTeam.status, 404);
  assert.deepEqual([noTeam.emails, noTeam.writes], [[], []]);
  const noLink = await call("/invite", { body: INVITE, role: "club_admin", tables: STORED, setupLink: { status: 500, data: { msg: "placeholder" } } });
  assert.equal(noLink.status, 502);
  assert.deepEqual([noLink.emails, noLink.writes], [[], []]);
});

test("POST /invite: when the role cannot be saved, no email goes out and the caller is told", async () => {
  const INVITE = { email: "coach@club.invalid", display_name: "Coach Kim", role: "team_admin", club_id: "club_1", team_id: "team_1" };
  const { status, text, emails } = await call("/invite", { body: INVITE, role: "club_admin", tables: STORED, refuseWrites: ["user_profiles"] });
  assert.equal(status, 500);
  assert.match(text, /could not be saved, so no email was sent/);
  assert.deepEqual(emails, []);
});

// --- A refund made at the processor --------------------------------------------

test("a refund at the processor is put on the payment's record, as the charge's own total", async () => {
  const refund = (amount) => signedEvent({ id: "evt_refund", type: "charge.refunded", data: { object: { id: "ch_placeholder", payment_intent: "pi_placeholder", amount: 500, amount_refunded: amount } } });
  const first = refund(200);
  const part = await call("/webhook/stripe", { raw: first.raw, headers: first.headers, tables: STORED });
  assert.equal(part.status, 200);
  const written = part.writes.filter((w) => w.table === "payments");
  assert.deepEqual(written.map((w) => [w.verb, w.row]), [["PATCH", { refunded_cents: 200 }]]);
  assert.deepEqual(part.writes.filter((w) => w.table === "athletes"), [], "the athlete's status is left alone");
  assert.deepEqual(part.emails, []);
  // Not recorded: the processor is told, so it sends the event again.
  const again = refund(500);
  const lost = await call("/webhook/stripe", { raw: again.raw, headers: again.headers, tables: STORED, refuseWrites: ["payments"] });
  assert.equal(lost.status, 500);
  // A charge with no payment on it is taken and nothing is written.
  const odd = signedEvent({ id: "evt_refund_odd", type: "charge.refunded", data: { object: { id: "ch_placeholder", payment_intent: null, amount_refunded: 500 } } });
  const none = await call("/webhook/stripe", { raw: odd.raw, headers: odd.headers, tables: STORED });
  assert.equal(none.status, 200);
  assert.deepEqual(none.writes, []);
});

// --- A bank payment while it clears -------------------------------------------

const CLEARING = { ...STORED, athletes: [{ ...STORED.athletes[0], bank_pending_at: new Date().toISOString() }] };
const marks = (writes) => writes.filter((w) => w.table === "athletes" && w.verb === "PATCH" && "bank_pending_at" in w.row).map((w) => w.row.bank_pending_at);

test("a bank payment is put on record when it is submitted, by the processor's report or by the returning page", async () => {
  const { raw, headers } = signedEvent({ id: "evt_processing", type: "payment_intent.processing", data: { object: { id: "pi_placeholder", metadata: { athlete_id: "ath_1" } } } });
  const reported = await call("/webhook/stripe", { raw, headers, tables: STORED });
  assert.equal(reported.status, 200);
  assert.equal(marks(reported.writes).length, 1);
  assert.ok(Date.parse(marks(reported.writes)[0]) > 0);
  assert.deepEqual(reported.emails, []);

  const asked = (session) => call("/checkout/session-status?session_id=cs_placeholder&athlete=ath_1", { method: "GET", tables: STORED, session: { metadata: { athlete_id: "ath_1" }, ...session } });
  const waiting = await asked({ status: "complete", payment_status: "unpaid" });
  assert.equal(marks(waiting.writes).length, 1);
  for (const session of [{ status: "open", payment_status: "unpaid" }, { status: "complete", payment_status: "paid" }]) {
    assert.deepEqual((await asked(session)).writes, [], JSON.stringify(session));
  }
});

test("while a bank payment clears, the family is not reminded and cannot pay a second time", async () => {
  const again = await call("/athlete/ath_1/checkout", { body: { payment_choice: "card" }, tables: CLEARING });
  assert.equal(again.status, 409);
  assert.equal(JSON.parse(again.text).reason, "bank_pending");
  const plan = await call("/athlete/ath_1/plan", { body: { consent: true, terms_version: "placeholder" }, tables: CLEARING });
  assert.notEqual(plan.status, 200);
  assert.deepEqual(plan.writes, []);

  const reminded = await call("/remind", { body: { team_id: "team_1", club_id: "club_1" }, role: "club_admin", tables: CLEARING });
  assert.deepEqual(reminded.emails, []);
  const usual = await call("/remind", { body: { team_id: "team_1", club_id: "club_1" }, role: "club_admin", tables: STORED });
  assert.equal(usual.emails.length, 1, "the same family is reminded when nothing is clearing");
  // A reminder is counted as sent, like every other email.
  const counted = usual.stored("events").filter((e) => e.event_name === "email_sent");
  assert.equal(counted.length, 1);
  assert.equal(counted[0].properties.kind, "Payment reminder");
  // Ten days on with no word from the processor, the family is unpaid again.
  const stale = { ...STORED, athletes: [{ ...STORED.athletes[0], bank_pending_at: new Date(Date.now() - 11 * 864e5).toISOString() }] };
  const later = await call("/athlete/ath_1/checkout", { body: { payment_choice: "card" }, tables: stale });
  assert.notEqual(JSON.parse(later.text).reason, "bank_pending");
});

test("a bank payment that is turned down clears the mark and tells the parent; a declined card does not email", async () => {
  const failed = (object) => signedEvent({ id: "evt_failed", type: "payment_intent.payment_failed", data: { object: { id: "pi_placeholder", amount: 50000, metadata: { athlete_id: "ath_1" }, ...object } } });
  const bank = await call("/webhook/stripe", { ...failed({ payment_method_types: ["us_bank_account"], last_payment_error: { message: "placeholder", payment_method: { type: "us_bank_account" } } }), tables: { ...CLEARING, payments: [] } });
  assert.equal(bank.status, 200);
  assert.deepEqual(marks(bank.writes), [null]);
  assert.equal(bank.emails.length, 1);
  const [mail] = bank.emails;
  assert.deepEqual(mail.to, ["parent@family.invalid"]);
  assertTextOnly(mail.html, "bank payment failed");
  assert.ok(mail.html.includes(asText("Athlete")) && mail.html.includes("$500.00"));
  assert.ok(mail.html.includes("code=TESTCLB&athlete=ath_1"));
  assert.ok(!/—|stripe|klarna/i.test(mail.html + mail.subject));
  assertOneSender(mail.from);

  const card = await call("/webhook/stripe", { ...failed({ payment_method_types: ["card"], last_payment_error: { message: "placeholder", payment_method: { type: "card" } } }), tables: { ...STORED, payments: [] } });
  assert.deepEqual(card.emails, []);
  assert.deepEqual(marks(card.writes), []);
});

// --- The four-payment plan's emails ------------------------------------------

// A plan as it might sit in the database, for the athlete and club above.
// The clock is set, because plan emails only go out in the daytime.
const PLAN_NOW = "2026-03-13T15:00:00Z";
const PLAN = {
  id: "plan_1", athlete_id: "ath_1", club_id: "club_1", parent_email: "parent@family.invalid",
  total_cents: 50000, status: "active", terms_version: "2026-12-12", stripe_customer: "cus_placeholder", stripe_payment_method: null,
  fee_bps: 1000, date_moved_at: null, confirmed_email_sent_at: null, paused_email_sent_at: null, checkout_started_at: null
};
const planPart = (number, due_date, fields = {}) => ({
  id: `inst_${number}`, plan_id: "plan_1", number, amount_cents: 12500, due_date, status: "due", attempts: 0,
  attempt_state: null, checkout_session: null, stripe_payment_intent: null, last_attempt_at: null, reminder_sent_at: null, failed_email_sent_at: null, retry_email_sent_at: null, shortfall_sent_cents: 0, ...fields
});
async function atPlanTime(run) {
  mock.timers.enable({ apis: ["Date"], now: new Date(PLAN_NOW) });
  try {
    return await run();
  } finally {
    mock.timers.reset();
  }
}
function assertPlanEmail(mail, subjectStart) {
  assert.ok(mail.subject.startsWith(subjectStart), `${mail.subject} starts with ${subjectStart}`);
  // The subject names the club and never the athlete.
  assert.ok(!mail.subject.includes("Athlete"), `${mail.subject}: no athlete in the subject`);
  assertTextOnly(mail.html, mail.subject);
  for (const label of ["Club", "Athlete"]) assert.ok(mail.html.includes(asText(label)), `${mail.subject}: ${label} is shown as text`);
  assertOneSender(mail.from);
  // Plain and kind: none of these words belong in a plan email.
  for (const word of ["collections", "credit", "legal", "fee", "Stripe", "Klarna", "guarantee"]) {
    assert.ok(!new RegExp(`\\b${word}`, "i").test(mail.html.replace(/<style>[^]*?<\/style>/, "")), `${mail.subject}: no "${word}"`);
  }
  assert.ok(!mail.html.includes("\u2014") && !mail.subject.includes("\u2014"), `${mail.subject}: no em dash`);
}

test("the plan's first payment: the receipt and the schedule show stored names as text", async () => {
  const { raw, headers } = signedEvent({
    id: "evt_plan_first",
    type: "payment_intent.succeeded",
    data: { object: {
      id: "pi_plan_first", amount_received: 12500, created: 1700000000, payment_method_types: ["card"],
      customer: "cus_placeholder", payment_method: "pm_placeholder",
      metadata: { athlete_id: "ath_1", payment_choice: "plan", plan_id: "plan_1", installment: "1" }
    } }
  });
  const tables = {
    ...STORED, payments: [],
    payment_plans: [{ ...PLAN, status: "pending" }],
    plan_installments: [planPart(1, "2026-03-13"), planPart(2, "2026-03-27"), planPart(3, "2026-04-10"), planPart(4, "2026-04-24")]
  };
  const { status, emails } = await atPlanTime(() => call("/webhook/stripe", { raw, headers, tables }));
  assert.equal(status, 200);
  assert.equal(emails.length, 2);
  assertTextOnly(emails[0].html, "plan receipt");
  assert.ok(emails[0].html.includes("This is payment 1 of 4 on your payment plan."));
  assertPlanEmail(emails[1], "Your payment plan with ");
  assert.ok(emails[1].subject.endsWith(" is set up"));
  assert.ok(emails[1].html.includes("Payment 2 of 4, Mar 27, 2026"));
  assert.ok(emails[1].html.includes("your Visa card ending in 4242"));
});

test("the plan's reminder and its failed-payment email show stored names as text", async () => {
  // A payment coming up in two days.
  const coming = {
    ...STORED,
    payment_plans: [PLAN],
    plan_installments: [planPart(1, "2026-02-13", { status: "paid" }), planPart(2, "2026-03-15"), planPart(3, "2026-03-29"), planPart(4, "2026-04-12")]
  };
  const reminder = await atPlanTime(() => call("/admin/run-plan-sweep", { tables: coming, role: "playfund_admin" }));
  assert.equal(reminder.status, 200);
  assert.equal(reminder.emails.length, 1);
  assertPlanEmail(reminder.emails[0], "Upcoming payment on your payment plan with ");
  // A payment whose card was declined two days ago. The one after it waits.
  const declined = {
    ...STORED,
    payment_plans: [PLAN],
    plan_installments: [
      planPart(1, "2026-02-13", { status: "paid" }),
      planPart(2, "2026-03-11", { status: "failed_retrying", attempts: 1, attempt_state: "declined", last_attempt_at: "2026-03-11T15:00:00Z" }),
      planPart(3, "2026-03-15"),
      planPart(4, "2026-03-29")
    ]
  };
  const failed = await atPlanTime(() => call("/admin/run-plan-sweep", { tables: declined, role: "playfund_admin" }));
  assert.equal(failed.status, 200);
  assert.equal(failed.emails.length, 1);
  assertPlanEmail(failed.emails[0], "A payment didn't go through on your payment plan with ");
});

test("the plan's paused email shows stored names as text", async () => {
  const tables = {
    ...STORED,
    payment_plans: [{ ...PLAN, status: "paused" }],
    plan_installments: [planPart(1, "2026-02-01", { status: "paid" }), planPart(2, "2026-02-15", { status: "missed", attempts: 5 }), planPart(3, "2026-03-01"), planPart(4, "2026-03-29")]
  };
  const { status, emails } = await atPlanTime(() => call("/admin/run-plan-sweep", { tables, role: "playfund_admin" }));
  assert.equal(status, 200);
  assert.equal(emails.length, 1);
  assertPlanEmail(emails[0], "Your payment plan with ");
  assert.ok(emails[0].subject.endsWith(" is paused"));
});

test("the pages behind a plan link show nothing typed as markup", async () => {
  const { status, text } = await call(`/plan/pay?p=${encodeURIComponent("<b>x</b>")}&i=2&sig=abc`, { method: "GET" });
  assert.equal(status, 403);
  assert.ok(!text.includes("<b>x</b>"));
});
