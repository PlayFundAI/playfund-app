// Checks that the app page, public/app/index.html, shows what people type as
// text.
//
// The page builds most of its screens by joining strings and writing them
// with innerHTML. The rule it follows is at escapeHtml in the page: anything a
// person typed, and anything that came back from the Worker or from the
// device's saved state, is escaped before it is joined in.
//
// These tests run the page's own script, unchanged, against a stand-in for
// the browser. Nothing is loaded in a real browser and nothing leaves this
// computer: the stand-in's fetch answers from the rows below and refuses
// anything else. Every value in those rows that the test does not set itself
// comes back as a string that would add a tag if it were read as markup. Each
// screen is then drawn and every innerHTML write is read back:
//
//   - the only tags and attributes in it are the page's own;
//   - the typed value is there, character for character, as text;
//   - no value is written into an onclick. Buttons get the value handed to
//     their handler instead, exactly as stored.
//
// The last test makes sure no write was skipped: every innerHTML write in the
// page is either drawn by these tests or is one fixed string. A new write
// fails here until a test draws it.
//
//   node --test                           from the repo root, runs every *.test.mjs
//   node --test worker/app-text.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { applicationFeeCents } from "./fees.js";
import { planSchedule, planAmountAllowed, clubShareCents as planClubShareCents } from "./plan.js";
import { todayInUS } from "./timing.js";
import { PLAN_PAYMENTS, PLAN_SPACING_DAYS, PLAN_MAX_AMOUNT_CENTS, PLAN_MIN_PAYMENT_CENTS, PLAN_TERMS_VERSION } from "./plan-config.js";

const PAGE_NAME = "public/app/index.html";
const page = readFileSync(new URL(`../${PAGE_NAME}`, import.meta.url), "utf8");
const pageLines = page.split("\n");

// The app's script is the longest inline <script> block in the page.
const script = (() => {
  let best = null;
  for (let i = 0; i < pageLines.length; i++) {
    if (pageLines[i].trim() !== "<script>") continue;
    let end = i + 1;
    while (end < pageLines.length && pageLines[end].trim() !== "</script>") end++;
    if (!best || end - i > best.end - best.start) best = { start: i, end };
  }
  assert.ok(best && best.end - best.start > 1000, "the app's script was not found in the page");
  // lineOffset makes line numbers in the script the page's own line numbers.
  return {
    firstLine: best.start + 2,
    lastLine: best.end,
    compiled: new vm.Script(pageLines.slice(best.start + 1, best.end).join("\n"), { filename: PAGE_NAME, lineOffset: best.start + 1 })
  };
})();

// ---------------------------------------------------------------------------
// Typed values
// ---------------------------------------------------------------------------

// What a field holds when the test has not said otherwise. Read as markup it
// would open a <u> tag with a pf attribute, and the quotation marks would end
// an attribute it was written into.
const typed = (field) => `ZQX${field}"'&<u pf=1>`;
// The same for a field the page reads as a date. It holds no digit, because
// the date parser will make a date out of almost anything that has one.
const typedDate = (field) => `ZQX${field}"'&<u pf>`;

// A row whose every unset field is a typed value.
function row(fields = {}) {
  return new Proxy(fields, {
    get(target, key) {
      if (typeof key === "symbol" || key in target) return target[key];
      if (key === "then" || key === "toJSON" || key === "length") return undefined;
      return typed(key);
    }
  });
}

// ---------------------------------------------------------------------------
// Reading markup back
// ---------------------------------------------------------------------------

// Splits a string of markup into tags and text the way a browser would begin
// to: a "<" followed by a letter or a slash starts a tag, and the tag runs to
// the next ">" outside a quoted attribute value.
function readMarkup(html) {
  const tags = [];
  const texts = [];
  let text = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) { text += html.slice(i); break; }
    text += html.slice(i, lt);
    if (!/[a-zA-Z/!?]/.test(html[lt + 1] || "")) { text += "<"; i = lt + 1; continue; }
    if (text) { texts.push(text); text = ""; }
    let j = lt + 1;
    const closing = html[j] === "/";
    if (closing) j++;
    let name = "";
    while (j < html.length && !/[\s/>]/.test(html[j])) name += html[j++];
    const attrs = [];
    for (;;) {
      while (j < html.length && /[\s/]/.test(html[j])) j++;
      if (j >= html.length || html[j] === ">") { j++; break; }
      let attr = html[j++];
      while (j < html.length && !/[\s/>=]/.test(html[j])) attr += html[j++];
      while (j < html.length && /\s/.test(html[j])) j++;
      let value = null;
      if (html[j] === "=") {
        j++;
        while (j < html.length && /\s/.test(html[j])) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, j + 1);
          value = html.slice(j + 1, end === -1 ? html.length : end);
          j = end === -1 ? html.length : end + 1;
        } else {
          value = "";
          while (j < html.length && !/[\s>]/.test(html[j])) value += html[j++];
        }
      }
      attrs.push([attr.toLowerCase(), value]);
    }
    tags.push({ name: name.toLowerCase(), closing, attrs });
    i = j;
  }
  if (text) texts.push(text);
  return { tags, texts };
}

const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

// The page's own markup. A tag or attribute outside these lists means a value
// was read as markup, or that the page gained new markup and this list needs
// the new name.
const OWN_TAGS = new Set(["div", "span", "p", "b", "small", "button", "input", "option", "svg", "path", "circle", "line", "polyline", "rect"]);
const OWN_ATTRS = new Set([
  "class", "style", "title", "type", "placeholder", "value", "inputmode", "aria-label", "onclick", "oninput", "data-payout-for", "data-kind", "data-payment", "data-plan", "data-installment",
  "viewbox", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
  "d", "cx", "cy", "r", "rx", "x", "y", "x1", "y1", "x2", "y2", "width", "height", "points"
]);
const looksTyped = (s) => /zqx|pf=1|u pf/i.test(s);

// Fails unless `html` is the page's own markup around text. Returns the text
// and attribute values in it, decoded, for the "as typed" checks.
function ownMarkupOnly(html, where) {
  const { tags, texts } = readMarkup(html);
  const shown = texts.map(decode);
  for (const tag of tags) {
    assert.ok(OWN_TAGS.has(tag.name), `${where}: <${tag.name}> is not the page's own markup. A value was read as markup.\n${html}`);
    for (const [attr, value] of tag.attrs) {
      assert.ok(OWN_ATTRS.has(attr), `${where}: the attribute "${attr}" on <${tag.name}> is not the page's own. A value was read as markup.\n${html}`);
      if (attr.startsWith("on")) {
        assert.ok(!looksTyped(value || ""), `${where}: a value was written into ${attr}.\n${html}`);
      } else if (value !== null) {
        shown.push(decode(value));
      }
    }
  }
  return shown;
}

test("the check itself tells text from markup", () => {
  const name = typed("name");
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  assert.deepEqual(ownMarkupOnly(`<div class="roster-name">${esc(name)}</div>`, "escaped"), ["roster-name", name].reverse());
  assert.deepEqual(ownMarkupOnly(`<input type="text" value="${esc(name)}">`, "escaped attribute"), ["text", name]);
  assert.throws(() => ownMarkupOnly(`<div class="roster-name">${name}</div>`, "raw text"), /read as markup/);
  assert.throws(() => ownMarkupOnly(`<input type="text" value="${name}">`, "raw attribute"), /read as markup/);
  assert.throws(() => ownMarkupOnly(`<div class="athlete-avatar"><p</div>`, "raw initials"), /read as markup/);
  assert.throws(() => ownMarkupOnly(`<button onclick="go('${esc(name)}')">x</button>`, "value in a handler"), /written into onclick/);
  assert.throws(() => ownMarkupOnly(`<div>${name.slice(-8).toUpperCase()}</div>`, "raw tail"), /read as markup/);
});

// ---------------------------------------------------------------------------
// A stand-in for the browser
// ---------------------------------------------------------------------------

const allWrites = [];   // every innerHTML write made by any test: { line, html }

function openPage({ answers = [] } = {}) {
  const writes = [];
  const refused = [];
  const elements = new Map();

  // Does markup this element was given hold what `selector` asks for? Enough
  // of querySelector for the page: class and tag selectors on a row it just
  // wrote. An element the page did not write is assumed to hold anything.
  const holds = (html, selector) => !html || selector.split(/\s+/).pop().split(/(?=[.#])/).every((part) =>
    part.startsWith(".") ? new RegExp(`class="[^"]*\\b${part.slice(1)}\\b`).test(html) : part.startsWith("#") ? true : html.includes(`<${part}`));

  function element(id = "") {
    let html = "";
    let found = {};
    const node = {
      id, value: "", disabled: false, textContent: "", offsetHeight: 0, parentNode: null, children: [],
      listeners: {}, dataset: {},
      style: new Proxy({ setProperty() {}, removeProperty() {} }, { get: (t, k) => (k in t ? t[k] : ""), set: (t, k, v) => { t[k] = v; return true; } }),
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      get innerHTML() { return html; },
      set innerHTML(value) {
        html = String(value);
        found = {};
        const frame = (new Error().stack || "").split("\n").find((l) => l.includes(`${PAGE_NAME}:`)) || "";
        const line = Number((frame.match(/:(\d+):\d+\)?$/) || [])[1]);
        const write = { line, html };
        writes.push(write);
        allWrites.push(write);
      },
      get firstChild() { return node.children[0] || null; },
      querySelector(selector) {
        if (!holds(html, selector)) return null;
        return found[selector] || (found[selector] = element());
      },
      querySelectorAll: () => [],
      appendChild(child) { node.children.push(child); child.parentNode = node; return child; },
      removeChild(child) { node.children = node.children.filter((c) => c !== child); return child; },
      addEventListener(type, fn) { (node.listeners[type] = node.listeners[type] || []).push(fn); },
      setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
      focus() {}, click() {},
      // What the page asked for with querySelector on this element.
      found: (selector) => found[selector] || null
    };
    return node;
  }
  const byId = (id) => elements.get(id) || (elements.set(id, element(id)), elements.get(id));

  const storage = () => {
    const kept = new Map();
    return { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => { kept.set(k, String(v)); }, removeItem: (k) => { kept.delete(k); } };
  };

  const events = [];
  const sandbox = {
    document: {
      getElementById: byId,
      createElement: () => element(),
      createTextNode: (text) => ({ textContent: String(text) }),
      querySelector: () => element("screen-home"),
      querySelectorAll: () => [],
      addEventListener() {},
      body: element("body")
    },
    sessionStorage: storage(),
    localStorage: storage(),
    location: { search: "", hash: "", pathname: "/app/" },
    history: { replaceState() {} },
    scrollTo() {},
    addEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    console: { log() {}, warn() {}, error() {} },
    URLSearchParams,
    // Answers from the rows the test gave, and from nowhere else.
    fetch: async (input, init = {}) => {
      const url = String(input);
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path === "/events") { events.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) }; }
      for (const [pattern, answer] of answers) {
        if (pattern.test(path)) {
          const { status = 200, data } = typeof answer === "function" ? answer({ path, init }) : answer;
          return { ok: status >= 200 && status < 300, status, json: async () => data };
        }
      }
      // Opening an athlete's page asks the Worker how the athlete stands.
      // A test that does not say gets "nothing to report".
      if (path.startsWith("/athletes/status")) return { ok: true, status: 200, json: async () => ({ statuses: [] }) };
      refused.push(url);
      throw new Error(`The page tried to reach ${url}, which this test does not expect`);
    }
  };
  sandbox.window = sandbox;
  const app = vm.createContext(sandbox);
  script.compiled.runInContext(app);

  return {
    app, byId, writes, refused, events,
    // Lets work the page started and did not wait for run to its end.
    settle: async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); },
    // Every write so far must be the page's own markup. Returns what it shows.
    shown() {
      assert.deepEqual(refused, [], "the page made a request this test does not expect");
      return writes.flatMap((w) => ownMarkupOnly(w.html, `${PAGE_NAME}:${w.line}`));
    }
  };
}

const showsAsTyped = (shown, value, what) =>
  assert.ok(shown.some((s) => s.includes(value)), `${what} is shown exactly as typed: ${value}`);

// Presses the button the page wired in a row and returns what the handler was
// called with.
function press(rowElement, selector, calls) {
  const button = rowElement.found(selector);
  assert.ok(button && button.listeners.click && button.listeners.click.length === 1, `the ${selector} button has one click handler`);
  calls.length = 0;
  button.listeners.click[0]();
  return calls[0];
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const athlete = (fields = {}) => row({ approval_status: "approved", payment_status: "unpaid", payment_method: null, ...fields });
const pendingAthlete = () => athlete({ id: typed("pending_id"), name: typed("pending_name"), parent_email: typed("pending_email"), approval_status: "pending" });
const unpaidAthlete = () => athlete({ id: typed("unpaid_id"), name: typed("unpaid_name"), parent_email: typed("unpaid_email") });
const paidAthlete = () => athlete({ id: typed("paid_id"), name: typed("paid_name"), parent_email: typed("paid_email"), payment_status: "paid_full", payment_method: "card" });
const mixedRoster = () => [pendingAthlete(), unpaidAthlete(), paidAthlete()];
const team = (fields = {}) => row({ id: "team_1", dues_cents: 50000, athletes: mixedRoster(), ...fields });
const club = (fields = {}) => row({ id: "club_1", code: "TESTCLB", fee_bps: 800, fee_agreed_at: "2026-01-01T00:00:00Z", teams: [team()], ...fields });

const CLUB_SESSION = JSON.stringify({ access_token: "placeholder-session", user: { role: "club_admin" } });

// ---------------------------------------------------------------------------
// Club screens
// ---------------------------------------------------------------------------

test("club overview: team cards and the approval list", async () => {
  const p = openPage({ answers: [[/^\/club\/club_1\/stripe-status$/, { data: { charges_enabled: true, connected: true } }]] });
  p.app.state.club = club({ teams: [team({ name: typed("team_name") })] });
  p.app.openClubOverview();
  await p.settle();
  const shown = p.shown();
  showsAsTyped(shown, typed("team_name"), "the team name");
  showsAsTyped(shown, typed("pending_name"), "the athlete awaiting approval");

  const empty = openPage({ answers: [[/stripe-status$/, { data: { charges_enabled: true } }]] });
  empty.app.state.club = club({ teams: [], fee_agreed_at: null });
  empty.app.openClubOverview();
  await empty.settle();
  empty.shown();

  const noAthletes = openPage({ answers: [[/stripe-status$/, { data: { charges_enabled: true } }]] });
  noAthletes.app.state.club = club({ teams: [team({ athletes: [] })] });
  noAthletes.app.openClubOverview();
  await noAthletes.settle();
  noAthletes.shown();
});

test("club roster: every row, and the buttons hand over the stored id and name", () => {
  const p = openPage();
  const calls = [];
  p.app.approvePendingAthlete = (...args) => calls.push(["approve", ...args]);
  p.app.deleteRosterAthlete = (...args) => calls.push(["remove", ...args]);
  p.app.state.club = club();
  p.app.state.team = p.app.state.club.teams[0];
  p.app.openRoster();
  const shown = p.shown();
  for (const field of ["pending_name", "pending_email", "unpaid_name", "paid_name"]) showsAsTyped(shown, typed(field), field);

  const rows = p.byId("rosterList").children.filter((c) => c.innerHTML);
  assert.equal(rows.length, 3, "three roster rows");
  const pending = rows.find((r) => r.innerHTML.includes("roster-action-btn approve"));
  assert.deepEqual(press(pending, ".roster-action-btn.approve", calls), ["approve", typed("pending_id")]);
  assert.deepEqual(press(pending, ".roster-action-btn.danger", calls), ["remove", typed("pending_id"), typed("pending_name")]);
  for (const r of rows.filter((x) => x !== pending)) {
    assert.equal(r.found(".roster-action-btn.approve"), null, "an approved athlete has no approve button");
    const [, id, name] = press(r, ".roster-action-btn.danger", calls);
    assert.ok([typed("unpaid_id"), typed("paid_id")].includes(id) && [typed("unpaid_name"), typed("paid_name")].includes(name));
  }
});

test("club roster: the note under the totals, in each of its four states", () => {
  for (const athletes of [[], [paidAthlete()], [unpaidAthlete()], [paidAthlete(), unpaidAthlete()]]) {
    const p = openPage();
    p.app.state.club = club({ teams: [team({ athletes })] });
    p.app.state.team = p.app.state.club.teams[0];
    p.app.openRoster();
    p.shown();
  }
});

// A family that paid the club directly. The club marks the athlete, and can
// take the mark back. A marked athlete counts as a family that has paid, and
// as no money collected.
test("club roster: an athlete is marked as paid outside PlayFund, and the mark is taken back", async () => {
  const sent = [];
  const p = openPage({
    answers: [[/^\/athlete\/[^/]+\/paid-outside$/, ({ init, path }) => {
      sent.push({ path, method: init.method, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      return { data: { success: true, payment_status: JSON.parse(init.body).paid ? "paid_outside" : "unpaid" } };
    }], [/^\/admin\/clubs\/club_1\/payments/, { data: { payments: [] } }]]
  });
  p.app.sessionStorage.setItem("pf_club_session", CLUB_SESSION);
  const asked = [];
  p.app.ask = async (opts) => { asked.push(opts); return true; };
  p.app.state.club = club({ teams: [team({ athletes: [unpaidAthlete(), paidAthlete(), pendingAthlete()] })] });
  p.app.state.team = p.app.state.club.teams[0];
  p.app.openRoster();
  p.shown();

  // The newest row for an athlete: the stand-in page keeps the rows of earlier drawings.
  const rowOf = (name) => p.byId("rosterList").children.filter((c) => c.innerHTML && c.innerHTML.includes("ZQX" + name)).pop();
  const unpaid = rowOf("unpaid_name");
  assert.match(unpaid.innerHTML, /class="roster-mark-link mark"/, "an athlete awaiting payment can be marked");
  assert.equal(rowOf("paid_name").found(".roster-mark-link"), null, "an athlete who paid here has no such link");
  assert.equal(rowOf("pending_name").found(".roster-mark-link"), null, "nor has one waiting for approval");

  const link = unpaid.found(".roster-mark-link");
  assert.equal(link.listeners.click.length, 1);
  link.listeners.click[0]();
  await p.settle();
  assert.equal(asked.length, 1, "the club is asked first");
  assert.match(asked[0].body, /no cash back is earned/);
  assert.deepEqual(sent, [{ path: "/athlete/" + encodeURIComponent(typed("unpaid_id")) + "/paid-outside", method: "POST", auth: "Bearer placeholder-session", body: { paid: true } }]);

  p.shown();
  const marked = rowOf("unpaid_name");
  assert.match(marked.innerHTML, /status-pill status-paid">Paid outside</);
  assert.ok(!marked.innerHTML.includes("data-payout-for"), "no payout date is looked up for it");
  assert.equal(p.byId("statFundedFraction").textContent, "2/3", "it counts as a family that has paid");
  assert.equal(p.app.athleteShareCents(p.app.state.team.athletes.find((a) => a.payment_status === "paid_outside"), 50000, { fee_bps: 800 }), 0, "and as no money for the club through PlayFund");

  assert.match(marked.innerHTML, /class="roster-mark-link unmark"/, "the mark can be taken back");
  const back = marked.found(".roster-mark-link");
  back.listeners.click[0]();
  await p.settle();
  assert.deepEqual(sent[1].body, { paid: false });
  p.shown();
  assert.match(rowOf("unpaid_name").innerHTML, /class="roster-mark-link mark"/, "and the athlete is awaiting payment again");
});

test("club roster: the club says no, or the Worker refuses, and nothing is marked", async () => {
  const sent = [];
  const p = openPage({
    answers: [[/^\/athlete\/[^/]+\/paid-outside$/, ({ init }) => { sent.push(init.body); return { status: 409, data: { error: typed("refusal"), reason: "not_unpaid" } }; }]]
  });
  p.app.sessionStorage.setItem("pf_club_session", CLUB_SESSION);
  p.app.state.club = club({ teams: [team({ athletes: [unpaidAthlete()] })] });
  p.app.state.team = p.app.state.club.teams[0];
  p.app.openRoster();
  p.shown();
  const press1 = async () => { p.byId("rosterList").children.filter((c) => c.innerHTML).pop().found(".roster-mark-link").listeners.click[0](); await p.settle(); };

  p.app.ask = async () => false;
  await press1();
  assert.equal(sent.length, 0, "nothing is sent when the club says no");

  p.app.ask = async () => true;
  await press1();
  assert.equal(sent.length, 1);
  p.shown();
  assert.equal(p.byId("toastStack").children[0].found(".toast-text").textContent, typed("refusal"), "the Worker's reason, as text");
  assert.equal(p.app.state.team.athletes[0].payment_status, "unpaid");
});

test("sending payment links: the result line", async () => {
  const p = openPage({
    answers: [[/^\/club\/club_1\/send-payment-links$/, { data: { sent: typed("sent"), skipped: { length: typed("skipped") } } }]]
  });
  p.app.sessionStorage.setItem("pf_club_session", CLUB_SESSION);
  p.app.ask = async () => true;
  p.app.state.club = club();
  await p.app.sendPaymentLinks();
  const shown = p.shown();
  showsAsTyped(shown, typed("sent"), "the count the Worker sent back");
  showsAsTyped(shown, typed("skipped"), "the skipped count the Worker sent back");
});

test("adding a team: fee rows keep what was typed", () => {
  const p = openPage();
  p.app.state.club = club();
  p.app.showAddTeamScreen();
  // The form opens with one empty row per example, each showing its example.
  assert.equal(p.app.addTeamFees.length, 6);
  assert.ok(p.app.addTeamFees.every((f) => f.label === "" && f.amount === 0), "every example row starts empty");
  const opened = p.byId("addTeamFeeList").children.filter((c) => c.innerHTML).slice(-6).map((r) => r.innerHTML.match(/placeholder="([^"]*)"/)[1]);
  assert.deepEqual(opened, ["e.g. Registration", "e.g. Uniforms", "e.g. Coaching", "e.g. Facilities", "e.g. Equipment", "e.g. Tournament entry"]);
  p.app.addTeamFees = [{ label: typed("fee_label"), amount: 250 }, { label: "", amount: 0 }];
  p.app.renderAddTeamFees();
  showsAsTyped(p.shown(), typed("fee_label"), "the fee name in its input");
  p.app.showInviteAdminScreen();
  p.shown();
});

// ---------------------------------------------------------------------------
// Roster import
// ---------------------------------------------------------------------------

const rosterRows = (p, text) => JSON.parse(JSON.stringify(p.app.parseRosterText(text))).map((r) => [r.name, r.email, r.phone, r.problem]);

test("adding a team: blank example rows are left out, and an amount with no name is asked for", async () => {
  const sent = [];
  const p = openPage({ answers: [[/^\/team$/, ({ init }) => { sent.push(JSON.parse(init.body)); return { data: { team: { id: "team_new", name: "New team", dues_cents: 500, athletes: [] } } }; }], [/./, { data: {} }]] });
  p.app.sessionStorage.setItem("pf_club_session", CLUB_SESSION);
  p.app.state.club = club({ default_deadline_days_before_season: 7 });
  p.app.showAddTeamScreen();
  p.byId("addTeamName").value = "New team";
  p.byId("addTeamStart").value = "2027-03-01";

  p.app.addTeamFees[2].amount = 5;
  await p.app.submitAddTeam();
  assert.match(p.byId("addTeamError").textContent, /^Give the \$5 fee a name/);
  assert.equal(sent.length, 0, "nothing is saved until it has a name");

  p.app.addTeamFees[2].label = "Coaching";
  await p.app.submitAddTeam();
  await p.settle();
  assert.equal(sent.length, 1);
  assert.deepEqual(plain(sent[0].fees), [{ label: "Coaching", amount: 5 }], "only the row that was filled in is sent");
  assert.equal(sent[0].dues_cents, 500);
});

test("roster import: pasted lines, spreadsheet rows and a CSV file all read the same", () => {
  const p = openPage();
  const want = [["Jordan Smith", "parent@family.invalid", "(804) 555-0123", ""], ["Ana Díaz-O'Neil", "ana@family.invalid", "", ""]];
  assert.deepEqual(rosterRows(p, "Jordan Smith, Parent@Family.invalid, (804) 555-0123\n\nAna Díaz-O'Neil, ana@family.invalid"), want, "commas");
  assert.deepEqual(rosterRows(p, "Jordan Smith\tparent@family.invalid\t(804) 555-0123\r\nAna Díaz-O'Neil\tana@family.invalid\t"), want, "tabs, as copied from a spreadsheet");
  assert.deepEqual(rosterRows(p, "Jordan Smith parent@family.invalid (804) 555-0123\nAna Díaz-O'Neil <ana@family.invalid>"), want, "nothing between the cells");
  assert.deepEqual(rosterRows(p, "\uFEFFAthlete,Parent email,Phone\n\"Jordan Smith\",parent@family.invalid,(804) 555-0123\n\"Ana Díaz-O'Neil\",ana@family.invalid,"), want, "a CSV file with a header");
  assert.deepEqual(rosterRows(p, "Jordan,Smith,parent@family.invalid"), [["Jordan Smith", "parent@family.invalid", "", ""]], "first and last name in two cells");
  assert.deepEqual(rosterRows(p, "Jordan Smith,Mary Smith,parent@family.invalid"), [["Jordan Smith", "parent@family.invalid", "", ""]], "a parent's name is not the athlete's");
});

test("roster import: a header picks the columns, and only name, email and phone are read", () => {
  const p = openPage();
  const sheet = [
    "Last Name,First Name,Birthdate,Address,Parent Name,Parent Email,Parent Cell,Team",
    "Smith,Jordan,2014-03-02,\"1 Main St, Apt 2\",Mary Smith,mary@family.invalid,804-555-0123,12U",
    "Lee,Sam,2013-11-20,9 Oak Rd,Pat Lee,pat@family.invalid,,12U"
  ].join("\n");
  assert.deepEqual(rosterRows(p, sheet), [
    ["Jordan Smith", "mary@family.invalid", "804-555-0123", ""],
    ["Sam Lee", "pat@family.invalid", "", ""]
  ]);
  const kept = JSON.stringify(p.app.parseRosterText(sheet));
  for (const dropped of ["2014", "Main St", "Mary Smith", "12U"]) assert.ok(!kept.includes(dropped), `${dropped} is not kept`);
});

test("roster import: lines that cannot be added say why, and repeats are skipped", () => {
  const p = openPage();
  assert.deepEqual(rosterRows(p, "Jordan Smith\n, parent@family.invalid\nSam Lee, not-an-email"), [
    ["Jordan Smith", "", "", "No parent email"],
    ["", "parent@family.invalid", "", "No athlete name"],
    ["Sam Lee", "", "", "No parent email"]
  ]);
  const rows = p.app.markRosterDuplicates(
    p.app.parseRosterText("Jordan Smith, parent@family.invalid\njordan  smith, PARENT@family.invalid\nSam Lee, pat@family.invalid\nJordan Smith, other@family.invalid"),
    [{ name: "Sam Lee", parent_email: "pat@family.invalid" }]
  );
  assert.deepEqual(Array.from(rows, (r) => r.problem), ["", "Listed twice", "Already on this roster", ""], "a sibling with another parent's email is not a repeat");
});

test("roster import: each athlete is added with one request, and what was typed is drawn as text", async () => {
  const sent = [];
  const p = openPage({ answers: [
    [/^\/athlete$/, ({ init }) => {
      const body = JSON.parse(init.body);
      sent.push([init.headers.Authorization, body]);
      if (body.athlete_name === "Sam Lee" && sent.length < 4) return { status: 400, data: { error: typed("import_error") } };
      return { status: 201, data: { athlete: { id: `ath_${sent.length}`, name: body.athlete_name, parent_email: body.parent_email }, payment_invite_sent: true } };
    }],
    [/stripe-status$/, { data: { charges_enabled: true } }]
  ] });
  p.app.sessionStorage.setItem("pf_club_session", CLUB_SESSION);
  const live = club({ teams: [team({ athletes: [] })] });
  p.app.state.club = live;
  p.app.state.team = live.teams[0];
  p.app.showAddAthleteScreen();
  p.byId("rosterImportText").value = `${typed("import_name")}, parent@family.invalid, 804-555-0123\nSam Lee, pat@family.invalid\nNo Email Here`;
  p.app.checkRosterImport();
  assert.match(p.byId("rosterImportMsg").textContent, /^2 athletes are ready to add\. 1 line will be skipped\./);
  assert.equal(p.byId("rosterImportAddBtn").textContent, "Add 2 athletes");
  // Rows are built from elements and textContent, never from markup.
  const drawn = p.byId("rosterImportPreview").children;
  assert.equal(drawn.length, 3);
  assert.equal(drawn[0].children[0].children[0].textContent, typed("import_name"));
  assert.equal(drawn[2].children[1].children[0].textContent, "No parent email");
  assert.equal(drawn[2].children[1].children[1].textContent, "Edit", "every row that is not added yet can be edited");

  await p.app.submitRosterImport();
  await p.settle();
  assert.deepEqual(sent, [
    ["Bearer placeholder-session", { club_code: "TESTCLB", team_id: "team_1", athlete_name: typed("import_name"), parent_email: "parent@family.invalid", parent_phone: "804-555-0123" }],
    ["Bearer placeholder-session", { club_code: "TESTCLB", team_id: "team_1", athlete_name: "Sam Lee", parent_email: "pat@family.invalid", parent_phone: null }]
  ]);
  assert.equal(live.teams[0].athletes.length, 1, "the athlete that was added is on the roster");
  // What the Worker said about the one it refused is written with textContent.
  assert.ok(p.byId("rosterImportMsg").textContent.startsWith("Added 1 athlete. Payment links were emailed to 1 parent. 1 could not be added."));
  assert.equal(p.byId("rosterImportAddBtn").textContent, "Try 1 again");

  // Trying again sends only the one that failed.
  sent.push(null, null);
  await p.app.submitRosterImport();
  await p.settle();
  assert.equal(sent.length, 5);
  assert.equal(sent[4][1].athlete_name, "Sam Lee");
  assert.equal(live.teams[0].athletes.length, 2);
  p.shown();
});

// A row in the checked list is fixed in place: Edit opens its three fields,
// Save keeps them if they pass the same checks as a pasted line.
test("roster import: a checked row is edited in place, and the count and the repeats follow", async () => {
  const sent = [];
  const p = openPage({ answers: [
    [/^\/athlete$/, ({ init }) => { const body = JSON.parse(init.body); sent.push(body); return { status: 201, data: { athlete: { id: `ath_${sent.length}`, name: body.athlete_name, parent_email: body.parent_email }, payment_invite_sent: true } }; }],
    [/./, { data: {} }]
  ] });
  p.app.sessionStorage.setItem("pf_club_session", CLUB_SESSION);
  const live = club({ teams: [team({ athletes: [] })] });
  p.app.state.club = live;
  p.app.state.team = live.teams[0];
  p.app.showAddAthleteScreen();
  p.byId("rosterImportText").value = "Jordan Smith, parent@family.invalid\nNo Email Here\nSam Lee, pat@family.invalid";
  p.app.checkRosterImport();
  const rows = () => p.byId("rosterImportPreview").children.slice(-3);
  const status = (r) => r.children[1].children[0].textContent;
  assert.match(p.byId("rosterImportMsg").textContent, /^2 athletes are ready to add\. 1 line will be skipped\. Press Edit beside it to fix it/);

  // Edit opens the fields with what was read from the line.
  rows()[1].children[1].children[1].listeners.click[0]();
  let editor = rows()[1];
  const [nameIn, emailIn, phoneIn, errEl, actions] = editor.children;
  assert.deepEqual([nameIn.value, emailIn.value, phoneIn.value], ["No Email Here", "", ""]);

  // A save that would not pass is refused with a sentence, and nothing changes.
  actions.children[0].listeners.click[0]();
  editor = rows()[1];
  assert.equal(editor.children[3].textContent, "Enter one parent email address.");
  assert.equal(p.byId("rosterImportAddBtn").textContent, "Add 2 athletes");

  // A good save: the row is ready and the count moves.
  editor.children[0].value = `  ${typed("edited_name")}  `;
  editor.children[1].value = " New.Parent@Family.invalid ";
  editor.children[2].value = "804-555-0199";
  editor.children[4].children[0].listeners.click[0]();
  assert.equal(status(rows()[1]), "Ready");
  assert.equal(rows()[1].children[0].children[0].textContent, typed("edited_name"), "the name is drawn as text");
  assert.equal(rows()[1].children[0].children[1].textContent, "new.parent@family.invalid · 804-555-0199");
  assert.match(p.byId("rosterImportMsg").textContent, /^3 athletes are ready to add\. If your club/);
  assert.equal(p.byId("rosterImportAddBtn").textContent, "Add 3 athletes");

  // Editing a row into a copy of another marks it, and editing it back clears it.
  const edit = (i, name, email) => {
    rows()[i].children[1].children[1].listeners.click[0]();
    const e = rows()[i];
    e.children[0].value = name; e.children[1].value = email;
    e.children[4].children[0].listeners.click[0]();
  };
  edit(2, "jordan  smith", "PARENT@family.invalid");
  assert.equal(status(rows()[2]), "Listed twice");
  assert.equal(p.byId("rosterImportAddBtn").textContent, "Add 2 athletes");
  edit(2, "Sam Lee", "pat@family.invalid");
  assert.equal(status(rows()[2]), "Ready");

  // Cancel leaves the row as it was.
  rows()[0].children[1].children[1].listeners.click[0]();
  rows()[0].children[0].value = "Someone Else";
  rows()[0].children[4].children[1].listeners.click[0]();
  assert.equal(rows()[0].children[0].children[0].textContent, "Jordan Smith");

  // What is added is what the rows say now.
  await p.app.submitRosterImport();
  await p.settle();
  assert.deepEqual(sent.map((b) => [b.athlete_name, b.parent_email, b.parent_phone]), [
    ["Jordan Smith", "parent@family.invalid", null],
    [typed("edited_name"), "new.parent@family.invalid", "804-555-0199"],
    ["Sam Lee", "pat@family.invalid", null]
  ]);
});

// A bank payment comes back from the processor finished but not yet paid.
// The parent is told it was submitted, never that it was paid, and the
// athlete's screen says so until it clears.
test("bank payment: a finished checkout still awaiting its money shows as submitted", async () => {
  let session = { status: "complete", payment_status: "unpaid" };
  const p = openPage({ answers: [[/^\/checkout\/session-status/, () => ({ data: session })], [/./, { data: {} }]] });
  p.app.state.checkoutSessionId = "cs_placeholder";
  assert.equal(await p.app.checkoutAwaitingBank("ath_1"), true);
  assert.equal(await p.app.checkoutWasAbandoned("ath_1"), false);
  session = { status: "open", payment_status: "unpaid" };
  assert.equal(await p.app.checkoutAwaitingBank("ath_1"), false, "an open session was not submitted");
  assert.equal(await p.app.checkoutWasAbandoned("ath_1"), true);
  session = { status: "complete", payment_status: "paid" };
  assert.equal(await p.app.checkoutAwaitingBank("ath_1"), false, "a paid session is not waiting");
  p.app.state.checkoutSessionId = null;
  assert.equal(await p.app.checkoutAwaitingBank("ath_1"), false, "no session, no claim");

  const a = { id: "p1", supabaseId: "ath_1", name: typed("bank_athlete"), paymentStatus: null };
  p.app.state.athletes = [a];
  p.app.showBankSubmitted(a);
  assert.equal(p.byId("confirmBankSub").textContent, `Your payment for ${typed("bank_athlete")} is on its way from your bank account.`);
  p.app.renderBankPendingNote(a);
  assert.match(p.byId("bankPendingNote").textContent, /^A bank payment for this registration was submitted on \w+ \d+\. .* You don\u2019t need to pay again\. If your bank turns it down, we\u2019ll email you and the ways to pay will be back here\.$/);
  // Once it is paid, or long after, the note is gone.
  p.app.renderBankPendingNote({ ...a, paymentStatus: "full" });
  assert.equal(p.byId("bankPendingNote").style.display, "none");
  p.app.renderBankPendingNote({ ...a, bankSubmittedAt: new Date(Date.now() - 11 * 86400000).toISOString() });
  assert.equal(p.byId("bankPendingNote").style.display, "none");
});

test("bank payment: the club's roster says clearing, and the note follows the Worker", async () => {
  const p = openPage({ answers: [[/^\/athletes\/status/, () => ({ data: { statuses: [{ id: "ath_1", payment_status: "unpaid", approval_status: "approved", bank_pending_at: answer }] } })], [/./, { data: {} }]] });
  let answer = new Date().toISOString();
  const now = new Date().toISOString(), old = new Date(Date.now() - 11 * 86400000).toISOString();
  assert.equal(p.app.rosterStatusLabel({ bank_pending_at: now }, "unpaid"), "Bank payment clearing");
  assert.equal(p.app.rosterStatusLabel({ bank_pending_at: old }, "unpaid"), "Awaiting payment", "not for ever");
  assert.equal(p.app.rosterStatusLabel({ bank_pending_at: now }, "paid_full"), "Paid");
  assert.equal(p.app.rosterStatusLabel({}, "unpaid"), "Awaiting payment");
  // A refund made at the processor shows on the roster and leaves the club's totals.
  assert.equal(p.app.rosterStatusLabel({ refunded_cents: 500, refund_full: true }, "paid_full"), "Refunded");
  assert.equal(p.app.rosterStatusLabel({ refunded_cents: 200, refund_full: false }, "paid_full"), "Partly refunded");
  assert.equal(p.app.rosterPillClass({ refunded_cents: 500, refund_full: true }, true), "status-refunded");
  assert.equal(p.app.rosterPillClass({}, true), "status-paid");
  assert.equal(p.app.rosterPillClass({}, false), "status-unpaid");
  assert.equal(p.app.athleteShareCents({ payment_status: "paid_full", payment_method: "card", refunded_cents: 50000, refund_full: true }, 50000, {}), 0);
  assert.equal(p.app.paidOutsideLink(p.app.rosterBankClearing({ bank_pending_at: now }, "unpaid") ? "" : "unpaid"), "", "no marking as paid directly while a payment clears");

  // The line above the roster does not ask the club to chase a family that has paid.
  assert.equal(p.app.rosterUnpaidLine(0, 3), "No families have paid yet. Send a reminder to get things moving.");
  assert.equal(p.app.rosterUnpaidLine(1, 3), "No payments have cleared yet. 1 bank payment is clearing and will show as paid in a few business days. Reminders skip that family. A reminder goes only to families who have not paid.");
  assert.equal(p.app.rosterUnpaidLine(2, 2), "No payments have cleared yet. 2 bank payments are clearing and will show as paid in a few business days. Reminders skip those families.");
  assert.equal(p.app.rosterClearingLine(0), "");

  // Opening the athlete's page asks the Worker, and says whether anything changed.
  const opened = { id: "p2", supabaseId: "ath_1", name: "Sam", paymentStatus: null, approvalStatus: "approved" };
  p.app.state.athletes = [opened];
  assert.equal(await p.app.refreshAthleteOnOpen(opened), true);
  assert.equal(opened.bankSubmittedAt, answer);
  assert.equal(await p.app.refreshAthleteOnOpen(opened), false, "the same answer twice changes nothing");

  // Another device: the Worker's answer puts the note there, and takes it away.
  const a = { id: "p1", supabaseId: "ath_1", name: "Sam", paymentStatus: null, approvalStatus: "approved" };
  await p.app.syncPaymentStatuses([a]);
  assert.equal(a.bankSubmittedAt, answer);
  answer = null;
  a.bankSubmittedAt = old;
  await p.app.syncPaymentStatuses([a]);
  assert.equal(a.bankSubmittedAt, null);
});

test("team admin roster: every row, and the buttons hand over the stored id and name", async () => {
  const live = club();
  const p = openPage({ answers: [[/^\/club\/TESTCLB$/, { data: { club: live } }]] });
  const calls = [];
  p.app.approveAthleteTeamAdmin = (...args) => calls.push(["approve", ...args]);
  p.app.deleteAthleteTeamAdmin = (...args) => calls.push(["remove", ...args]);
  await p.app.openTeamAdminView({ access_token: "placeholder-session", user: row({ team: row({ id: "team_1" }), club: row({ code: "TESTCLB" }) }) });
  const shown = p.shown();
  for (const field of ["pending_name", "pending_email", "unpaid_name", "paid_name"]) showsAsTyped(shown, typed(field), field);

  const rows = p.byId("teamAdminRosterList").children.filter((c) => c.innerHTML);
  assert.equal(rows.length, 3, "three roster rows");
  const pending = rows.find((r) => r.innerHTML.includes("roster-action-btn approve"));
  assert.deepEqual(press(pending, ".roster-action-btn.approve", calls), ["approve", typed("pending_id")]);
  assert.deepEqual(press(pending, ".roster-action-btn.danger", calls), ["remove", typed("pending_id"), typed("pending_name")]);

  const empty = openPage({ answers: [[/^\/club\/TESTCLB$/, { data: { club: club({ teams: [team({ athletes: [] })] }) } }]] });
  await empty.app.openTeamAdminView({ access_token: "placeholder-session", user: row({ team: row({ id: "team_1" }), club: row({ code: "TESTCLB" }) }) });
  empty.shown();
});

test("club registration: a refusal shows the Worker's reason, as text", async () => {
  const form = { reg1ClubName: "Test Club", reg1Sport: "Basketball", reg1Athletes: "20", regDues: "500", reg1Name: "Test Treasurer", reg1Email: "treasurer@club.invalid" };
  const submit = async (answer) => {
    const p = openPage({ answers: [[/^\/club\/register$/, answer]] });
    for (const [id, value] of Object.entries(form)) p.byId(id).value = value;
    p.app.regSubmitForm();
    await p.settle();
    p.shown();
    return p.byId("reg1Error").textContent;
  };
  assert.equal(await submit({ status: 400, data: { error: typed("reason") } }), typed("reason"));
  assert.match(await submit({ status: 500, data: { error: typed("reason") } }), /^Something went wrong submitting your registration\./);
  assert.match(await submit({ status: 400, data: {} }), /^Something went wrong submitting your registration\./);
});

// ---------------------------------------------------------------------------
// Parent screens
// ---------------------------------------------------------------------------

// A parent's device with saved athletes at one club.
function parentPage(athletes, teamFields = {}) {
  // The payment screen asks the Worker what the rest of the family has paid.
  const p = openPage({ answers: [[/^\/athlete\/[^/]+$/, { data: { athlete: { family_paid_elsewhere_cents: 100000 } } }]] });
  const theClub = club({ name: typed("club_name"), teams: [team({ name: typed("team_name"), dues: 500, ...teamFields })] });
  p.app.clubCache.TESTCLB = theClub;
  p.app.state.athletes = athletes.map((fields) => row({ clubId: "club_1", teamId: "team_1", paymentStatus: null, history: null, ...fields }));
  return p;
}

test("parent home, settings and the combined plan", () => {
  const p = parentPage([
    { id: typed("local_id_1"), name: typed("first_child") },
    { id: typed("local_id_2"), name: "<u pf=1> <u pf=1>" }
  ]);
  const calls = [];
  p.app.payCombinedAthlete = (...args) => calls.push(args);
  p.app.renderAthleteList();
  p.app.goToParentSettings();
  p.app.openCombinedPlan();
  const shown = p.shown();
  for (const value of [typed("first_child"), "<u pf=1> <u pf=1>", typed("club_name"), typed("team_name"), "<p"]) {
    showsAsTyped(shown, value, "a name or its initials");
  }
  const rows = p.byId("combinedAthleteList").children;
  assert.equal(rows.length, 2, "two athletes on the combined plan");
  assert.deepEqual(press(rows[0], "button", calls), [typed("local_id_1")]);
  assert.deepEqual(press(rows[1], "button", calls), [typed("local_id_2")]);
});

// The several-athletes screen at a club where one payment for all is on.
function togetherPage({ answers = [], clubFields = {}, athletes } = {}) {
  const p = openPage({ answers });
  p.app.clubCache.TESTCLB = club({
    name: "Riverside FC", combined_checkout: true, family_cashback: { percent: 1, cap_cents: 1000 }, klarna_max_amount_cents: 200000,
    teams: [team({ name: "U12", dues: 500 })], ...clubFields
  });
  p.app.state.athletes = (athletes || [{ id: "l1", supabaseId: "s1", name: typed("first_child") }, { id: "l2", supabaseId: "s2", name: "Ben" }])
    .map((fields) => ({ clubId: "club_1", teamId: "team_1", paymentStatus: null, history: null, approvalStatus: "approved", familyPaidElsewhereCents: 0, ...fields }));
  return p;
}
const combinedScreenText = (p) => ["combinedIntro", "combinedNotice", "combinedKlarnaNote", "combinedCashbackAmt", "combinedCashbackTerms"].map((id) => p.byId(id).textContent).join(" ");

test("several athletes, one payment: the total, the cash back and the three ways to pay", () => {
  const p = togetherPage();
  const calls = [];
  p.app.payCombinedAthlete = (...args) => calls.push(args);
  p.app.openCombinedPlan();
  showsAsTyped(p.shown(), typed("first_child"), "the athlete's name");
  assert.equal(p.byId("combinedPayWrap").style.display, "");
  assert.equal(p.byId("combinedTotal").textContent, "$1,000");
  assert.equal(p.byId("combinedTotalNote").style.display, "none");
  assert.match(p.byId("combinedIntro").textContent, /^One payment covers every athlete below/);
  assert.equal(p.byId("combinedNotice").style.display, "none");
  // 1% of $1,000 is the family's whole cap.
  assert.equal(p.byId("combinedCashbackAmt").textContent, "Get $10 back with PlayFund Cash.");
  assert.match(p.byId("combinedCashbackTerms").textContent, /up to \$10 per family, however you pay/);
  assert.equal(p.byId("combinedKlarnaSection").style.display, "");
  assert.equal(p.byId("combinedKlarnaNote").style.display, "none");
  // Each athlete can still be paid for alone.
  const rows = p.byId("combinedAthleteList").children;
  assert.equal(rows.length, 2);
  assert.match(rows[0].innerHTML, />Pay alone<\/button>/);
  assert.deepEqual(press(rows[0], "button", calls), ["l1"]);
  assert.deepEqual(press(rows[1], "button", calls), ["l2"]);
  assert.ok(!combinedScreenText(p).includes("—"));
  assert.ok(!/no credit check|guarantee/i.test(combinedScreenText(p)));
});

test("several athletes, one payment: installments are left off above the limit, and the family is told how to use them", () => {
  const p = togetherPage({ clubFields: { klarna_max_amount_cents: 90000 } });
  p.app.openCombinedPlan();
  p.shown();
  assert.equal(p.byId("combinedKlarnaSection").style.display, "none");
  assert.equal(p.byId("combinedKlarnaNote").style.display, "");
  assert.equal(p.byId("combinedKlarnaNote").textContent, "Installments aren't available for a total above $900. To pay in installments, pay for each athlete on their own.");
  // At the limit they are offered.
  const at = togetherPage({ clubFields: { klarna_max_amount_cents: 100000 } });
  at.app.openCombinedPlan();
  assert.equal(at.byId("combinedKlarnaSection").style.display, "");
});

test("several athletes, one payment: an athlete who cannot be part of it is listed, left out of the total, and says why", () => {
  const three = [
    { id: "l1", supabaseId: "s1", name: "Ana" }, { id: "l2", supabaseId: "s2", name: "Ben" },
    { id: "l3", supabaseId: "s3", name: typed("pending_child"), approvalStatus: "pending" }
  ];
  const p = togetherPage({ athletes: three });
  p.app.openCombinedPlan();
  showsAsTyped(p.shown(), typed("pending_child"), "the name of the athlete left out");
  const rows = p.byId("combinedAthleteList").children;
  assert.equal(rows.length, 3);
  assert.equal(p.byId("combinedTotal").textContent, "$1,000");
  assert.match(rows[2].innerHTML, /Waiting on the club to confirm\. Not in this payment\./);
  assert.ok(!/Not in this payment/.test(rows[0].innerHTML));
  assert.deepEqual(plain(p.app.state.combinedPlan.together.map((e) => e.athlete.supabaseId)), ["s1", "s2"]);

  // With only one athlete who qualifies, each is paid for separately, as before.
  const one = togetherPage({ athletes: three.slice(1) });
  one.app.openCombinedPlan();
  one.shown();
  assert.equal(one.byId("combinedPayWrap").style.display, "none");
  assert.equal(one.byId("combinedTotalNote").style.display, "");
  assert.match(one.byId("combinedAthleteList").children[0].innerHTML, />Pay<\/button>/);

  // Where the Worker has it off, the same.
  const off = togetherPage({ clubFields: { combined_checkout: false } });
  off.app.openCombinedPlan();
  off.shown();
  assert.equal(off.byId("combinedPayWrap").style.display, "none");
  assert.match(off.byId("combinedIntro").textContent, /^No cap or minimum on how many athletes you register\. Each athlete has their own payment\./);

  // An athlete added from a link is 'unpaid' until the next refresh.
  const linked = togetherPage({ athletes: [{ id: "l1", supabaseId: "s1", name: "Ana", paymentStatus: "unpaid" }, { id: "l2", supabaseId: "s2", name: "Ben" }] });
  linked.app.openCombinedPlan();
  linked.shown();
  assert.equal(linked.byId("combinedTotal").textContent, "$1,000");
  assert.equal(linked.byId("combinedPayWrap").style.display, "");

  // No more than the Worker takes in one payment.
  const many = togetherPage({ athletes: Array.from({ length: 10 }, (_, k) => ({ id: `l${k}`, supabaseId: `s${k}`, name: `Child ${k}` })) });
  many.app.openCombinedPlan();
  many.shown();
  assert.equal(many.app.state.combinedPlan.together.length, 8);
  assert.equal(many.byId("combinedTotal").textContent, "$4,000");
});

test("several athletes, one payment: a decline is a fork, with each athlete's other options", () => {
  const p = togetherPage();
  const forks = [];
  p.app.showDeclineScreen = () => forks.push(p.app.state.activeAthleteId);
  p.app.openCombinedPlan("declined");
  p.shown();
  assert.equal(p.byId("combinedNotice").style.display, "");
  assert.equal(p.byId("combinedNotice").textContent, "The installment plan couldn't be approved for the combined total. You can pay the total by bank or card, or see the other options for each athlete.");
  const rows = p.byId("combinedAthleteList").children;
  assert.match(rows[1].innerHTML, />Other options<\/button>/);
  rows[1].found("button").listeners.click[0]();
  assert.deepEqual(forks, ["l2"]);
  // Paying the total in full is still on the screen.
  assert.equal(p.byId("combinedPayWrap").style.display, "");
  assert.ok(!/collections|credit report|legal action|no credit check/i.test(p.byId("combinedNotice").textContent));

  const none = togetherPage();
  none.app.openCombinedPlan("unavailable");
  assert.match(none.byId("combinedNotice").textContent, /^Installments aren't available for the combined total\./);
  assert.ok(!/approved/.test(none.byId("combinedNotice").textContent), "no decision is described that was not made");
});

test("several athletes, one payment: one checkout is asked for, with every athlete and the choice", async () => {
  const sent = [];
  const p = togetherPage({ answers: [[/^\/checkout\/combined$/, ({ init }) => { sent.push(JSON.parse(init.body)); return { data: { client_secret: "cs_placeholder", total_cents: 100000 } }; }]] });
  const made = fakeCheckout(p);
  p.app.openCombinedPlan();
  for (const choice of ["bank", "card", "klarna"]) await p.app.openCombinedCheckout(choice);
  p.shown();
  assert.deepEqual(sent, ["bank", "card", "klarna"].map((payment_choice) => ({ athlete_ids: ["s1", "s2"], payment_choice })));
  assert.deepEqual(made, ["cs_placeholder", "cs_placeholder", "cs_placeholder"]);
  assert.equal(p.byId("embeddedCheckoutTitle").textContent, "Set up installments");
  // Kept in this tab for the way back from the installment provider.
  assert.deepEqual(plain(p.app.combinedCheckoutIds("s2")), ["s1", "s2"]);
  assert.equal(p.app.combinedCheckoutIds("s9"), null);
});

test("checkout events carry the checkout's reference, the athlete, and the payment once it is on record", async () => {
  const checkoutEvents = (p) => p.events.filter((e) => /^(payment_method|checkout)_/.test(e.event_name));
  const p = togetherPage({ answers: [
    [/^\/checkout\/combined$/, { data: { client_secret: "cs_placeholder_secret", checkout_session: "cs_placeholder", total_cents: 100000 } }],
    [/^\/athlete\/s[12]$/, { data: { athlete: { payment_status: "paid_full" }, payments: [{ status: "succeeded", stripe_payment_intent: "pi_placeholder", amount: 500, created_at: "2026-01-01T00:00:00Z" }] } }]
  ] });
  fakeCheckout(p);
  p.app.openCombinedPlan();
  await p.app.openCombinedCheckout("card");
  p.app.saveAthletes(p.app.state.athletes);
  p.app.showCombinedConfirmation = () => {};
  await p.app.resolveCombinedAfterCheckout(["s1", "s2"], {});
  const [chosen, mounted, confirmed] = checkoutEvents(p);
  assert.equal(chosen.event_name, "payment_method_selected");
  assert.equal(mounted.event_name, "checkout_mounted");
  assert.equal(mounted.properties.checkout_session, "cs_placeholder");
  assert.equal(confirmed.event_name, "checkout_confirmed");
  assert.equal(confirmed.properties.checkout_session, "cs_placeholder");
  assert.equal(confirmed.properties.payment_intent, "pi_placeholder");
  for (const e of [chosen, mounted, confirmed]) assert.equal(e.athlete_id, "s1");

  // A choice made after that starts again, with no reference until there is one.
  const off = togetherPage({ answers: [[/^\/checkout\/combined$/, { status: 409, data: { error: "words", reason: "bnpl_unavailable" } }]] });
  fakeCheckout(off);
  off.app.state.checkoutRef = "cs_earlier";
  off.app.openCombinedPlan();
  await off.app.openCombinedCheckout("klarna");
  const refusal = checkoutEvents(off).find((e) => e.event_name === "checkout_error");
  assert.equal(refusal.properties.reason, "bnpl_unavailable");
  assert.ok(!("checkout_session" in refusal.properties));
});

test("several athletes, one payment: when the Worker turns the checkout away the family is shown what they can still do", async () => {
  const turnedAway = async (reply, more = []) => {
    const p = togetherPage({ answers: [[/^\/checkout\/combined$/, { status: 409, data: reply }], ...more] });
    const made = fakeCheckout(p);
    p.app.openCombinedPlan();
    await p.app.openCombinedCheckout("klarna");
    await p.settle();
    p.shown();
    assert.deepEqual(made, [], "no checkout was opened");
    return p;
  };
  const limit = await turnedAway({ error: typed("words"), reason: "bnpl_unavailable" });
  assert.match(limit.byId("combinedNotice").textContent, /^Installments aren't available for the combined total\./);
  assert.equal(limit.byId("combinedPayWrap").style.display, "");

  const off = await turnedAway({ error: typed("words"), reason: "combined_unavailable" });
  assert.equal(off.byId("combinedPayWrap").style.display, "none");
  assert.match(off.byId("combinedIntro").textContent, /^No cap or minimum on how many athletes you register\. Each athlete has their own payment\./);

  // One athlete turned out to be paid already: they are left out from then on.
  const paid = await turnedAway(
    { error: "Ben is already paid or being paid. You can pay for the other athletes now.", reason: "not_unpaid", athlete_ids: ["s2"] },
    [[/^\/athletes\/status/, { data: { statuses: [{ id: "s2", payment_status: "paid_full", approval_status: "approved" }] } }]]
  );
  assert.equal(paid.app.state.combinedSkip.s2, true);
  assert.equal(paid.app.state.athletes[1].paymentStatus, "full");
  assert.equal(paid.app.combinedGroup(), null);

  const other = await turnedAway({ error: "We couldn't start checkout just now. Nothing has been charged. Please try again in a moment." });
  assert.equal(other.byId("embeddedCheckoutError").textContent, "We couldn't start checkout just now. Nothing has been charged. Please try again in a moment.");
});

test("several athletes, one payment: the confirmation names every athlete and lists each payment", async () => {
  for (const [status, title, sub] of [
    ["paid_full", "confirmNowTitle", "confirmNowSub"],
    ["bnpl_complete", "confirmTermsTitle", "confirmTermsSub"]
  ]) {
    const full = status === "paid_full";
    const p = togetherPage({ answers: [[/^\/athlete\/s[12]$/, { data: { athlete: { payment_status: status }, payments: [row({ status: "succeeded", created_at: "2026-01-02T00:00:00Z" })] } }]] });
    p.app.saveAthletes(p.app.state.athletes);
    await p.app.resolveCombinedAfterCheckout(["s1", "s2"], {});
    await p.settle();
    const shown = p.shown();
    assert.equal(p.byId(title).textContent, `${typed("first_child")} and Ben are registered`);
    assert.match(p.byId(sub).textContent, full ? /^Registration with Riverside FC is paid in full for the season\. Nothing else is due\.$/ : /^Registration with Riverside FC is paid in full\. Klarna is handling your installment plan directly\.$/);
    showsAsTyped(shown, typed("amount"), "the amount the Worker sent back");
    showsAsTyped(shown, typed("first_child"), "the first athlete's name beside their payment");
    assert.deepEqual(plain(p.app.state.athletes.map((a) => a.paymentStatus)), full ? ["full", "full"] : ["bnpl", "bnpl"]);
    const cash = p.byId(full ? "confirmNowCashback" : "confirmTermsCashback");
    // The stand-in keeps what was appended earlier. The page's last two are the line as it stands.
    assert.equal(cash.children[cash.children.length - 2].textContent, "PlayFund Cash: $10 back on these registrations.");
    assert.match(cash.children[cash.children.length - 1].textContent, /Up to \$10 per family\.$/);
    assert.equal(p.app.combinedCheckoutIds("s1"), null, "the kept list is cleared once the payment shows");
  }
});

test("several athletes, one payment: a bank payment lands on the submitted screen, naming every athlete, and neither is offered again", async () => {
  // Back from the bank's page by a redirect: only the checkout session says it was a bank payment.
  const p = togetherPage({ answers: [
    [/^\/athlete\/s[12]$/, { data: { athlete: { payment_status: "unpaid" }, payments: [] } }],
    [/^\/checkout\/session-status/, { data: { status: "complete", payment_status: "unpaid" } }]
  ] });
  p.app.saveAthletes(p.app.state.athletes);
  p.app.state.checkoutSessionId = "cs_placeholder";
  // The page waits between looks at the Worker. Here it has looked, and the money has not arrived.
  p.app.pollAthleteFunded = async () => null;
  assert.equal(p.app.combinedGroup().together.length, 2, "both can be paid for together beforehand");
  await p.app.resolveCombinedAfterCheckout(["s1", "s2"], { returned: true });
  await p.settle();
  assert.equal(p.byId("confirmBankSub").textContent, `Your payment for ${typed("first_child")} and Ben is on its way from your bank account.`);
  assert.equal(p.app.state.athletes.every((a) => !!a.bankSubmittedAt), true, "each athlete carries the note");
  assert.equal(p.app.combinedGroup().together.length, 0, "a second combined payment is not offered while it clears");
  assert.equal(p.app.combinedCheckoutIds("s1"), null, "the kept list is cleared");
});

test("athlete detail: the club's fee list, itemised or not", () => {
  const itemised = parentPage([{ id: "a1" }], { fees: [row({ label: typed("fee_label"), amount: 250 })] });
  itemised.app.openAthleteDetail("a1");
  showsAsTyped(itemised.shown(), typed("fee_label"), "the fee name");

  const bare = parentPage([{ id: "a1" }], { fees: [] });
  bare.app.openAthleteDetail("a1");
  bare.shown();
});

test("payment confirmation, schedule and history", () => {
  const payment = row({ created_at: "2026-01-02T00:00:00Z" });
  for (const method of ["full", "bnpl"]) {
    const p = parentPage([{ id: "a1" }]);
    p.app.state.activeAthleteId = "a1";
    p.app.recordAthletePayment(method, null, payment);
    p.app.openPaymentMgmt();
    p.app.openPaymentHistory();
    const shown = p.shown();
    // The reference shown is the last eight characters of the id, in capitals.
    showsAsTyped(shown, typed("stripe_payment_intent").slice(-8).toUpperCase(), "the payment reference");
    showsAsTyped(shown, typed("amount"), "the amount the Worker sent back");
  }

  // History kept on the device from an earlier visit.
  const saved = parentPage([{ id: "a1", paymentStatus: "full", history: [
    row({ status: "paid", label: typed("paid_label"), date: typedDate("paid_date"), amount: typed("paid_amount"), txnId: typed("ref") }),
    row({ status: "upcoming", label: typed("upcoming_label"), date: typedDate("upcoming_date"), amount: typed("upcoming_amount") })
  ] }]);
  saved.app.state.activeAthleteId = "a1";
  saved.app.recordAthletePayment("full", null);
  saved.app.recordAthletePayment("bnpl", null);
  saved.app.openPaymentMgmt();
  saved.app.openPaymentHistory();
  const shown = saved.shown();
  for (const field of ["paid_label", "paid_amount", "ref", "upcoming_label", "upcoming_amount"]) showsAsTyped(shown, typed(field), field);
  for (const field of ["paid_date", "upcoming_date"]) showsAsTyped(shown, typedDate(field), field);

  const none = parentPage([{ id: "a1" }]);
  none.app.state.activeAthleteId = "a1";
  none.app.openPaymentHistory();
  none.shown();
});

test("saving a parent account: the address in the confirmation line", async () => {
  const p = openPage({ answers: [[/^\/auth\/signup$/, { data: {} }]] });
  const email = `${typed("email")}@family.invalid`;
  p.byId("parentSaveName").value = "Pat Parent";
  p.byId("parentSaveEmail").value = email;
  p.byId("parentSavePassword").value = "placeholder-password";
  await p.app.submitParentSaveAccount();
  showsAsTyped(p.shown(), email, "the address just typed");
});

// ---------------------------------------------------------------------------
// Staff screens
// ---------------------------------------------------------------------------

const staffClub = (fields = {}) => club({
  name: typed("club_name"), city: typed("city"), code: typed("code"), team_count: typed("team_count"),
  athlete_count: 12, fronted_cents: 100000, collected_cents: 50000,
  needs_action: true, needs_fee: true, needs_stripe: true, pending_approvals: 2,
  teams: [team({ name: typed("team_name") })], ...fields
});

test("staff: the club list, the work queue and the filter", async () => {
  const p = openPage({ answers: [[/^\/admin\/clubs$/, { data: { clubs: [staffClub(), staffClub({ needs_action: false, fronted_cents: 0 })], totals: row({}) } }]] });
  p.app.adminSession = "placeholder-session";
  await p.app.loadAdminClubs();
  const shown = p.shown();
  for (const field of ["club_name", "city", "code", "team_count"]) showsAsTyped(shown, typed(field), field);

  p.byId("adminClubFilter").value = typed("filter");
  p.app.renderAdminClubList();
  showsAsTyped(p.shown(), typed("filter").toLowerCase(), "the filter text");

  const failed = openPage({ answers: [[/^\/admin\/clubs$/, { status: 500, data: { error: typed("error") } }]] });
  failed.app.adminSession = "placeholder-session";
  await failed.app.loadAdminClubs();
  showsAsTyped(failed.shown(), typed("error"), "the Worker's error text");

  const none = openPage({ answers: [[/^\/admin\/clubs$/, { data: { clubs: [], totals: {} } }]] });
  none.app.adminSession = "placeholder-session";
  await none.app.loadAdminClubs();
  none.shown();
});

test("club dashboard: the Founding Club Bonus note, with and without a projection", () => {
  const p = openPage();
  const note = p.byId("overviewCashbackNote");
  const offer = { percent: 1, installment_share_percent: 20, cap_cents: 75000, projected_dues_cents: 13000000, projected_installment_cents: 2600000, bonus_cents: 26000 };
  p.app.setClubCashbackNote("overviewCashbackNote", { founding_bonus: offer });
  assert.equal(note.textContent, "Founding Club Bonus: $260. It is 1% of the installment dues we project for your first season, up to $750. We send it once, at the start, after your payouts are connected and your first family payment has succeeded.");
  p.app.setClubCashbackNote("overviewCashbackNote", { founding_bonus: { ...offer, projected_dues_cents: null, projected_installment_cents: 0, bonus_cents: 0 } });
  assert.equal(note.textContent, "Founding Club Bonus: a bonus for your club at the start, sized to your season. It is 1% of the installment dues we project for your first season, up to $750. We send it once, at the start, after your payouts are connected and your first family payment has succeeded.");
  assert.equal(note.style.display, "");
  // With no offer the note is hidden and empty.
  p.app.setClubCashbackNote("overviewCashbackNote", { founding_bonus: null });
  assert.equal(note.textContent, "");
  assert.equal(note.style.display, "none");
  // Written with textContent, never as markup.
  assert.equal(p.writes.length, 0);
});

test("staff: one club, its teams, its payments and its cash back", async () => {
  const payments = [
    row({ created_at: "2026-01-02T00:00:00Z", status: "succeeded" }),
    row({ created_at: typedDate("created_at") })
  ];
  const cashback = {
    processor_read: true,
    club: {
      percent: typed("bonus_percent"), installment_share_percent: typed("bonus_share"), cap_cents: 75000,
      projected_dues_cents: 13000000, projected_installment_cents: 2600000, bonus_cents: 26000,
      payouts_connected: true, first_payment: true, ready: true, sent_cents: 6000, left_cents: 20000,
      signup_estimate_cents: 12000000
    },
    family_total_cents: 1650,
    family_left_cents: 1150,
    families: [
      {
        parent_email: typed("cashback_email"), athlete_names: [typed("cashback_athlete")],
        paid_cents: 120000, cashback_cents: 1000, sent_cents: 500, left_cents: 500, refunded_cents: 2500, disputed: true, ready: true,
        send_by: typedDate("cashback_send_by"), send_by_passed: true, season_after_send_by: false,
        send_against: { payment_id: "payment_1", processor_payment: typed("cashback_reference"), payment_method: typed("cashback_method"), amount_cents: 120000 }
      },
      {
        parent_email: null, athlete_names: [], paid_cents: 65000, cashback_cents: 650, sent_cents: 0, left_cents: 650, ready: false,
        send_by: typedDate("cashback_send_by_2"), send_by_passed: false, season_after_send_by: true,
        send_against: { payment_id: typed("cashback_payment_id"), processor_payment: null, payment_method: "klarna", amount_cents: 65000 }
      }
    ]
  };
  const p = openPage({ answers: [
    [/^\/admin\/clubs\/club_1\/payments$/, { data: { payments } }],
    [/^\/admin\/clubs\/club_1\/cashback$/, { data: cashback }]
  ] });
  p.app.adminSession = "placeholder-session";
  p.app.openAdminClubDetail(staffClub());
  await p.settle();
  const shown = p.shown();
  for (const field of ["team_name", "athlete_name", "amount", "payment_method", "status"]) showsAsTyped(shown, typed(field), field);
  showsAsTyped(shown, typedDate("created_at"), "a date the page could not read");
  for (const field of ["cashback_email", "cashback_athlete", "cashback_reference", "cashback_method", "cashback_payment_id", "bonus_percent", "bonus_share"]) showsAsTyped(shown, typed(field), field);
  // The club's bonus: how it was worked out, what was sent, what is left.
  assert.ok(shown.some((t) => t.includes("$26,000 projected installment dues") && t.includes("$130,000 projected dues") && t.includes("up to $750")), "the bonus arithmetic is shown");
  assert.ok(shown.some((t) => t.includes("Bonus $260") && t.includes("sent $60")), "what was sent of the bonus is shown");
  assert.equal(p.byId("adminDetailProjectedInput").value, 130000, "the projection box shows what is on record, in dollars");

  // Each state of the bonus row, and what the projection line says.
  for (const [fields, pill, message] of [
    [{ ready: false, payouts_connected: false, sent_cents: 0, left_cents: 26000 }, "Not ready", /sized to this/],
    [{ ready: true, sent_cents: 0, left_cents: 26000 }, "Ready", /sized to this/],
    [{ sent_cents: 26000, left_cents: 0 }, "Sent", /sized to this/],
    [{ projected_dues_cents: null, projected_installment_cents: 0, bonus_cents: 0, ready: false, sent_cents: 0, left_cents: 0 }, "No projection", /club estimated \$120,000 when it signed up/],
    [{ projected_dues_cents: null, projected_installment_cents: 0, bonus_cents: 0, ready: false, sent_cents: 0, left_cents: 0, signup_estimate_cents: null }, "No projection", /Ask the club/]
  ]) {
    const s = openPage({ answers: [
      [/payments$/, { data: { payments: [] } }],
      [/cashback$/, { data: { ...cashback, club: { ...cashback.club, ...fields } } }]
    ] });
    s.app.adminSession = "placeholder-session";
    s.app.openAdminClubDetail(staffClub());
    await s.settle();
    s.shown();
    const listHtml = s.byId("adminClubCashbackList").innerHTML;
    assert.ok(listHtml.split('<div class="roster-row">')[1].includes(`>${pill}</div>`), `the bonus row says ${pill}`);
    assert.match(s.byId("adminDetailProjectedMsg").textContent, message);
    assert.equal(listHtml.split('<div class="roster-row">')[1].includes("markCashbackSent"), fields.left_cents > 0, "a bonus can be marked sent only while some is left");
  }

  // Saving the projection: dollars typed, cents sent, and the Worker's
  // refusal shown as text.
  for (const [typedDollars, sent, answer] of [
    ["130000", 13000000, { data: { success: true } }],
    ["", null, { data: { success: true } }],
    ["1800.50", 180050, { status: 400, data: { error: typed("projection_error") } }]
  ]) {
    const bodies = [];
    const s = openPage({ answers: [
      [/payments$/, { data: { payments: [] } }],
      [/cashback$/, { data: cashback }],
      [/^\/admin\/clubs\/club_1$/, ({ init }) => { bodies.push([init.method, JSON.parse(init.body)]); return answer; }]
    ] });
    s.app.adminSession = "placeholder-session";
    s.app.openAdminClubDetail(staffClub());
    await s.settle();
    s.byId("adminDetailProjectedInput").value = typedDollars;
    await s.app.saveClubProjectedDues();
    await s.settle();
    s.shown();
    assert.deepEqual(bodies, [["PATCH", { projected_dues_cents: sent }]]);
    // Written with textContent, so it can only ever be text.
    if (answer.status) assert.equal(s.byId("adminDetailProjectedMsg").textContent, typed("projection_error"));
  }
  for (const bad of ["0", "-5", "abc", "10000000.01"]) {
    const s = openPage({ answers: [
      [/payments$/, { data: { payments: [] } }],
      [/cashback$/, { data: cashback }]
    ] });
    s.app.adminSession = "placeholder-session";
    s.app.openAdminClubDetail(staffClub());
    await s.settle();
    s.byId("adminDetailProjectedInput").value = bad;
    await s.app.saveClubProjectedDues();
    s.shown();
    assert.match(s.byId("adminDetailProjectedMsg").textContent, /between \$1 and \$10,000,000/, `${bad} is not sent to the Worker`);
  }

  // Marking one sent: the Worker's refusal and its warning are shown as text.
  for (const answer of [
    { status: 400, data: { error: typed("mark_error") } },
    { data: { marked: true, warning: typed("mark_warning") } }
  ]) {
    const m = openPage({ answers: [
      [/payments$/, { data: { payments: [] } }],
      [/cashback$/, { data: cashback }],
      [/cashback\/sent$/, answer]
    ] });
    m.app.adminSession = "placeholder-session";
    m.app.openAdminClubDetail(staffClub());
    await m.settle();
    // The row's own box and message line, as the button finds them.
    const input = { value: typed("mark_reference") };
    const message = { textContent: "", style: {} };
    const button = {
      disabled: false,
      getAttribute: (name) => (name === "data-kind" ? "family" : "payment_1"),
      closest: () => ({ querySelector: (selector) => (selector === ".cashback-ref" ? input : message) })
    };
    await m.app.markCashbackSent(button);
    await m.settle();
    m.shown();
    // Written with textContent, so it can only ever be text.
    assert.ok(message.textContent.includes(typed(answer.data.error ? "mark_error" : "mark_warning")), "what the Worker said about marking is shown");
    assert.equal(button.disabled, false);
  }

  // The processor could not be read: amounts are shown, with no way to mark.
  const unread = openPage({ answers: [
    [/payments$/, { data: { payments: [] } }],
    [/cashback$/, { data: { ...cashback, processor_read: false } }]
  ] });
  unread.app.adminSession = "placeholder-session";
  unread.app.openAdminClubDetail(staffClub());
  await unread.settle();
  unread.shown();
  assert.ok(!unread.byId("adminClubCashbackList").innerHTML.includes("markCashbackSent"), "nothing can be marked sent from amounts that were not checked");

  const failed = openPage({ answers: [
    [/payments$/, { status: 500, data: { error: typed("error") } }],
    [/cashback$/, { status: 500, data: { error: typed("cashback_error") } }]
  ] });
  failed.app.adminSession = "placeholder-session";
  failed.app.openAdminClubDetail(staffClub());
  await failed.settle();
  const failedShown = failed.shown();
  showsAsTyped(failedShown, typed("error"), "the Worker's error text");
  showsAsTyped(failedShown, typed("cashback_error"), "the Worker's cash back error text");

  const none = openPage({ answers: [
    [/payments$/, { data: { payments: [] } }],
    [/cashback$/, { data: { club: null, families: [], family_total_cents: 0 } }]
  ] });
  none.app.adminSession = "placeholder-session";
  none.app.openAdminClubDetail(staffClub());
  await none.settle();
  none.shown();
});

test("staff roster: every row, and the buttons hand over the stored id and name", async () => {
  const live = staffClub({ code: "TESTCLB", teams: [team()] });
  const p = openPage({ answers: [[/^\/club\/TESTCLB$/, { data: { club: live, stats: { collected_cents: 25000 } } }]] });
  const calls = [];
  p.app.approveAthleteAdmin = (...args) => calls.push(["approve", ...args]);
  p.app.deleteAthleteAdmin = (...args) => calls.push(["remove", ...args]);
  p.app.adminSession = "placeholder-session";
  await p.app.openAdminTeamRoster(live, live.teams[0]);
  const shown = p.shown();
  for (const field of ["pending_name", "pending_email", "unpaid_name", "unpaid_email", "paid_name", "paid_email"]) showsAsTyped(shown, typed(field), field);

  const rows = p.byId("adminRosterList").children.filter((c) => c.innerHTML);
  assert.equal(rows.length, 3, "three roster rows");
  const pending = rows.find((r) => r.innerHTML.includes("roster-action-btn approve"));
  assert.deepEqual(press(pending, ".roster-action-btn.approve", calls), ["approve", typed("pending_id")]);
  assert.deepEqual(press(pending, ".roster-action-btn.danger", calls), ["remove", typed("pending_id"), typed("pending_name")]);

  const empty = openPage({ answers: [[/^\/club\/TESTCLB$/, { data: { club: staffClub({ code: "TESTCLB", teams: [team({ athletes: [] })] }) } }]] });
  empty.app.adminSession = "placeholder-session";
  await empty.app.openAdminTeamRoster(live, live.teams[0]);
  empty.shown();
});

// The address on the set-password screen comes from the link, and is text.
// As a field, a password manager filled it with its own saved address, and
// the sign-in that follows used that one.
test("set password: the sign-in that follows uses the address from the link, whatever a password manager typed", async () => {
  const source = readFileSync(new URL("../public/app/index.html", import.meta.url), "utf8");
  assert.match(source, /<div id="setPasswordEmail"/, "the address is shown as text");
  assert.ok(!/<input[^>]*id="setPasswordEmail"/.test(source), "and is not a field a password manager can fill");

  const sent = [];
  const p = openPage({ answers: [
    [/^\/auth\/v1\/user$/, ({ init }) => { sent.push(["set", init.headers.Authorization, JSON.parse(init.body)]); return { data: {} }; }],
    [/^\/auth\/login$/, ({ init }) => { sent.push(["login", JSON.parse(init.body)]); return { data: { access_token: "placeholder-session", user: { role: "club_admin" } } }; }]
  ] });
  p.app.state.authToken = "placeholder-link-token";
  p.app.state.authEmail = "treasurer+second@club.invalid";
  // What a password manager does to the screen: it writes its own address.
  p.byId("setPasswordEmail").value = "treasurer@club.invalid";
  p.byId("newPasswordInput").value = "placeholder-pass";
  p.byId("confirmPasswordInput").value = "placeholder-pass";
  await p.app.submitSetPassword();
  await p.settle();
  p.shown();
  assert.deepEqual(sent, [
    ["set", "Bearer placeholder-link-token", { password: "placeholder-pass" }],
    ["login", { email: "treasurer+second@club.invalid", password: "placeholder-pass" }]
  ]);
  assert.equal(p.byId("clubEmailInput").value, "treasurer+second@club.invalid", "the club sign-in screen is filled with the same address");
});

test("a toast shows its message as text", () => {
  const p = openPage();
  p.app.toast(typed("message"), "bad");
  p.shown();
  const toastElement = p.byId("toastStack").children[0];
  assert.equal(toastElement.found(".toast-text").textContent, typed("message"));
});

// ---------------------------------------------------------------------------
// The club's share
// ---------------------------------------------------------------------------
test("the club's share follows how the family paid, and matches the Worker's fees", () => {
  const p = openPage();
  const share = (cents, method, club) => p.app.clubShareCents(cents, method, club);
  for (const cents of [5000, 9000, 50000, 65000, 100000, 200000]) {
    assert.equal(share(cents, "card"), cents - applicationFeeCents(cents, "card"), `card, ${cents}`);
    assert.equal(share(cents, "us_bank_account"), cents - applicationFeeCents(cents, "bank"), `bank, ${cents}`);
    assert.equal(
      share(cents, "klarna", { fee_bps: 800 }),
      cents - applicationFeeCents(cents, "klarna", { klarnaPercent: 0.08 }),
      `installments, ${cents}`
    );
  }
  // A club with no rate on record gets the standard rate, the Worker's default.
  assert.equal(share(50000, "klarna", {}), 45000);
  // $500 by card is $480.20 to the club, not the installment share.
  assert.equal(share(50000, "card", { fee_bps: 1000 }), 48020);
  assert.equal(share(50000, "us_bank_account", { fee_bps: 1000 }), 49100);
});

// ---------------------------------------------------------------------------
// The 4-payment plan
// ---------------------------------------------------------------------------

const PLAN_OFFER = { enabled: true, max_amount_cents: PLAN_MAX_AMOUNT_CENTS, payments: PLAN_PAYMENTS, spacing_days: PLAN_SPACING_DAYS, terms_version: PLAN_TERMS_VERSION };
// Noon in New York on 1 March 2026.
const PLAN_DAY = new Date("2026-03-01T17:00:00Z");
const plain = (value) => JSON.parse(JSON.stringify(value));

// A parent's page with one athlete at a club, with or without the plan.
function planPage({ offer = PLAN_OFFER, dues = 650, athlete: athleteFields = {}, answers = [] } = {}) {
  const p = openPage({ answers: [...answers, [/^\/athlete\/ath_1$/, { data: { athlete: {} } }]] });
  const fields = { name: "Riverside FC", teams: [team({ name: "U12", dues })] };
  if (offer) fields.playfund_plan = offer;
  p.app.clubCache.TESTCLB = club(fields);
  p.app.state.athletes = [row({ id: "a1", supabaseId: "ath_1", name: "Sam", clubId: "club_1", teamId: "team_1", paymentStatus: null, history: null, plan: null, planState: null, planPaidCents: 0, ...athleteFields })];
  p.app.state.activeAthleteId = "a1";
  p.app.planNow = () => PLAN_DAY;
  p.byId("declinePlanOption").style.display = "none";
  return p;
}
const installments = (statuses, amount = 16250) => statuses.map((status, k) => ({
  number: k + 1, amount_cents: amount, due_date: `2026-0${3 + Math.floor((1 + k * 14) / 31)}-${String(((1 + k * 14 - 1) % 31) + 1).padStart(2, "0")}`, status
}));
const fakeCheckout = (p) => {
  const made = [];
  p.app.getStripeClient = async () => ({
    initEmbeddedCheckout: async (opts) => { made.push(opts.clientSecret); return { mount() {}, destroy() {} }; }
  });
  return made;
};

test("the plan's schedule on the page is the Worker's own", () => {
  const p = openPage();
  for (const cents of [200, 201, 203, 25000, 65000, 65001, 99999, 123457, PLAN_MAX_AMOUNT_CENTS]) {
    for (const start of ["2026-01-01", "2026-02-20", "2026-12-25", "2028-02-16"]) {
      assert.deepEqual(
        plain(p.app.planScheduleFor(cents, start, PLAN_PAYMENTS, PLAN_SPACING_DAYS)).map((i) => [i.number, i.amount_cents, i.due_date]),
        planSchedule(cents, start).map((i) => [i.number, i.amount_cents, i.due_date]),
        `${cents} from ${start}`
      );
    }
  }
  // The day a plan starts is today in US Eastern time, either side of midnight.
  for (const at of ["2026-03-01T04:59:00Z", "2026-03-01T05:01:00Z", "2026-07-04T03:59:00Z", "2026-07-04T04:01:00Z", "2026-12-31T23:30:00Z"]) {
    assert.equal(p.app.planTodayInUS(new Date(at)), todayInUS(new Date(at)), at);
  }
  // Offered for exactly the amounts the Worker will take.
  assert.equal(p.app.PLAN_MIN_PAYMENT_CENTS, PLAN_MIN_PAYMENT_CENTS);
  assert.equal(p.app.PLAN_PAYMENTS, PLAN_PAYMENTS);
  for (const cents of [1, 199, 200, 201, 65000, PLAN_MAX_AMOUNT_CENTS, PLAN_MAX_AMOUNT_CENTS + 1]) {
    assert.equal(!!p.app.planOfferFor({ playfund_plan: PLAN_OFFER }, cents / 100), planAmountAllowed(cents), `${cents} cents`);
  }
  assert.equal(p.app.planOfferFor({}, 650), null, "no plan at a club that does not have it");
  assert.equal(p.app.planOfferFor({ playfund_plan: { ...PLAN_OFFER, enabled: false } }, 650), null);
  assert.equal(p.app.planOfferFor({ playfund_plan: { ...PLAN_OFFER, payments: 3 } }, 650), null, "the page only describes four payments");
});

test("decline screen: the plan is first when the club has it on, and absent when it does not", () => {
  const on = planPage();
  on.app.showDeclineScreen();
  assert.equal(on.byId("declinePlanOption").style.display, "", "the plan is offered");
  assert.equal(on.byId("declinePlanToday").textContent, "$162.50 today");
  assert.equal(on.byId("declinePlanLater").textContent, "Then $162.50 on Mar 15, Mar 29 and Apr 12, charged automatically to your card.");
  on.shown();

  // Dues that do not split evenly: the extra cents are on the first payment.
  const odd = planPage({ dues: 650.03 });
  odd.app.showDeclineScreen();
  assert.equal(odd.byId("declinePlanToday").textContent, "$162.53 today");
  assert.equal(odd.byId("declinePlanLater").textContent, "Then $162.50 on Mar 15, Mar 29 and Apr 12, charged automatically to your card.");

  for (const [what, options] of [
    ["the club has the plan off", { offer: null }],
    ["the dues are over the plan's limit", { dues: PLAN_MAX_AMOUNT_CENTS / 100 + 1 }]
  ]) {
    const off = planPage(options);
    off.app.showDeclineScreen();
    assert.equal(off.byId("declinePlanOption").style.display, "none", `no plan when ${what}`);
    assert.equal(off.byId("declinePlanToday").textContent, "", `nothing about the plan when ${what}`);
    off.app.openPlanTerms();
    assert.equal(off.byId("planTermsSchedule").innerHTML, "", `no terms screen when ${what}`);
    off.shown();
  }
});

test("plan terms: where the club is paid at the start, the parent is told the later payments are owed to PlayFund", async () => {
  const p = planPage({ offer: { ...PLAN_OFFER, club_paid_upfront: true }, answers: [[/^\/athlete\/ath_1$/, { data: { athlete: { has_parent_email: true } } }]] });
  p.app.clubCache.TESTCLB.name = typed("club_name");
  p.app.openPlanTerms();
  await p.settle();
  assert.equal(p.byId("planTermsOwed").textContent, `${typed("club_name")} provides the registration and the season. PlayFund pays ${typed("club_name")} for all four payments when you make the first. The three payments after today are owed to PlayFund, not to the club. Each one appears on your card statement as PlayFund.`);
  p.shown();
});

test("plan terms: the schedule, and the button waits for the box and an email", async () => {
  const p = planPage({ answers: [[/^\/athlete\/ath_1$/, { data: { athlete: { has_parent_email: true } } }]] });
  p.app.clubCache.TESTCLB.name = typed("club_name");
  p.app.state.athletes[0].name = typed("athlete_name");
  p.app.openPlanTerms();
  await p.settle();
  const shown = p.shown();
  for (const text of ["Payment 1 of 4", "Payment 4 of 4", "$162.50", "Today", "Upcoming", "March 15, 2026", "April 12, 2026"]) {
    assert.ok(shown.some((s) => s.includes(text)), `the schedule shows ${text}`);
  }
  assert.ok(!shown.some((s) => /klarna/i.test(s)), "the plan's schedule does not name the installment provider");
  assert.equal(p.byId("planTermsOwed").textContent, `${typed("club_name")} provides the registration and the season. These payments are owed to ${typed("club_name")}. PlayFund collects them for the club, and each one appears on your card statement as PlayFund.`);
  assert.ok(p.byId("planTermsSub").textContent.includes(typed("athlete_name")));
  assert.ok(p.byId("planTermsSub").textContent.endsWith(": $650.00 in total, in four payments."), "the total price is shown");
  assert.equal(p.byId("planEmailWrap").style.display, "none", "no email is asked for when one is on record");

  const button = p.byId("planStartBtn");
  const box = p.byId("planAgreeBox");
  assert.equal(box.checked, false, "the box starts unticked");
  assert.equal(button.disabled, true, "the button waits for the box");
  box.checked = true; p.app.updatePlanAgree();
  assert.equal(button.disabled, false);
  box.checked = false; p.app.updatePlanAgree();
  assert.equal(button.disabled, true);

  // Pressing without the box sends nothing.
  await p.app.submitPlanTerms();
  assert.equal(p.byId("planTermsError").textContent, "Please tick the box to agree to the plan before you pay.");
  p.shown();

  // No parent email on record: an address is needed too.
  const e = planPage({ answers: [[/^\/athlete\/ath_1$/, { data: { athlete: { has_parent_email: false } } }]] });
  e.app.openPlanTerms();
  await e.settle();
  assert.equal(e.byId("planEmailWrap").style.display, "", "the email field is shown");
  e.byId("planAgreeBox").checked = true; e.app.updatePlanAgree();
  assert.equal(e.byId("planStartBtn").disabled, true, "the box alone is not enough");
  for (const bad of ["", "pat", "pat@", "pat@home", "<pat@home.invalid>", "pat @home.invalid"]) {
    e.byId("planEmailInput").value = bad; e.app.updatePlanAgree();
    assert.equal(e.byId("planStartBtn").disabled, true, `"${bad}" is not an address`);
  }
  e.byId("planEmailInput").value = " pat@home.invalid "; e.app.updatePlanAgree();
  assert.equal(e.byId("planStartBtn").disabled, false);
  e.shown();
});

test("plan terms: agreeing starts the plan and opens checkout for the first payment", async () => {
  const sent = [];
  const p = planPage({ answers: [
    [/^\/athlete\/ath_1$/, { data: { athlete: { has_parent_email: false } } }],
    [/^\/athlete\/ath_1\/plan$/, ({ init }) => { sent.push([init.method, JSON.parse(init.body)]); return { data: { client_secret: "cs_placeholder", plan: {} } }; }]
  ] });
  const made = fakeCheckout(p);
  p.app.openPlanTerms();
  await p.settle();
  p.byId("planAgreeBox").checked = true;
  p.byId("planEmailInput").value = "pat@home.invalid";
  await p.app.submitPlanTerms();
  assert.deepEqual(sent, [["POST", { agree: true, terms_version: PLAN_TERMS_VERSION, parent_email: "pat@home.invalid" }]]);
  assert.deepEqual(made, ["cs_placeholder"], "checkout is mounted with the Worker's secret");
  assert.equal(p.byId("embeddedCheckoutTitle").textContent, "Pay first payment");
  p.shown();

  // With an email on record, none is sent.
  sent.length = 0;
  const q = planPage({ answers: [
    [/^\/athlete\/ath_1$/, { data: { athlete: { has_parent_email: true } } }],
    [/^\/athlete\/ath_1\/plan$/, ({ init }) => { sent.push(JSON.parse(init.body)); return { data: { client_secret: "cs_placeholder" } }; }]
  ] });
  fakeCheckout(q);
  q.app.openPlanTerms();
  await q.settle();
  q.byId("planAgreeBox").checked = true;
  await q.app.submitPlanTerms();
  assert.deepEqual(sent, [{ agree: true, terms_version: PLAN_TERMS_VERSION }]);
  q.shown();
});

test("plan terms: every refusal is a kind sentence with a way forward, and two of them say no more than that", async () => {
  const refuse = async (reason, status = 409) => {
    const p = planPage({ answers: [
      [/^\/athlete\/ath_1$/, { data: { athlete: { has_parent_email: true } } }],
      [/^\/athlete\/ath_1\/plan$/, { status, data: { error: typed("worker_error"), reason } }]
    ] });
    const made = fakeCheckout(p);
    p.app.openPlanTerms();
    await p.settle();
    p.byId("planAgreeBox").checked = true;
    await p.app.submitPlanTerms();
    p.shown();
    assert.deepEqual(made, [], `${reason}: no checkout is opened`);
    const text = p.byId("planTermsError").textContent;
    assert.ok(!text.includes("ZQX"), `${reason}: the Worker's own words are not shown`);
    assert.ok(!text.includes("—"), `${reason}: no dash`);
    assert.equal(p.byId("planStartBtn").textContent, "Pay first payment");
    return { p, text, ways: p.byId("planTermsWays").style.display === "" };
  };
  const expected = {
    consent_required: [/tick the box/, false],
    terms_changed: [/reload the page/, false],
    athlete_pending: [/club still needs to confirm/, false],
    plan_unavailable: [/isn't available right now\. You can still pay in full, or ask your club/, true],
    plan_capacity: [/isn't available right now\. You can still pay in full, or ask your club/, true],
    club_not_ready: [/isn't ready to take payments yet\. Nothing has been charged/, true],
    plan_amount: [/isn't available for this amount\. You can still pay in full, or ask your club/, true],
    already_paid: [/already paid/, false],
    paid_outside: [/club has marked this registration as paid/, false],
    bank_pending: [/bank payment for this registration is on its way/, false],
    email_required: [/enter your email/, false],
    plan_exists: [/already has a 4-payment plan/, false],
    family_plan_paused: [/plan that is paused.*You can still pay in full, or ask your club/, true]
  };
  const said = {};
  for (const [reason, [pattern, ways]] of Object.entries(expected)) {
    const r = await refuse(reason);
    assert.match(r.text, pattern, reason);
    assert.equal(r.ways, ways, `${reason}: the buttons to pay in full or ask the club`);
    said[reason] = r.text;
    if (reason === "email_required") assert.equal(r.p.byId("planEmailWrap").style.display, "", "the email field appears");
    if (reason === "plan_exists") assert.equal(r.p.app.state.athletes[0].paymentStatus, "plan", "the athlete is known to be on a plan");
  }
  // Every reason the Worker gives is covered here.
  const workerSource = readFileSync(new URL("./index.js", import.meta.url), "utf8");
  const reasons = new Set([...workerSource.matchAll(/\brefuse\([^\n]*?,\s*"([a-z_]+)"/g)].map((m) => m[1]));
  assert.ok(reasons.size >= 10, "the Worker's reasons for refusing a plan were found");
  for (const reason of reasons) assert.ok(reason in expected, `the page has a sentence for "${reason}"`);
  for (const reason of Object.keys(expected)) assert.ok(reasons.has(reason), `the Worker still gives "${reason}"`);
  // Full or switched off: the same words, and nothing about why.
  assert.equal(said.plan_capacity, said.plan_unavailable);
  assert.ok(!/limit|full|capacity|ceiling|too many|turned off|switched/i.test(said.plan_capacity.replace("pay in full", "")), "it does not say why");
  // A reason the page does not know, a failure with no reason, and no network.
  for (const reason of ["something_new", undefined]) {
    const r = await refuse(reason, 500);
    assert.match(r.text, /couldn't set up the plan just now\. Nothing has been charged/);
    assert.equal(r.ways, true);
  }
  const down = planPage({ answers: [[/^\/athlete\/ath_1$/, { data: { athlete: {} } }], [/^\/athlete\/ath_1\/plan$/, () => { throw new Error("offline"); }]] });
  down.app.openPlanTerms();
  await down.settle();
  down.byId("planAgreeBox").checked = true;
  await down.app.submitPlanTerms();
  assert.match(down.byId("planTermsError").textContent, /Network error\. Nothing has been charged/);
});

test("plan confirmation: the plan's own schedule, and nothing about the installment provider", () => {
  const p = planPage();
  p.app.recordAthletePayment("plan", null, null, { status: "active", installments: installments(["paid", "due", "due", "due"]) });
  const shown = p.shown();
  for (const text of ["Payment 1 of 4", "Paid", "Payment 4 of 4", "Upcoming", "$162.50", "March 15, 2026"]) {
    assert.ok(shown.some((s) => s.includes(text)), `the confirmation shows ${text}`);
  }
  const sub = p.byId("confirmTermsSub").textContent;
  assert.equal(sub, "Riverside FC is paid as each payment is made. Here are your four payments.");
  assert.ok(!/klarna|paid in full/i.test(sub + shown.join(" ")));
  assert.equal(p.byId("confirmTermsRemindMore").textContent, " You can pay early or change your card from that message.");
  assert.equal(p.app.state.athletes[0].paymentStatus, "plan");

  assert.equal(p.byId("confirmTermsRemindLead").textContent, "We'll remind you 2 days before each payment.");

  // Installments through the provider: the provider sends the reminders and
  // changes the dates, so the page promises neither.
  p.app.recordAthletePayment("bnpl", null, row({ created_at: "2026-01-02T00:00:00Z" }));
  assert.equal(p.byId("confirmTermsRemindLead").textContent, "Klarna sends your payment reminders.");
  assert.equal(p.byId("confirmTermsRemindMore").textContent, " To change a payment date or your card, use your Klarna account.");

  // Whatever the Worker sends for a plan is shown as text.
  const t = planPage();
  t.app.recordAthletePayment("plan", null, null, { status: typed("plan_status"), installments: [row({ due_date: typedDate("due_date") }), row({ status: "paid", due_date: typedDate("paid_date") })] });
  const typedShown = t.shown();
  for (const field of ["number", "amount_cents", "status"]) showsAsTyped(typedShown, typed(field), field);
  showsAsTyped(typedShown, typedDate("due_date"), "a date the page could not read");
});

test("after checkout, a plan is read from the Worker as a plan", async () => {
  for (const [status, method] of [["plan_active", "plan"], ["plan_paused", "plan"], ["bnpl_active", "bnpl"], ["paid_full", "full"]]) {
    const p = openPage({ answers: [[/^\/athlete\/ath_1$/, { data: { athlete: { payment_status: status }, payments: [], plan: { status: "active", installments: [] } } }]] });
    const funded = await p.app.pollAthleteFunded("ath_1", 1, 0);
    assert.equal(funded.method, method, status);
    assert.equal(!!funded.plan, method === "plan");
  }
  for (const status of ["unpaid", "plan_cancelled"]) {
    const p = openPage({ answers: [[/^\/athlete\/ath_1$/, { data: { athlete: { payment_status: status }, payments: [] } }]] });
    assert.equal(await p.app.pollAthleteFunded("ath_1", 1, 0), null, `${status} is not funded`);
  }
});

test("status sync: plan statuses become a plan, and a cancelled plan is unpaid again", async () => {
  for (const [status, paymentStatus, planState] of [
    ["plan_active", "plan", "active"], ["plan_paused", "plan", "paused"], ["plan_cancelled", null, "cancelled"],
    ["paid_full", "full", null], ["bnpl_active", "bnpl", null], ["unpaid", null, null]
  ]) {
    const p = planPage({ answers: [[/^\/athletes\/status/, { data: { statuses: [{ id: "ath_1", payment_status: status }] } }]] });
    await p.app.syncPaymentStatuses(p.app.state.athletes);
    const a = p.app.state.athletes[0];
    assert.equal(a.paymentStatus, paymentStatus, status);
    assert.equal(a.planState || null, planState, status);
    assert.equal(p.app.athletePlanState(a), planState, status);
    // The history kept for a plan never borrows the installment provider's rows.
    if (paymentStatus === "plan") assert.ok(!/klarna/i.test(JSON.stringify(a.history)), "a plan's history does not name the installment provider");
  }
  // An athlete loaded from a parent's account carries the Worker's own names.
  const p = openPage();
  for (const [raw, planState] of [["plan_active", "active"], ["plan_paused", "paused"], ["plan_cancelled", "cancelled"], ["paid_full", null], ["unpaid", null]]) {
    assert.equal(p.app.athletePlanState({ paymentStatus: raw }), planState, raw);
  }
});

// The club marked the athlete as paid outside PlayFund. The parent is told
// that, and is shown no receipt, nothing to pay and no cash back, because no
// payment was made here.
test("a parent sees an athlete the club marked as paid as paid to the club, not paid in full here", async () => {
  const p = planPage({ athlete: { paymentStatus: "full", history: [{ label: "Season dues paid in full" }] }, answers: [[/^\/athletes\/status/, { data: { statuses: [{ id: "ath_1", payment_status: "paid_outside" }] } }]] });
  await p.app.syncPaymentStatuses(p.app.state.athletes);
  const a = p.app.state.athletes[0];
  assert.equal(a.paymentStatus, "outside");
  assert.equal(a.history, null, "no payment history is made up for it");
  assert.equal(p.app.athletePlanState(a), null);
  assert.equal(p.app.getUnpaidAthletes().length, 0, "it is not asked to pay again");

  p.app.renderAthleteList();
  p.shown();
  const card = p.byId("athleteList").children.filter((c) => c.innerHTML).pop();
  assert.match(card.innerHTML, /athlete-status-tag funded">Paid to your club</);

  p.app.openAthleteDetail("a1");
  await p.settle();
  p.shown();
  assert.equal(p.app.state.screen || "athlete-detail", "athlete-detail");
  assert.equal(p.byId("paidOutsideBanner").style.display, "block");
  assert.equal(p.byId("paymentOptionsWrap").style.display, "none", "nothing to pay with");
  assert.equal(p.byId("parentCashback").style.display, "none", "no cash back is offered");
  assert.equal(p.byId("athleteDetailSub").style.display, "none", "no prompt to choose a way to pay");
  assert.equal(p.byId("athleteDetailHistoryBtn").style.display, "none", "no payment history to open");
  assert.equal(p.byId("parentDeadline").style.display, "none", "no deadline to meet");
  assert.equal(p.byId("pendingApprovalBanner").style.display, "none");

  // An athlete loaded from a link carries the Worker's own name for it.
  assert.equal(p.app.athletePaidOutside({ paymentStatus: "paid_outside" }), true);
  assert.equal(p.app.athletePaidOutside({ paymentStatus: "full" }), false);

  // The club takes the mark back: the athlete is unpaid again and can pay.
  const q = planPage({ athlete: { paymentStatus: "outside" }, answers: [[/^\/athletes\/status/, { data: { statuses: [{ id: "ath_1", payment_status: "unpaid" }] } }]] });
  await q.app.syncPaymentStatuses(q.app.state.athletes);
  assert.equal(q.app.state.athletes[0].paymentStatus, null);
  q.app.openAthleteDetail("a1");
  await q.settle();
  q.shown();
  assert.equal(q.byId("paidOutsideBanner").style.display, "none");
  assert.equal(q.byId("paymentOptionsWrap").style.display, "");
});

test("plan view: active, paused, complete and cancelled", async () => {
  const view = async (status, statuses, { session = false, links = null, typedPlan = false } = {}) => {
    const plan = typedPlan ? { status, installments: [row({ due_date: typedDate("due_date") })] } : { status, installments: installments(statuses) };
    const answers = [[/^\/athlete\/ath_1$/, { data: { athlete: { payment_status: status === "paused" ? "plan_paused" : status === "complete" ? "paid_full" : "plan_active" }, payments: [], plan } }]];
    if (links) answers.unshift([/^\/athlete\/ath_1\/plan-links$/, ({ init }) => (links === "not yours" ? { status: 403, data: { error: "no" } } : init.headers.Authorization === "Bearer parent-session" ? { data: links } : { status: 401, data: { error: "no" } })]);
    const p = planPage({ athlete: { paymentStatus: "plan", planState: status === "paused" ? "paused" : "active" }, answers });
    if (session) p.app.sessionStorage.setItem(p.app.PARENT_SESSION_KEY, JSON.stringify({ access_token: "parent-session" }));
    p.app.openAthleteDetail("a1");
    await p.settle();
    return { p, shown: p.shown(), has: (text) => p.shown().some((s) => s.includes(text)) };
  };
  const W = "https://playfund-api.invalid";

  const active = await view("active", ["paid", "paid", "due", "due"]);
  assert.equal(active.p.byId("planViewTitle").textContent, "Sam's payment plan");
  for (const text of ["Payment 1 of 4", "Paid", "Payment 3 of 4", "Upcoming", "$162.50"]) assert.ok(active.has(text), text);
  assert.ok(!active.shown.some((s) => /klarna/i.test(s)));
  assert.equal(active.p.byId("planViewNotice").style.display, "none");
  assert.match(active.p.byId("planViewNote").textContent, /remind you 2 days before each payment/);
  // No account on this device: no links, and the parent is pointed to the email.
  assert.equal(active.p.byId("planViewActions").style.display, "none");
  assert.equal(active.p.byId("planViewLinkNote").style.display, "");

  const failing = await view("active", ["paid", "failed_retrying", "due", "due"]);
  assert.ok(failing.has("Didn't go through"));
  assert.match(failing.p.byId("planViewNotice").textContent, /payment of \$162\.50 due Mar 15 didn't go through\. We will try the card again/);

  const paused = await view("paused", ["paid", "missed", "due", "due"]);
  assert.ok(paused.has("Missed"));
  assert.equal(paused.p.byId("planViewNotice").textContent, "This plan is paused. The payment of $162.50 that was due Mar 15 has not been made. Once it is paid, the plan picks up again.");
  assert.match(paused.p.byId("planViewNote").textContent, /Automatic charges have stopped while the plan is paused\. Your club can see that it is paused\./);
  assert.equal(paused.p.app.state.athletes[0].planState, "paused");

  const complete = await view("complete", ["paid", "paid", "paid", "paid"]);
  assert.equal(complete.p.byId("planViewNote").textContent, "All four payments are made. Nothing else is due.");
  assert.equal(complete.p.byId("planViewLinkNote").style.display, "none", "nothing to pay on a finished plan");
  assert.equal(complete.p.app.state.athletes[0].paymentStatus, "full");

  // The parent signed in to the athlete's account gets the Worker's links.
  const worker = active.p.app.WORKER_URL;
  const links = { pay_url: `${worker}/plan/pay?p=plan_1&i=2&sig=placeholder`, pay_number: 2, card_url: `${worker}/plan/card?p=plan_1&sig=placeholder` };
  const signedIn = await view("paused", ["paid", "missed", "due", "due"], { session: true, links });
  assert.equal(signedIn.p.byId("planViewActions").style.display, "");
  assert.equal(signedIn.p.byId("planViewLinkNote").style.display, "none");
  signedIn.p.app.openPlanLink("pay");
  assert.equal(signedIn.p.app.location.href, links.pay_url, "Pay now opens the Worker's link in this tab");
  signedIn.p.app.openPlanLink("card");
  assert.equal(signedIn.p.app.location.href, links.card_url);
  // A link that is not one of the Worker's plan pages is never opened.
  const elsewhere = await view("active", ["paid", "due", "due", "due"], { session: true, links: { pay_url: `${W}/plan/pay`, card_url: "javascript:alert(1)" } });
  assert.equal(elsewhere.p.byId("planViewActions").style.display, "none");
  elsewhere.p.app.openPlanLink("pay");
  assert.equal(elsewhere.p.app.location.href, undefined);
  // Signed in, but the Worker says the athlete is not on this account.
  const notMine = await view("active", ["paid", "due", "due", "due"], { session: true, links: "not yours" });
  assert.equal(notMine.p.byId("planViewActions").style.display, "none");

  // Whatever the Worker sends is shown as text.
  const odd = await view(typed("plan_status"), [], { typedPlan: true });
  for (const field of ["number", "amount_cents", "status"]) showsAsTyped(odd.shown, typed(field), field);

  // Payment history and the payment screen show the plan, not the installment provider.
  active.p.app.openPaymentHistory();
  active.p.app.openPaymentMgmt();
  await active.p.settle();
  assert.ok(!active.p.shown().some((s) => /klarna/i.test(s)));
  assert.ok(active.p.shown().some((s) => s.includes("Payment 2 of 4")));

  // Cancelled: the normal payment choices, and one line saying what was paid.
  const cancelled = planPage({
    athlete: { planState: "cancelled" },
    answers: [[/^\/athlete\/ath_1$/, { data: { athlete: { payment_status: "plan_cancelled", family_paid_elsewhere_cents: 0 }, payments: [
      { status: "succeeded", installment_number: 1, amount_cents: 16250 }, { status: "succeeded", installment_number: 2, amount_cents: 16250 },
      { status: "failed", installment_number: 3, amount_cents: 16250 }, { status: "succeeded", installment_number: null, amount_cents: 99900 }
    ] } }]]
  });
  cancelled.app.openAthleteDetail("a1");
  await cancelled.settle();
  cancelled.shown();
  assert.equal(cancelled.byId("planCancelledNote").style.display, "");
  assert.equal(cancelled.byId("planCancelledNote").textContent,
    "The 4-payment plan for this registration has ended. $325.00 was already paid on it. The choices below are for the full season dues. To ask about what was already paid, contact your club or admin@playfundai.com.");
  assert.equal(cancelled.byId("planViewTitle").textContent, "", "the plan view is not opened for a cancelled plan");
  const never = planPage({ answers: [[/^\/athlete\/ath_1$/, { data: { athlete: {} } }]] });
  never.app.openAthleteDetail("a1");
  await never.settle();
  assert.equal(never.byId("planCancelledNote").style.display, "none", "no note for an athlete who never had a plan");

  // A plan the Worker says is over sends the parent on to the payment choices.
  const over = planPage({ athlete: { paymentStatus: "plan", planState: "active" }, answers: [[/^\/athlete\/ath_1$/, { data: { athlete: { payment_status: "plan_cancelled" }, payments: [] } }]] });
  over.app.openAthleteDetail("a1");
  await over.settle();
  over.shown();
  assert.equal(over.app.state.athletes[0].paymentStatus, null);
  assert.equal(over.app.athletePlanState(over.app.state.athletes[0]), "cancelled");

  // Paying in full while a plan is running opens the plan instead.
  const running = planPage({ answers: [
    [/^\/athlete\/ath_1\/checkout$/, { status: 409, data: { error: "x", reason: "plan_running" } }],
    [/^\/athlete\/ath_1$/, { data: { athlete: { payment_status: "plan_active" }, payments: [], plan: { status: "active", installments: installments(["paid", "due", "due", "due"]) } } }]
  ] });
  await running.app.openStripeCheckout("full");
  await running.settle();
  running.shown();
  assert.equal(running.byId("planViewTitle").textContent, "Sam's payment plan");
});

test("a signed-in parent reaches the plan from their dashboard, under the same conditions", async () => {
  const dashboard = async ({ offer = PLAN_OFFER, statuses = ["unpaid"], dues = 650 } = {}) => {
    const fields = { id: "club_1", name: "Riverside FC", code: "TESTCLB", teams: [team({ id: "team_1", name: "U12", dues_cents: dues * 100, athletes: undefined })] };
    if (offer) fields.playfund_plan = offer;
    const requests = [];
    const p = openPage({ answers: [
      [/^\/parent\/athletes$/, ({ init }) => { requests.push(init.headers.Authorization); return { data: { athletes: statuses.map((payment_status, k) => ({
        id: `ath_${k + 1}`, name: k ? typed("second_child") : "Sam", payment_status, payment_method: null, team_id: "team_1", club_id: "club_1", parent_email: "pat@home.invalid",
        team: { id: "team_1", name: "U12", dues_cents: dues * 100 }, club: { id: "club_1", name: "Riverside FC", code: "TESTCLB" }
      })) } }; }],
      [/^\/club\/TESTCLB$/, { data: { club: club(fields) } }],
      [/^\/athlete\/ath_1\/plan-links$/, { data: { pay_url: "https://playfund-worker.playfund.workers.dev/plan/pay?p=plan_1&i=2&sig=placeholder", pay_number: 2, card_url: "https://playfund-worker.playfund.workers.dev/plan/card?p=plan_1&sig=placeholder" } }],
      [/^\/athlete\/ath_1\/plan$/, { data: { client_secret: "cs_placeholder" } }],
      [/^\/athlete\/ath_\d$/, { data: { athlete: { has_parent_email: true, payment_status: statuses[0] }, payments: [], plan: /^plan_(active|paused)$/.test(statuses[0]) ? { status: statuses[0].slice(5), installments: installments(["paid", statuses[0] === "plan_paused" ? "missed" : "due", "due", "due"]) } : undefined } }]
    ] });
    const session = { access_token: "parent-session", user: { role: "parent", display_name: "Pat Parent" } };
    p.app.sessionStorage.setItem(p.app.PARENT_SESSION_KEY, JSON.stringify(session));
    p.app.planNow = () => PLAN_DAY;
    p.byId("declinePlanOption").style.display = "none";
    await p.app.loadParentDashboard(session);
    await p.settle();
    assert.deepEqual(requests, ["Bearer parent-session"]);
    return p;
  };

  // Unpaid, club has the plan on: listed, and the plan is first when installments are not approved.
  const p = await dashboard({ statuses: ["unpaid", "paid_full"] });
  const listed = p.byId("athleteList").children.map((c) => c.innerHTML).join("\n");
  assert.ok(listed.includes("Sam") && listed.includes("ZQXsecond_child"), "the account's athletes are listed");
  assert.equal(p.app.state.athletes[0].paymentStatus, null);
  assert.equal(p.app.state.athletes[0].clubId, "club_1");
  assert.equal(p.app.state.athletes[1].paymentStatus, "full");
  showsAsTyped(p.shown(), typed("second_child"), "a child's name");
  p.app.openAthleteDetail("ath_1");
  await p.settle();
  p.app.showDeclineScreen();
  assert.equal(p.byId("declinePlanOption").style.display, "", "the plan is offered to a signed-in parent");
  assert.equal(p.byId("declinePlanToday").textContent, "$162.50 today");
  p.app.openPlanTerms();
  await p.settle();
  assert.equal(p.byId("planTermsOwed").textContent, "Riverside FC provides the registration and the season. These payments are owed to Riverside FC. PlayFund collects them for the club, and each one appears on your card statement as PlayFund.");
  const made = fakeCheckout(p);
  p.byId("planAgreeBox").checked = true;
  await p.app.submitPlanTerms();
  assert.deepEqual(made, ["cs_placeholder"], "and they can agree and pay the first payment");
  p.shown();

  // The same conditions as the registration link: not when the club has it
  // off, not over the limit.
  for (const [what, options] of [["the club has the plan off", { offer: null }], ["the dues are over the limit", { dues: PLAN_MAX_AMOUNT_CENTS / 100 + 1 }]]) {
    const off = await dashboard(options);
    off.app.openAthleteDetail("ath_1");
    await off.settle();
    off.app.showDeclineScreen();
    assert.equal(off.byId("declinePlanOption").style.display, "none", `no plan when ${what}`);
    off.shown();
  }
  // Not for an athlete who is paid, and a plan that is running opens as the
  // plan, with the links, because this parent is signed in.
  const paid = await dashboard({ statuses: ["paid_full"] });
  paid.app.openAthleteDetail("ath_1");
  await paid.settle();
  paid.shown();
  assert.equal(paid.byId("planViewTitle").textContent, "", "a paid athlete is not shown a plan");
  assert.notEqual(paid.app.state.athletes[0].paymentStatus, null, "nor the payment choices");
  for (const status of ["plan_active", "plan_paused"]) {
    const on = await dashboard({ statuses: [status] });
    assert.equal(on.app.state.athletes[0].paymentStatus, "plan");
    on.app.openAthleteDetail("ath_1");
    await on.settle();
    on.shown();
    assert.equal(on.byId("planViewTitle").textContent, "Sam's payment plan");
    assert.equal(on.byId("planViewSub").textContent, "Riverside FC · U12");
    assert.equal(on.byId("planViewActions").style.display, "", "Pay now and Change card are shown");
    assert.equal(on.byId("planViewLinkNote").style.display, "none");
  }
  const cancelled = await dashboard({ statuses: ["plan_cancelled"] });
  assert.equal(cancelled.app.state.athletes[0].paymentStatus, null);
  assert.equal(cancelled.app.athletePlanState(cancelled.app.state.athletes[0]), "cancelled");

  // A parent who is not signed in is told where Pay now and Change card are.
  assert.ok(page.includes('id="planViewLinkNote" style="display:none; font-size:13px; color:var(--ink-soft); line-height:1.5; margin:16px 0 0;">Pay now and Change card are in the emails we send you about this plan. Open the latest one and use the link in it.</p>'));
});

// Club screens: a roster with one athlete in each plan state.
const planFigures = (status, paid) => ({ status, payments: 4, paid_count: paid, paid_cents: paid * 12500, club_share_paid_cents: paid * planClubShareCents(12500, 800) });
const planRoster = () => [
  athlete({ id: "p_active", name: "Active Plan", payment_status: "plan_active", payment_method: "card", plan: planFigures("active", 2) }),
  athlete({ id: "p_paused", name: "Paused Plan", payment_status: "plan_paused", payment_method: "card", plan: planFigures("paused", 1) }),
  athlete({ id: "p_cancelled", name: "Cancelled Plan", payment_status: "plan_cancelled", payment_method: "card", plan: undefined }),
  athlete({ id: "p_done", name: "Finished Plan", payment_status: "paid_full", payment_method: "card", plan: planFigures("complete", 4) }),
  athlete({ id: "p_card", name: "Card Payer", payment_status: "paid_full", payment_method: "card", plan: undefined })
];

test("club screens: plan labels, the three rows, and the club's share of the payments made", async () => {
  const p = openPage({ answers: [[/stripe-status$/, { data: { charges_enabled: true, connected: true } }]] });
  const share = planClubShareCents(12500, 800);
  assert.equal(share, 11500, "8% of a $125 payment stays with PlayFund");
  // 2 of 4 paid: the club's share is of those two payments, not of the dues.
  assert.equal(p.app.athleteShareCents(planRoster()[0], 50000, { fee_bps: 800 }), 2 * share);
  assert.equal(p.app.athleteShareCents(planRoster()[1], 50000, { fee_bps: 800 }), share, "a paused plan's payments still count");
  assert.equal(p.app.athleteShareCents(planRoster()[2], 50000, { fee_bps: 800 }), 0);
  assert.equal(p.app.athleteShareCents(planRoster()[3], 50000, { fee_bps: 800 }), 4 * share, "a finished plan is four plan payments, not one card payment");
  assert.equal(p.app.athleteShareCents(planRoster()[4], 50000, { fee_bps: 800 }), 50000 - applicationFeeCents(50000, "card"));
  assert.equal(p.app.athleteShareCents(athlete({ payment_status: "plan_active", plan: undefined }), 50000, {}), 0, "no figures, nothing counted");
  assert.deepEqual(plain(p.app.ROSTER_STATUS_LABELS), {
    paid_full: "Paid", bnpl_active: "BNPL Active", bnpl_complete: "Complete", unpaid: "Awaiting payment", defaulted: "Defaulted",
    plan_active: "Plan active", plan_paused: "Plan paused", plan_cancelled: "Awaiting payment",
    paid_outside: "Paid outside"
  });

  // Overview: active and finished plans and the card payer are funded, the
  // paused plan needs another option, the cancelled one is still deciding.
  p.app.state.club = club({ teams: [team({ dues: 500, athletes: planRoster() })] });
  p.app.openClubOverview();
  await p.settle();
  p.shown();
  const cardShare = 50000 - applicationFeeCents(50000, "card");
  const dollars = (cents) => "$" + Math.round(cents / 100).toLocaleString();
  assert.equal(p.byId("bucketFundedCount").textContent, "3 athletes");
  assert.equal(p.byId("bucketFundedAmt").textContent, dollars(2 * share + 4 * share + cardShare));
  assert.equal(p.byId("bucketDefaultedCount").textContent, "1 athlete");
  assert.equal(p.byId("bucketDefaultedAmt").textContent, "$375", "what is still unpaid on the paused plan");
  assert.equal(p.byId("bucketPendingCount").textContent, "1 athlete");
  assert.equal(p.byId("bucketPendingAmt").textContent, "$500");
  assert.equal(p.byId("overviewPayoutAmt").textContent, dollars(7 * share + cardShare), "the club's share so far includes the paused plan's payment");

  // Roster: label, "2 of 4 paid" and the "4 payments" tag.
  p.app.state.team = p.app.state.club.teams[0];
  p.app.openRoster();
  p.shown();
  const rows = Object.fromEntries(p.byId("rosterList").children.filter((c) => c.innerHTML).map((r) => [r.innerHTML.match(/roster-name">([^<]*)/)[1], r.innerHTML]));
  assert.match(rows["Active Plan"], /Plan active/);
  assert.match(rows["Active Plan"], /2 of 4 paid/);
  assert.match(rows["Active Plan"], /pay-method-tag">4 payments</);
  assert.match(rows["Active Plan"], /status-paid/);
  assert.match(rows["Paused Plan"], /Plan paused/);
  assert.match(rows["Paused Plan"], /1 of 4 paid/);
  assert.match(rows["Paused Plan"], /status-unpaid/);
  assert.match(rows["Cancelled Plan"], /Awaiting payment/);
  assert.ok(!/of 4 paid|4 payments/.test(rows["Cancelled Plan"]));
  assert.match(rows["Finished Plan"], /4 of 4 paid/);
  assert.ok(!/of 4 paid|4 payments/.test(rows["Card Payer"]));
  assert.equal(p.byId("statFundedFraction").textContent, "3/5");
  assert.equal(p.byId("statCollected").textContent, dollars(7 * share + cardShare));

  // The unused summary agrees.
  const summary = p.app.teamSummary(p.app.state.club, p.app.state.club.teams[0]);
  assert.equal(summary.fundedCount, 3);

  // CSV: the same labels, and the plan as the method.
  let csv = "";
  p.app.Blob = function (parts) { csv = parts.join(""); };
  p.app.URL = { createObjectURL: () => "blob:x", revokeObjectURL() {} };
  p.app.exportRosterCSV();
  const line = (name) => csv.split("\n").find((l) => l.startsWith(name));
  assert.match(line("Active Plan"), /,Plan active,4 payments \(2 of 4 paid\),/);
  assert.match(line("Paused Plan"), /,Plan paused,4 payments \(1 of 4 paid\),/);
  assert.match(line("Cancelled Plan"), /,Awaiting payment,Card,/);
  assert.match(line("Card Payer"), /,Paid in Full,Card,/);

  // Team admin's roster and the staff's roster: the same labels and figures.
  const live = club({ teams: [team({ dues: 500, athletes: planRoster() })] });
  const ta = openPage({ answers: [[/^\/club\/TESTCLB$/, { data: { club: live, stats: {} } }]] });
  await ta.app.openTeamAdminView({ access_token: "placeholder-session", user: row({ team: row({ id: "team_1" }), club: row({ code: "TESTCLB" }) }) });
  ta.shown();
  const taRows = ta.byId("teamAdminRosterList").children.map((c) => c.innerHTML).join("\n");
  for (const text of ["Plan active", "Plan paused", "2 of 4 paid", "1 of 4 paid", "4 of 4 paid", ">4 payments<"]) assert.ok(taRows.includes(text), `team admin roster: ${text}`);
  assert.equal(ta.byId("teamAdminFundedCount").textContent, 3);

  const staff = openPage({ answers: [[/^\/club\/TESTCLB$/, { data: { club: live, stats: {} } }]] });
  staff.app.adminSession = "placeholder-session";
  await staff.app.openAdminTeamRoster(live, live.teams[0]);
  staff.shown();
  const staffRows = staff.byId("adminRosterList").children.map((c) => c.innerHTML).join("\n");
  for (const text of ["Plan active", "Plan paused", "2 of 4 paid", "1 of 4 paid", ">4 payments<"]) assert.ok(staffRows.includes(text), `staff roster: ${text}`);
  assert.equal(staff.byId("adminRosterFunded").textContent, "3/5");
  assert.equal(staff.byId("adminRosterFronted").textContent, "$" + (2 * 115 + 115 + 4 * 115 + Math.round(cardShare / 100)).toLocaleString());

  // A roster figure that is not what the Worker sends is shown as text.
  const odd = openPage();
  odd.app.state.club = club({ teams: [team({ athletes: [athlete({ payment_status: "plan_active", plan: row({}) })] })] });
  odd.app.state.team = odd.app.state.club.teams[0];
  odd.app.openRoster();
  showsAsTyped(odd.shown(), typed("paid_count"), "the count of payments made");
});

// Staff screens.
const staffPlan = (fields = {}) => row({
  id: "plan_1", status: "active", athlete_name: typed("plan_athlete"), parent_email: typed("plan_email"),
  outstanding_cents: 48750, date_moved_at: null,
  installments: [
    row({ id: "inst_1", number: 1, amount_cents: 16250, due_date: "2026-03-01", status: "paid", attempt_state: null, shortfall_sent_cents: 0 }),
    row({ id: typed("inst_id"), due_date: typedDate("plan_due"), status: "due", attempt_state: null, shortfall_sent_cents: 0 }),
    row({ id: "inst_3", number: 3, amount_cents: 16250, due_date: "2026-03-29", status: "due", attempt_state: typed("attempt_state"), shortfall_sent_cents: 5 }),
    row({ id: "inst_4", number: 4, amount_cents: 16250, due_date: "2026-04-12", status: "missed", attempt_state: null, shortfall_sent_cents: 0 })
  ], ...fields
});
const shortfallData = (fields = {}) => ({
  cap_cents: 250000, sent_cents: 14950, left_cents: 14950, capped: false,
  installments: [
    row({ installment_id: "inst_4", number: 4, amount_cents: 16250, due_date: "2026-04-12", club_share_cents: 14950, sent_cents: 0, left_cents: 14950, owed_cents: 14950, athlete_name: typed("short_athlete") }),
    row({ installment_id: "inst_9", club_share_cents: 14950, sent_cents: 14950, left_cents: 0, owed_cents: 0, due_date: typedDate("short_due"), athlete_name: null }),
    row({ installment_id: "inst_8", club_share_cents: 14950, sent_cents: 0, left_cents: 0, owed_cents: 0, due_date: "2026-04-12" })
  ],
  owed_after_late_payment_cents: 2000,
  late: [row({ installment_id: typed("late_id"), number: 2, amount_cents: 16250, due_date: "2026-03-15", club_share_cents: 14950, sent_cents: 12950, late_sent_cents: 0, owed_cents: 2000, athlete_name: typed("late_athlete") })],
  ...fields
});
function staffPlanPage(extra = [], clubFields = {}) {
  const p = openPage({ answers: [
    ...extra,
    [/^\/admin\/clubs\/club_1\/payments$/, { data: { payments: [] } }],
    [/^\/admin\/clubs\/club_1\/cashback$/, { status: 500, data: { error: "not read" } }],
    [/^\/admin\/clubs\/club_1\/plans$/, { data: { plans: [staffPlan(), staffPlan({ id: typed("plan_id"), status: "paused", date_moved_at: "2026-03-02T00:00:00Z", parent_email: null, athlete_name: null }), staffPlan({ status: typed("plan_status"), outstanding_cents: typed("outstanding") })], outstanding_cents: 48750, more: true } }],
    [/^\/admin\/clubs\/club_1\/shortfall$/, { data: shortfallData() }]
  ] });
  p.app.adminSession = "placeholder-session";
  p.app.ask = async () => true;
  p.app.openAdminClubDetail(staffClub({ playfund_plan_enabled: true, plan_count: 2, ...clubFields }));
  return p;
}
// A button in a row the page drew, with the boxes and message line it finds.
const rowButton = (attrs, boxes) => {
  const message = { textContent: "", style: {} };
  const block = { querySelector: (selector) => (selector in boxes ? boxes[selector] : /msg$/.test(selector) ? message : null) };
  return { message, button: { disabled: false, getAttribute: (name) => attrs[name], closest: () => block } };
};

test("staff: a club's plan switch, its plans and its shortfall", async () => {
  const p = staffPlanPage();
  await p.settle();
  const shown = p.shown();
  for (const field of ["plan_athlete", "plan_email", "plan_status", "outstanding", "attempt_state", "short_athlete", "late_athlete", "number", "amount_cents"]) showsAsTyped(shown, typed(field), field);
  for (const field of ["plan_due", "short_due"]) showsAsTyped(shown, typedDate(field), field);
  showsAsTyped(shown, typed("inst_id"), "an installment's id, as an attribute");
  showsAsTyped(shown, typed("plan_id"), "a plan's id, as an attribute");
  showsAsTyped(shown, typed("late_id"), "a late installment's id, as an attribute");
  assert.equal(p.byId("adminDetailPlanState").textContent, "On");
  assert.equal(p.byId("adminDetailPlanBtn").textContent, "Turn off");

  const plansHtml = p.byId("adminClubPlansList").innerHTML;
  const [, first, second, third] = plansHtml.split('<div class="roster-row">');
  // The first plan is active and has not used its move: only the payment
  // that is due and has not been tried can be moved.
  assert.equal(first.split("movePlanDate").length - 1, 1, "one payment can be moved");
  assert.ok(first.includes("cancelPlanStaff"), "a running plan can be cancelled");
  assert.ok(first.includes("shortfall sent") && first.includes("Missed") && first.includes("Paid"));
  assert.ok(!second.includes("movePlanDate") && second.includes("cancelPlanStaff"), "a paused plan can be cancelled, and no date on it moved");
  assert.ok(!third.includes("movePlanDate") && !third.includes("cancelPlanStaff"), "a plan that is not running has neither");
  assert.ok(second.includes("No parent email") && second.includes("date move used"));
  assert.ok(plansHtml.includes("running plans: $487.50.") && plansHtml.includes("Only the newest 3 plans are shown."));

  const shortHtml = p.byId("adminClubShortfallList").innerHTML;
  assert.ok(shortHtml.includes("Owed to the club now: $149.50. Sent so far: $149.50. Left under the club limit: $2,350.50 of $2,500.00. Still owed on payments the parent has since made: $20.00."));
  assert.equal(shortHtml.split("markShortfallSent").length - 1, 2, "one missed payment and one late remainder can be marked");
  assert.ok(shortHtml.includes(">Mark sent<") && shortHtml.includes(">Mark remainder sent<"));
  assert.ok(shortHtml.includes('value="149.50"') && shortHtml.includes('value="20.00"'), "the amount box starts at what is owed");
  assert.ok(shortHtml.includes("Over the limit") && shortHtml.includes("Nothing can be sent for this payment under the club limit."));
  assert.ok(!/guarantee/i.test(plansHtml + shortHtml));

  // A club with the plan off and no plans: fixed sentences, and nothing is asked of the Worker.
  const off = openPage({ answers: [[/payments$/, { data: { payments: [] } }], [/cashback$/, { status: 500, data: { error: "not read" } }]] });
  off.app.adminSession = "placeholder-session";
  off.app.openAdminClubDetail(staffClub({ playfund_plan_enabled: false, plan_count: 0 }));
  await off.settle();
  off.shown();
  assert.equal(off.byId("adminDetailPlanState").textContent, "Off");
  assert.equal(off.byId("adminDetailPlanBtn").textContent, "Turn on");
  assert.equal(off.byId("adminClubPlansList").innerHTML, '<p style="font-size:12.5px; color:var(--ink-soft);">No payment plans at this club.</p>');

  // Empty lists, a capped club, and the Worker's errors as text.
  const empty = staffPlanPage([
    [/^\/admin\/clubs\/club_1\/plans$/, { data: { plans: [], outstanding_cents: 0 } }],
    [/^\/admin\/clubs\/club_1\/shortfall$/, { data: shortfallData({ installments: [], late: [], owed_after_late_payment_cents: 0, capped: true, cap_cents: typed("cap"), sent_cents: typed("sent"), left_cents: typed("left") }) }]
  ]);
  await empty.settle();
  const emptyShown = empty.shown();
  for (const field of ["cap", "sent", "left"]) showsAsTyped(emptyShown, typed(field), field);
  assert.ok(empty.byId("adminClubShortfallList").innerHTML.includes("The limit is less than what the missed payments come to.") && empty.byId("adminClubShortfallList").innerHTML.includes("No missed payments at this club."));
  const failed = staffPlanPage([
    [/^\/admin\/clubs\/club_1\/plans$/, { status: 503, data: { error: typed("plans_error") } }],
    [/^\/admin\/clubs\/club_1\/shortfall$/, { status: 503, data: { error: typed("shortfall_error") } }]
  ]);
  await failed.settle();
  for (const field of ["plans_error", "shortfall_error"]) showsAsTyped(failed.shown(), typed(field), field);
  const down = staffPlanPage([[/^\/admin\/clubs\/club_1\/(plans|shortfall)$/, () => { throw new Error("offline"); }]]);
  await down.settle();
  down.shown();
});

test("staff: the plan switch is saved with the club's own PATCH", async () => {
  for (const [startsOn, answer, sent, stateAfter, message] of [
    [false, { data: { club: {} } }, { playfund_plan_enabled: true }, "On", "Saved. Families at this club can now choose the plan."],
    [true, { data: { club: {} } }, { playfund_plan_enabled: false }, "Off", "Saved. No new plans can start. Plans already running continue."],
    [false, { status: 400, data: { error: typed("switch_error") } }, { playfund_plan_enabled: true }, "Off", typed("switch_error")]
  ]) {
    const bodies = [];
    const asked = [];
    const p = staffPlanPage([[/^\/admin\/clubs\/club_1$/, ({ init }) => { bodies.push([init.method, JSON.parse(init.body)]); return answer; }]], { playfund_plan_enabled: startsOn, plan_count: 1 });
    p.app.ask = async (opts) => { asked.push(opts.title); return true; };
    await p.settle();
    await p.app.saveClubPlanSwitch();
    await p.settle();
    p.shown();
    assert.deepEqual(bodies, [["PATCH", sent]]);
    assert.equal(asked.length, startsOn ? 0 : 1, "turning it on asks first");
    assert.equal(p.byId("adminDetailPlanState").textContent, stateAfter);
    assert.equal(p.byId("adminDetailPlanMsg").textContent, message);
  }
  // Declining the question sends nothing.
  const p = staffPlanPage([], { playfund_plan_enabled: false, plan_count: 1 });
  p.app.ask = async () => false;
  await p.settle();
  await p.app.saveClubPlanSwitch();
  p.shown();
  assert.equal(p.byId("adminDetailPlanState").textContent, "Off");
});

test("staff: moving a date, cancelling a plan and marking a shortfall sent", async () => {
  const calls = [];
  const record = (answer) => ({ path, init }) => { calls.push([path, init.method, init.body ? JSON.parse(init.body) : null]); return answer; };

  // Move a date.
  const p = staffPlanPage([[/^\/admin\/plans\/plan_1\/move-date$/, record({ data: { moved: true } })]]);
  await p.settle();
  let b = rowButton({ "data-plan": "plan_1", "data-installment": "inst_2" }, { ".plan-move-date": { value: "" } });
  await p.app.movePlanDate(b.button);
  assert.equal(b.message.textContent, "Pick the new date first.");
  assert.deepEqual(calls, []);
  b = rowButton({ "data-plan": "plan_1", "data-installment": "inst_2" }, { ".plan-move-date": { value: "2026-03-20" } });
  await p.app.movePlanDate(b.button);
  await p.settle();
  p.shown();
  assert.deepEqual(calls, [["/admin/plans/plan_1/move-date", "POST", { installment_id: "inst_2", due_date: "2026-03-20" }]]);

  // The Worker's refusal is shown as text.
  const refused = staffPlanPage([[/move-date$/, { status: 409, data: { error: typed("move_error") } }], [/cancel$/, { status: 409, data: { error: typed("cancel_error") } }], [/shortfall\/sent$/, { status: 400, data: { error: typed("mark_error") } }]]);
  await refused.settle();
  b = rowButton({ "data-plan": "plan_1", "data-installment": "inst_2" }, { ".plan-move-date": { value: "2026-03-20" } });
  await refused.app.movePlanDate(b.button);
  assert.equal(b.message.textContent, typed("move_error"));
  b = rowButton({ "data-plan": "plan_1" }, {});
  await refused.app.cancelPlanStaff(b.button);
  assert.equal(b.message.textContent, typed("cancel_error"));
  b = rowButton({ "data-installment": "inst_4" }, { ".shortfall-amount": { value: "149.50" }, ".shortfall-ref": { value: "tr_placeholder" } });
  await refused.app.markShortfallSent(b.button);
  assert.equal(b.message.textContent, typed("mark_error"));
  refused.shown();

  // Cancel: only after the question is answered yes.
  calls.length = 0;
  const c = staffPlanPage([[/^\/admin\/plans\/plan_1\/cancel$/, record({ data: { cancelled: true } })]]);
  await c.settle();
  const questions = [];
  c.app.ask = async (opts) => { questions.push(opts); return false; };
  await c.app.cancelPlanStaff(rowButton({ "data-plan": "plan_1" }, {}).button);
  assert.deepEqual(calls, [], "nothing is cancelled without a yes");
  assert.equal(questions[0].title, "Cancel this plan?");
  assert.equal(questions[0].danger, true);
  c.app.ask = async () => true;
  await c.app.cancelPlanStaff(rowButton({ "data-plan": "plan_1" }, {}).button);
  await c.settle();
  c.shown();
  assert.deepEqual(calls, [["/admin/plans/plan_1/cancel", "POST", null]]);

  // Mark a shortfall sent: the amount in cents and the transfer reference.
  calls.length = 0;
  const m = staffPlanPage([[/^\/admin\/clubs\/club_1\/shortfall\/sent$/, record({ data: { marked: true } })]]);
  await m.settle();
  for (const [amount, reference, said] of [["", "tr_placeholder", "Enter the amount you sent, in dollars."], ["0", "tr_placeholder", "Enter the amount you sent, in dollars."], ["149.50", " ", "Paste the reference the processor gave for the transfer."]]) {
    b = rowButton({ "data-installment": "inst_4" }, { ".shortfall-amount": { value: amount }, ".shortfall-ref": { value: reference } });
    await m.app.markShortfallSent(b.button);
    assert.equal(b.message.textContent, said);
  }
  assert.deepEqual(calls, []);
  b = rowButton({ "data-installment": "inst_4" }, { ".shortfall-amount": { value: "$149.50" }, ".shortfall-ref": { value: " tr_placeholder " } });
  await m.app.markShortfallSent(b.button);
  await m.settle();
  m.shown();
  assert.deepEqual(calls, [["/admin/clubs/club_1/shortfall/sent", "POST", { installment_id: "inst_4", amount_cents: 14950, reference: "tr_placeholder" }]]);
});

test("staff home: what is outstanding against the ceiling, and the dry run", async () => {
  const clubs = [staffClub({ playfund_plan_enabled: true, plan_count: 0 })];
  const dry = {
    ok: true, dry: true, today: typed("today"), plans: 3,
    actions: [
      { type: "charge", plan_id: typed("run_plan"), installment: 2, amount_cents: 16250 },
      { type: "email_reminder", plan_id: "plan_2", installment: 3, amount_cents: 16250, charge_on: typed("charge_on") },
      { type: typed("run_type"), plan_id: "plan_3" }
    ],
    errors: [{ plan_id: "plan_4", installment: 1, error: typed("run_error") }],
    stuck: [{ plan_id: "plan_5", installment: 2, runs: typed("runs") }]
  };
  const calls = [];
  const p = openPage({ answers: [
    [/^\/admin\/clubs$/, { data: { clubs, totals: row({}) } }],
    [/^\/admin\/plans\?limit=1$/, { data: { plans: [], total_outstanding_cents: 123450, ceiling_cents: 500000 } }],
    [/^\/admin\/run-plan-sweep\?dry=1$/, ({ path, init }) => { calls.push([path, init.method]); return { data: dry }; }]
  ] });
  p.app.adminSession = "placeholder-session";
  await p.app.loadAdminClubs();
  await p.settle();
  assert.equal(p.byId("adminPlanTotalLine").textContent, "$1,234.50 outstanding across all plans, against a ceiling of $5,000.00.");
  await p.app.dryRunPlanSweep();
  const shown = p.shown();
  assert.deepEqual(calls, [["/admin/run-plan-sweep?dry=1", "POST"]], "only ever a dry run");
  for (const field of ["today", "run_plan", "charge_on", "run_type", "run_error", "runs"]) showsAsTyped(shown, typed(field), field);
  assert.ok(shown.some((s) => s.includes("Charge the card") && s.includes("payment 2") && s.includes("$162.50")));
  assert.ok(shown.some((s) => s.includes("Send a reminder")));
  assert.ok(shown.some((s) => s.includes("Nothing was charged, sent or changed.")));

  // Nothing to do, a run that could not read the plans, and a refusal.
  for (const [answer, text] of [
    [{ data: { ok: true, dry: true, today: "2026-03-01", plans: 0, actions: [], errors: [], stuck: [] } }, "Today's run would do nothing."],
    [{ data: { ok: false, skipped: typed("skipped"), today: "2026-03-01", plans: 0 } }, typed("skipped")]
  ]) {
    const q = openPage({ answers: [[/run-plan-sweep/, answer]] });
    q.app.adminSession = "placeholder-session";
    await q.app.dryRunPlanSweep();
    showsAsTyped(q.shown(), text, "the result of the dry run");
  }
  const no = openPage({ answers: [[/run-plan-sweep/, { status: 403, data: { error: typed("dry_error") } }]] });
  no.app.adminSession = "placeholder-session";
  await no.app.dryRunPlanSweep();
  assert.equal(no.byId("adminPlanDryRun").textContent, typed("dry_error"));

  // No club has the plan and none was started: the totals are not asked for.
  const none = openPage({ answers: [[/^\/admin\/clubs$/, { data: { clubs: [staffClub({ playfund_plan_enabled: false, plan_count: 0 })], totals: row({}) } }]] });
  none.app.adminSession = "placeholder-session";
  await none.app.loadAdminClubs();
  await none.settle();
  none.shown();
  assert.equal(none.byId("adminPlanTotalLine").textContent, "No club has the plan on, and no plan has been started.");
  // The Worker's error is shown as text.
  const bad = openPage({ answers: [[/^\/admin\/clubs$/, { data: { clubs, totals: row({}) } }], [/^\/admin\/plans/, { status: 503, data: { error: typed("totals_error") } }]] });
  bad.app.adminSession = "placeholder-session";
  await bad.app.loadAdminClubs();
  await bad.settle();
  assert.equal(bad.byId("adminPlanTotalLine").textContent, typed("totals_error"));
});

test("the plan's copy keeps to the writing rules", () => {
  // Everything the page gained for the plan: its screens, its FAQ entries and its script.
  const from = (start, end) => page.slice(page.indexOf(start), page.indexOf(end, page.indexOf(start)));
  const parts = [
    from('id="declinePlanOption"', "<!-- Option 1: Pay in full -->"),
    from('id="screen-plan-terms"', "<!-- SCREEN: embedded Stripe checkout -->"),
    from("// ---------- the 4-payment plan ----------", "// ---------- decline handling ----------"),
    from("// ---------- staff: the 4-payment plan ----------", "function exportAdminClubPaymentsCSV"),
    ...page.split('<div class="faq-item"').slice(1).map((item) => item.slice(0, item.indexOf("</div>\n    </div>"))).filter((item) => item.includes("4-payment plan") || item.includes("misses a plan payment"))
  ];
  assert.equal(parts.length, 9, "the plan's four blocks and five FAQ entries were found");
  for (const part of parts) {
    assert.ok(part.length > 200);
    const copy = part.replace(/\/\/[^\n]*/g, "").replace(/<!--[\s\S]*?-->/g, "");
    assert.ok(!/guarantee/i.test(copy), "never the word guarantee");
    assert.ok(!/credit|collections|legal action|lawsuit|report(ed|ing)? to/i.test(copy), "nothing about credit, collections or legal action");
    assert.ok(!/klarna|stripe\b(?!\.)/i.test(copy.replace(/getStripeClient|stripe\.initEmbeddedCheckout|var stripe/g, "")), "neither the installment provider nor the processor is named");
    assert.ok(!/text-transform\s*:\s*uppercase/i.test(copy), "no uppercase rules");
    assert.ok(!/\b\d+\s+(business\s+)?days?\b/i.test(copy.replace(/2 days before/g, "")), "no number of days");
    const said = [...copy.matchAll(/'((?:[^'\\\n]|\\.)*)'|>([^<>{}]+)</g)].map((m) => m[1] || m[2] || "").join("\n");
    assert.ok(!said.includes("—") && !said.includes("&mdash;"), "no em dash in copy");
    assert.ok(!/\bfees?\b/i.test(copy.replace(/No fees or interest/g, "").replace(/fee_bps|feeBps/g, "")), "no fee is mentioned to anyone");
  }
  assert.equal(page.split("No fees or interest").length - 1, 1, "said once, on the plan terms");
});

test("the refund rule is on the plan agreement, at checkout and in the FAQ", () => {
  const from = (start, end) => page.slice(page.indexOf(start), page.indexOf(end, page.indexOf(start)));
  const text = (html) => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const POLICY = "follows your club's cancellation and refund policy";

  // What a parent reads before ticking the plan's own box.
  const agreement = from('id="screen-plan-terms"', 'id="screen-plan-view"');
  for (const said of [
    `Whether you get a refund, and how much, ${POLICY}. Your club decides.`,
    "To cancel or ask for a refund, contact your club or email admin@playfundai.com.",
    "Cancelling stops the charges still to come.",
    "We use this card only for these payments and the retries described below.",
    "Your card issuer may update the card's details automatically.",
    "If anything about your plan changes, we email you before the next payment.",
    "To stop automatic charges, email admin@playfundai.com at least three days before a payment is due.",
    "Once a payment is missed, the page to pay it does not take American Express cards.",
    "I agree to this payment plan and to automatic charges on these dates"
  ]) assert.ok(text(agreement).includes(said), `the plan agreement says: ${said}`);
  assert.ok(agreement.includes('href="../terms-of-service.html#payment-plan"'), "the plan agreement links to the plan's terms");
  // The plan has a box of its own, and it is the only one on the screen.
  assert.equal(agreement.split('type="checkbox"').length - 1, 1);

  // Every way of paying goes through the checkout screen.
  const checkout = from('id="screen-embedded-checkout"', "<!-- SCREEN: club Stripe onboarding");
  assert.ok(text(checkout).includes("Refunds follow your club's cancellation and refund policy, and your club decides. To ask for one, contact your club or email admin@playfundai.com."));
  assert.ok(checkout.includes('href="../terms-of-service.html"'));

  // One entry for families and one for clubs.
  const answer = (question) => {
    const at = page.indexOf(`<div class="faq-question-text">${question}</div>`);
    assert.ok(at > 0, `the FAQ asks: ${question}`);
    return text(page.slice(at, page.indexOf("</div>\n    </div>", at)));
  };
  const family = answer("Can I get a refund?");
  assert.ok(family.includes("follows your club's own cancellation and refund policy"));
  assert.ok(family.includes("email admin@playfundai.com and we pass your request to your club"));
  assert.ok(family.includes("A refund goes back to the payment method you used."));
  const club = answer("How do refunds work?");
  assert.ok(club.includes("Where a request falls within it, we handle it with the family and process the refund"));
  assert.ok(club.includes("Anything outside it we pass to you to decide."));
  assert.ok(club.includes("PlayFund keeps its fee on a refunded amount"));
  assert.ok(club.includes("comes out of your club's share"));
  // The fee is kept whenever the family cancels: no date changes it.
  assert.ok(!/season start/i.test(club));

  // Nothing here takes away a family's right to dispute a charge, and
  // nothing is left to be worked out later.
  for (const part of [agreement, checkout, family, club]) {
    assert.ok(!/waive|cannot dispute|may not dispute|no chargebacks?|case by case/i.test(part));
    assert.ok(!part.includes("—"));
  }
});

// ---------------------------------------------------------------------------
// Nothing skipped
// ---------------------------------------------------------------------------

test("every innerHTML write in the page is drawn above, or is one fixed string", () => {
  const drawn = new Set(allWrites.map((w) => w.line));
  const sites = [];
  for (let n = script.firstLine; n <= script.lastLine; n++) {
    if (/\.innerHTML\s*\+?=(?!=)/.test(pageLines[n - 1])) sites.push(n);
  }
  assert.ok(sites.length > 40, "the page's innerHTML writes were not found");
  for (const line of drawn) {
    assert.ok(sites.includes(line), `a write was recorded at ${PAGE_NAME}:${line}, which is not an innerHTML line`);
  }
  // One quoted string and nothing joined to it.
  const fixed = /\.innerHTML\s*=\s*'(?:[^'\\]|\\.)*'\s*;/;
  const missed = sites.filter((n) => !drawn.has(n) && !fixed.test(pageLines[n - 1]));
  assert.deepEqual(
    missed.map((n) => `${PAGE_NAME}:${n}  ${pageLines[n - 1].trim().slice(0, 90)}`), [],
    "these innerHTML writes join values into markup and no test above draws them. Draw each one with typed values, as the tests above do."
  );
});

test("the page writes markup in no other way", () => {
  const source = pageLines.slice(script.firstLine - 1, script.lastLine).join("\n");
  for (const other of ["insertAdjacentHTML", "outerHTML", "document.write", "srcdoc", "eval(", "new Function", "DOMParser", "createContextualFragment"]) {
    assert.ok(!source.includes(other), `the app's script uses ${other}, which this file does not check`);
  }
  // A handler written into markup may carry a row's own index and nothing else.
  for (const [, handler] of source.matchAll(/\bon[a-z]+=\\?"([^"]*)"/g)) {
    for (const [, joined] of handler.matchAll(/'\s*\+\s*([^+]*?)\s*\+\s*'/g)) {
      assert.equal(joined, "i", `a value is joined into a handler written as markup: ${handler.slice(0, 80)}`);
    }
  }
});
