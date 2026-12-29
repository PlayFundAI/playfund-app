/* ═══════════════════════════════════════════════════════════════════════════
   PlayFund — demo mode

   The real app, driven by a fixture instead of the Worker. Loaded only when
   the URL carries a demo parameter (see the loader at the top of
   index.html's <head>), so a visit without one never fetches this layer.

   Why this exists
   ───────────────
   A demonstration must never write an athlete row, send an email or take a
   payment. In demo mode every call to the Worker and to the database is
   answered locally from a fixture, and the payment processor's two SDKs are
   replaced by stand-ins.

   How it stays that way
   ─────────────────────
   The loader in index.html runs first. It holds the app's start until this
   file reports that it is in place, writes a Content-Security-Policy that
   keeps scripts, frames, forms and connections on this origin (plus the two
   font hosts), and makes the request APIs refuse every other origin. If this
   file does not arrive, or stops part-way, the app never starts and the page
   says so. This file then puts the fixture in front of fetch, and passes
   anything it does not recognise back to the loader's guard, not the network.

   What it is NOT
   ──────────────
   A second copy of the product. Every screen, style, label and code path is
   the app's own. This file supplies data and swallows the network; it never
   draws a product screen. If a screen looks wrong in demo mode, it looks
   wrong in production too.

   Three things on screen are this file's own, and each is marked as a
   stand-in: the payment sheet, the bank connection and a family's inbox.
   The email in the inbox is the Worker's own (see DEMO_EMAILS below).

   URL
   ───
     ?demo=1                       the demo, club side first
     &club=Northside+Select        the club's name, for their meeting
     &city=Charlotte,+NC
     &dues=1200                    season dues per athlete (1,200 also works)
     &athletes=64                  roster size (funded/deciding/declined scale)
     &fee=1000                     the club's rate in basis points (local
                                   server or one-file build only)
     &clubcode=NSS26               the club code families would type
     &guide=1                      presenter overlay, → to advance
     &guide=full                   the overlay with its longer lines showing
     &auto=1                       advances itself, for screen recording
     &screen=club-overview         jump straight to one screen
     &chrome=0                     hide the demo badge and overlay, for
                                   screenshots (local server only)
     &pending=1                    add an athlete awaiting club approval
     &athlete=a-marcus-bell        the parent's emailed link, as a family gets it

   Keys with &guide=1: → or space next · ← back · r reset · g hide · 1-9 jump
                       i show or hide the longer lines
   ═══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  // This file is only safe to run behind the loader in index.html, which holds
  // the app's start and blocks outside requests before this file is fetched.
  // Without it, do not let the app start on the strength of this file alone.
  var boot = window.PF_DEMO_BOOT;
  if (!boot) {
    window.addEventListener('load', function (e) { e.stopImmediatePropagation(); }, true);
    try { window.stop(); } catch (e) {}
    document.documentElement.innerHTML =
      '<head><title>PlayFund</title></head><body><p>Demo mode could not start, so nothing was loaded.</p></body>';
    return;
  }
  if (boot.failed) return;

  var qs = new URLSearchParams(window.location.search);

  var WORKER = 'https://playfund-worker.playfund.workers.dev';
  var SUPA   = 'https://klnbdvwasnnqszlhawbl.supabase.co';

  // ─────────────────────────────────────────────────────────────────────────
  // Config
  //
  // Every value taken from the address is reduced to a plain one here, at the
  // point it is read. Nothing below this block reads the address.
  // ─────────────────────────────────────────────────────────────────────────

  // Names: letters, digits, spaces and . , - & ' and nothing else, with a
  // length cap. An ampersand is always followed by a space and an apostrophe
  // is shown as a typographic one, so neither means anything to a page that
  // writes the name as markup. A value with nothing left falls back.
  function text(name, dflt, max) {
    var v = qs.get(name);
    if (v == null) return dflt;
    v = String(v)
      .replace(/[^A-Za-z0-9\u00C0-\u024F .,'&-]/g, ' ')
      .replace(/&/g, ' & ')
      .replace(/'/g, '\u2019')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
      .replace(/[&\s]+$/, '');
    return v || dflt;
  }
  // Numbers: parsed with any thousands comma or currency sign removed, so
  // 1,200 and $1,200 both mean 1200. Not a number, or not above zero, falls
  // back. Otherwise it is held inside the range, or, when `strict`, falls
  // back if it is outside it.
  function number(name, dflt, min, max, strict) {
    var v = qs.get(name);
    if (v == null) return dflt;
    var n = Math.round(parseFloat(String(v).replace(/[,$\s]/g, '')));
    if (!isFinite(n) || n <= 0) return dflt;
    if (strict && (n < min || n > max)) return dflt;
    return Math.min(max, Math.max(min, n));
  }
  function flag(name, dflt) {
    var v = qs.get(name);
    if (v == null) return dflt;
    return v !== '0' && v !== 'false' && v !== 'no';
  }
  function emailAddress(name, dflt) {
    var v = String(qs.get(name) || '').trim();
    return v.length <= 80 && /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(v) ? v : dflt;
  }
  function word(name, pattern) {
    var v = qs.get(name);
    return v != null && pattern.test(v) ? v : null;
  }

  // Where the page is running. The badge can be hidden only on a local
  // server, which is where the deck's screenshots are taken. The rate can be
  // changed only there or in the one-file build. On any public address the
  // badge always shows and the rate is the default, so a link to the real
  // site can never present these screens unlabelled, or at a rate nobody
  // quoted.
  var ON_LOCAL_SERVER = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname);
  var FROM_A_FILE = window.location.protocol === 'file:';

  // Defaults are the explainer film's numbers (video/src/script.ts), so the
  // film, the deck and this demo never disagree in front of a club.
  var cfg = {
    clubName: text('club', 'Riverside Soccer Club', 60),
    city:     text('city', 'Richmond, VA', 40),
    sport:    text('sport', 'Soccer', 24),
    code:     String(qs.get('clubcode') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'RIVER26',
    dues:     number('dues', 1000, 1, 50000),
    // A rate outside 1% to 20% is taken as a typing slip and the default is
    // shown, so a mistyped link cannot put a made-up rate on the dashboard.
    feeBps:   (ON_LOCAL_SERVER || FROM_A_FILE) ? number('fee', 1000, 100, 2000, true) : 1000,
    athletes: number('athletes', 58, 3, 500),
    hold:     number('hold', 5200, 1000, 60000),
    // A bonus amount set for this one club, in dollars, as staff can set it.
    // Only on a local server or in the one-file build, like the rate.
    bonus:    (ON_LOCAL_SERVER || FROM_A_FILE) ? number('bonus', 0, 1, 750, true) : 0,
    adminName:  text('admin', 'Dana Whitfield', 60),
    adminEmail: emailAddress('email', 'treasurer@example.com'),
    screen:     word('screen', /^[a-z0-9-]{1,40}$/),
    role:       word('role', /^(parent|club)$/),
    method:     word('method', /^(full|bnpl)$/),
    hasAthlete: !!qs.get('athlete'),
    showChrome: ON_LOCAL_SERVER ? flag('chrome', true) : true,
    guide:      flag('guide', false),
    guideFull:  qs.get('guide') === 'full',
    auto:       flag('auto', false),
    // The short walkthrough: only the steps marked core.
    short:      flag('short', false),
    pending:    flag('pending', false),
    shot:       ON_LOCAL_SERVER && flag('shot', false)
  };

  // The email a family gets with its payment link, as the Worker writes it.
  // The guide shows it in a stand-in card. The block is made by
  // demo/emails.mjs, and worker/demo-emails.test.mjs fails if it is not what
  // the Worker sends. PFDEMOCLUBNAME, PFDEMOCODE, $8,888,888 and $2,222,222
  // mark where this demo's club name, club code, dues and a quarter of the
  // dues go, and the row that holds PFDEMOFEELABEL is repeated once for each
  // line of the demo club's dues.
  /* DEMO-EMAILS:BEGIN made by demo/emails.mjs from the Worker. Do not edit by hand. */
  var DEMO_EMAILS = {"paymentLink":{"from":"PFDEMOCLUBNAME via PlayFund \u003Cadmin@playfundai.com>","to":"ana.bell@example.com","subject":"Marcus Bell is confirmed, you can now pay for PFDEMOCLUBNAME","html":"\u003C!DOCTYPE html>\u003Chtml>\u003Chead>\u003Cmeta charset=\"UTF-8\">\u003Cstyle>\n    body{font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}\n  \u003C/style>\u003C/head>\u003Cbody style=\"margin:0;padding:0;background:#F4F7F6;\">\n  \u003Ctable cellpadding=\"0\" cellspacing=\"0\" width=\"100%\" style=\"background:#F4F7F6;\">\u003Ctr>\u003Ctd align=\"center\" style=\"padding:32px 16px;\">\n  \u003Ctable cellpadding=\"0\" cellspacing=\"0\" width=\"520\" style=\"background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);\">\n    \u003Ctr>\u003Ctd style=\"background:#004643;padding:18px 28px;\">\n      \u003Cspan style=\"font-size:20px;font-weight:800;color:#fff;\">Play\u003C/span>\u003Cspan style=\"font-size:20px;font-weight:800;color:#5BA888;\">Fund\u003C/span>\n      \u003Cspan style=\"float:right;font-size:12px;color:rgba(255,255,255,0.6);\">PFDEMOCLUBNAME\u003C/span>\n    \u003C/td>\u003C/tr>\n    \u003Ctr>\u003Ctd style=\"padding:28px;\">\n      \u003Cp style=\"margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;\">You're confirmed\u003C/p>\n      \u003Ch2 style=\"margin:0 0 12px;font-size:22px;font-weight:800;color:#004643;\">Marcus Bell is confirmed on the roster.\u003C/h2>\n      \u003Cp style=\"margin:0 0 20px;font-size:15px;color:#6B7280;line-height:1.6;\">\n        PFDEMOCLUBNAME has confirmed Marcus Bell is on the team. You can now complete payment for the season.\n      \u003C/p>\n      \u003Ctable cellpadding=\"0\" cellspacing=\"0\" width=\"100%\" style=\"background:#F4F7F6;border-radius:10px;margin-bottom:20px;\">\n        \u003Ctr>\u003Ctd style=\"padding:16px;\">\n          \u003Ctable cellpadding=\"0\" cellspacing=\"0\" width=\"100%\">\n            \u003Ctr>\n              \u003Ctd style=\"font-size:13px;color:#6B7280;\">Season dues\u003C/td>\n              \u003Ctd align=\"right\" style=\"font-size:16px;font-weight:800;color:#004643;\">$8,888,888\u003C/td>\n            \u003C/tr>\n            \u003Ctr>\n              \u003Ctd style=\"font-size:12px;color:#9CA3AF;padding-top:4px;\">PFDEMOFEELABEL\u003C/td>\n              \u003Ctd align=\"right\" style=\"font-size:12px;color:#9CA3AF;padding-top:4px;\">$8,888,888\u003C/td>\n            \u003C/tr>\n            \u003Ctr>\n              \u003Ctd style=\"font-size:13px;color:#6B7280;padding-top:6px;\">Team\u003C/td>\n              \u003Ctd align=\"right\" style=\"font-size:13px;font-weight:700;color:#004643;padding-top:6px;\">14U Select\u003C/td>\n            \u003C/tr>\n          \u003C/table>\n        \u003C/td>\u003C/tr>\n      \u003C/table>\n      \u003Ctable cellpadding=\"0\" cellspacing=\"0\" width=\"100%\">\u003Ctr>\n        \u003Ctd width=\"48%\" style=\"padding:14px;background:#004643;border-radius:10px;text-align:center;\">\n          \u003Cp style=\"margin:0 0 4px;font-size:11px;color:#5BA888;font-weight:700;text-transform:uppercase;\">Pay in full\u003C/p>\n          \u003Cp style=\"margin:0 0 10px;font-size:20px;font-weight:800;color:#fff;\">$8,888,888\u003C/p>\n          \u003Ca href=\"https://app.invalid/app/?code=PFDEMOCODE&athlete=a-marcus-bell&method=full\" style=\"display:inline-block;background:#5BA888;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 16px;border-radius:6px;\">Pay now\u003C/a>\n        \u003C/td>\n        \u003Ctd width=\"4%\">\u003C/td>\n        \u003Ctd width=\"48%\" style=\"padding:14px;background:#F4F7F6;border-radius:10px;text-align:center;\">\n          \u003Cp style=\"margin:0 0 4px;font-size:11px;color:#9CA3AF;font-weight:700;text-transform:uppercase;\">Installments\u003C/p>\n          \u003Cp style=\"margin:0 0 2px;font-size:20px;font-weight:800;color:#004643;\">$2,222,222\u003Cspan style=\"font-size:13px;font-weight:500;color:#9CA3AF;\"> x 4\u003C/span>\u003C/p>\n          \u003Cp style=\"margin:0 0 10px;font-size:11px;color:#9CA3AF;\">Commonly 4 payments, if approved\u003C/p>\n          \u003Ca href=\"https://app.invalid/app/?code=PFDEMOCODE&athlete=a-marcus-bell&method=bnpl\" style=\"display:inline-block;background:#004643;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 16px;border-radius:6px;\">Set up plan\u003C/a>\n        \u003C/td>\n      \u003C/tr>\u003C/table>\n      \u003Cp style=\"margin:20px 0 0;font-size:12px;color:#9CA3AF;text-align:center;\">\n        Questions? Reply to this email, contact PFDEMOCLUBNAME directly, or reach \u003Ca href=\"mailto:admin@playfundai.com\" style=\"color:#5BA888;text-decoration:none;\">admin@playfundai.com\u003C/a>.\n      \u003C/p>\n    \u003C/td>\u003C/tr>\n  \u003C/table>\n  \u003C/td>\u003C/tr>\u003C/table>\n  \u003C/body>\u003C/html>"}};
  /* DEMO-EMAILS:END */

  // Roster mix. Scales with &athletes= but keeps at least one of each bucket,
  // so the dashboard always shows all three rows.
  var total = cfg.athletes;
  var needsOption = Math.max(1, Math.round(total * 2 / 58));
  var deciding    = Math.max(1, Math.round(total * 6 / 58));
  var funded      = Math.max(1, total - needsOption - deciding);
  total = funded + deciding + needsOption;

  var SEASON = { start: '2027-03-07', end: '2027-05-30', due: '2027-02-21' };

  // ─────────────────────────────────────────────────────────────────────────
  // Fixture
  // ─────────────────────────────────────────────────────────────────────────
  // A payment reference is shown on the confirmation screen. Derived from the
  // id rather than random, so a screenshot taken today matches one taken in
  // the meeting — and deliberately not words, which is what slicing the
  // athlete's own id produced.
  function refFor(id) {
    var h = 0;
    for (var i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return 'pi_demo_' + h.toString(16) + (h % 97).toString(16) + 'a4';
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  var rand = mulberry32(20261111);

  // Dues broken into the lines a parent actually recognises. Proportions are
  // the film's; they are rescaled to whatever dues the club has, with the
  // rounding remainder put on the first line so the four always sum to dues.
  function duesBreakdown(dues) {
    var parts = [
      { label: 'League registration', share: 0.42 },
      { label: 'Coaching',            share: 0.28 },
      { label: 'Uniform and kit',     share: 0.18 },
      { label: 'Tournament travel',   share: 0.12 }
    ];
    var out = parts.map(function (p) {
      return { label: p.label, amount: Math.round(dues * p.share) };
    });
    var drift = dues - out.reduce(function (s, f) { return s + f.amount; }, 0);
    out[0].amount += drift;
    return out;
  }

  var fees = duesBreakdown(cfg.dues);
  var duesCents = cfg.dues * 100;

  var teams = [
    { id: 't-12u', name: '12U Travel', age_group: '12U' },
    { id: 't-14u', name: '14U Select', age_group: '14U' },
    { id: 't-16u', name: '16U Elite',  age_group: '16U' }
  ].map(function (t) {
    return Object.assign(t, {
      dues_cents: duesCents,
      season_start: SEASON.start,
      season_end: SEASON.end,
      dues_due_date: SEASON.due,
      fees: fees,
      athletes: []
    });
  });

  // The first names match the film and the marketing shot, so a club that
  // watched the video sees the same roster it already saw.
  var ANCHORS = [
    { name: 'Maya Rivera',    team: 0, status: 'paid_full',   method: 'card'   },
    { name: 'Jordan Rivera',  team: 0, status: 'bnpl_active', method: 'klarna' },
    { name: 'Marcus Bell',    team: 1, status: 'unpaid', id: 'a-marcus-bell', email: 'ana.bell@example.com' },
    { name: 'Elena Bell',     team: 0, status: 'unpaid', id: 'a-elena-bell',  email: 'ana.bell@example.com' },
    { name: 'Ava Bennett',    team: 1, status: 'paid_full',   method: 'card'   },
    { name: 'Liam Carter',    team: 1, status: 'bnpl_active', method: 'klarna' },
    { name: 'Sophia Dawson',  team: 2, status: 'paid_full',   method: 'card'   },
    { name: 'Noah Foster',    team: 2, status: 'unpaid' },
    { name: 'Isabella Grant', team: 2, status: 'bnpl_active', method: 'klarna' }
  ];

  var FIRST = ['Mason', 'Harper', 'Carter', 'Layla', 'Owen', 'Aria', 'Wyatt', 'Nora',
    'Grant', 'Ellie', 'Jaxon', 'Riley', 'Ethan', 'Mia', 'Lucas', 'Ruby', 'Theo',
    'Nina', 'Felix', 'Iris', 'Dante', '清', 'Amara', 'Silas', 'Priya', 'Omar',
    'Leah', 'Nico', 'Zara', 'Hugo'].filter(function (n) { return /^[A-Za-z]+$/.test(n); });
  var LAST = ['Bennett', 'Dawson', 'Ellis', 'Foster', 'Hayes', 'Irving', 'Jennings',
    'Kemp', 'Lawson', 'Marsh', 'Nash', 'Ortiz', 'Pierce', 'Quinn', 'Reyes', 'Sloan',
    'Tate', 'Vance', 'Whitfield', 'Yates', 'Okafor', 'Delgado', 'Haddad', 'Novak'];

  var athletes = [];
  var seq = 0;
  function addAthlete(name, teamIdx, status, method, id, email) {
    var a = {
      id: id || ('a-demo-' + (++seq)),
      name: name,
      team_id: teams[teamIdx].id,
      club_id: 'c-demo',
      payment_status: status,
      payment_method: method || null,
      approval_status: 'approved',
      payment_link_sent_at: '2026-01-05T15:00:00Z',
      parent_email: email || null,
      enrolled_at: '2026-11-02T15:12:00.000Z',
      payments: []
    };
    if (status === 'paid_full' || status === 'bnpl_active') {
      a.payments = [{
        id: 'pay-' + a.id,
        created_at: '2026-11-04T18:20:00.000Z',
        amount_cents: duesCents,
        status: 'succeeded',
        payment_method: a.payment_method,
        installment_number: null,
        stripe_payment_intent: refFor(a.id)
      }];
    }
    athletes.push(a);
    teams[teamIdx].athletes.push(a);
    return a;
  }

  var want = { paid_full: 0, bnpl_active: 0, unpaid: deciding, defaulted: needsOption };
  // Funded splits roughly half card, half installments — the mix the pilot
  // exists to learn, shown as a mix rather than a claim.
  want.bnpl_active = Math.round(funded * 0.55);
  want.paid_full = funded - want.bnpl_active;

  var got = { paid_full: 0, bnpl_active: 0, unpaid: 0, defaulted: 0 };
  ANCHORS.forEach(function (a) {
    if (got[a.status] >= want[a.status]) return;
    got[a.status]++;
    addAthlete(a.name, a.team, a.status, a.method, a.id, a.email);
  });

  var usedNames = {};
  athletes.forEach(function (a) { usedNames[a.name] = true; });
  function nextName() {
    for (var i = 0; i < 400; i++) {
      var n = FIRST[Math.floor(rand() * FIRST.length)] + ' ' + LAST[Math.floor(rand() * LAST.length)];
      if (!usedNames[n]) { usedNames[n] = true; return n; }
    }
    return 'Athlete ' + (++seq);
  }
  ['paid_full', 'bnpl_active', 'unpaid', 'defaulted'].forEach(function (status) {
    var method = status === 'paid_full' ? 'card' : status === 'bnpl_active' ? 'klarna' : null;
    while (got[status] < want[status]) {
      got[status]++;
      // Round-robin across teams so no team looks empty.
      addAthlete(nextName(), athletes.length % 3, status, method);
    }
  });

  if (cfg.pending) {
    var p = addAthlete('Tyler Nash', 1, 'unpaid', null, 'a-pending-1', 'nash.family@example.com');
    p.approval_status = 'pending';
  }

  var club = {
    id: 'c-demo',
    name: cfg.clubName,
    sport: cfg.sport,
    city: cfg.city,
    state: (cfg.city.split(',')[1] || '').trim() || null,
    code: cfg.code,
    active: true,
    fees_per_athlete: cfg.dues,
    fee_bps: cfg.feeBps,
    fee_agreed_at: '2026-11-01T00:00:00.000Z',
    // Fixture copy of the Worker's DEFAULT_DEADLINE_DAYS_BEFORE_SEASON, so the
    // add-team form fills in its deadline the way the real one does.
    default_deadline_days_before_season: 7,
    // Fixture copy of the Worker's PlayFund Cash offer for families.
    family_cashback: { percent: 1, cap_cents: 1000 },
    // Fixture copy of the Worker's switch for one payment for several
    // athletes, on for the demo club.
    combined_checkout: true,
    // Fixture copy of the Worker's 4-payment plan offer, switched on for
    // the demo club.
    playfund_plan: { enabled: true, max_amount_cents: 200000, payments: 4, spacing_days: 14, terms_version: 'demo', club_paid_upfront: true },
    playfund_plan_enabled: true,
    teams: teams
  };

  // The 4-payment plan, the way the Worker makes one: dues split into four
  // whole-cent payments two weeks apart, any remainder on the first.
  function planDay(offsetDays) {
    var d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function makePlan(a) {
    var each = Math.floor(duesCents / 4);
    var list = [];
    for (var i = 0; i < 4; i++) {
      list.push({
        id: 'inst-' + a.id + '-' + (i + 1),
        number: i + 1,
        amount_cents: each + (i === 0 ? duesCents - each * 4 : 0),
        due_date: planDay(i * 14),
        status: 'due',
        attempts: 0,
        attempt_state: null,
        shortfall_sent_cents: 0
      });
    }
    a.plan = { id: 'plan-' + a.id, status: 'pending', total_cents: duesCents, payments: 4, paid_count: 0, paid_cents: 0, club_share_paid_cents: 0, installments: list };
    return a.plan;
  }
  // The first payment is made: the plan is running. The demo club is paid
  // in full at the start, so its share so far is its share of all four.
  function startPlan(a) {
    var plan = a.plan || makePlan(a);
    var first = plan.installments[0];
    first.status = 'paid';
    plan.status = 'active';
    plan.paid_count = 1;
    plan.paid_cents = first.amount_cents;
    plan.club_share_paid_cents = plan.total_cents - Math.round(plan.total_cents * cfg.feeBps / 10000);
    plan.installments.slice(1).forEach(function (later) {
      later.advance_cents = later.amount_cents - Math.round(later.amount_cents * cfg.feeBps / 10000);
      later.advance_transfer_id = 'tr_demo_' + later.number;
    });
    a.payment_status = 'plan_active';
    a.payment_method = 'card';
    a.payments = [{
      id: 'pay-' + a.id + '-1',
      created_at: new Date().toISOString(),
      amount_cents: first.amount_cents,
      status: 'succeeded',
      payment_method: 'card',
      installment_number: 1,
      stripe_payment_intent: refFor(a.id + '-plan-1')
    }];
  }
  // What the Worker tells a parent about a plan: its state and its payments.
  function planView(a) {
    if (!a.plan || a.plan.status === 'pending') return null;
    return {
      status: a.plan.status,
      total_cents: a.plan.total_cents,
      installments: a.plan.installments.map(function (i) {
        return { number: i.number, amount_cents: i.amount_cents, due_date: i.due_date, status: i.status };
      })
    };
  }
  // The same plan as staff see it.
  function staffPlans() {
    return athletes.filter(function (a) { return a.plan && a.plan.status !== 'pending'; }).map(function (a) {
      return {
        id: a.plan.id, status: a.plan.status, athlete_id: a.id, athlete_name: a.name,
        club_id: club.id, club_name: club.name, parent_email: a.parent_email,
        total_cents: a.plan.total_cents, fee_bps: cfg.feeBps,
        outstanding_cents: a.plan.total_cents - a.plan.paid_cents,
        date_moved_at: null, card_on_file: true,
        installments: a.plan.installments
      };
    });
  }
  function plansOutstanding() {
    return staffPlans().reduce(function (sum, plan) { return sum + plan.outstanding_cents; }, 0);
  }

  function daysBefore(iso, days) {
    var d = new Date(String(iso) + 'T00:00:00Z');
    if (isNaN(d.getTime())) return null;
    d.setUTCDate(d.getUTCDate() - days);
    return d.toISOString().slice(0, 10);
  }

  function publicClub() {
    var c = Object.assign({}, club);
    delete c.fee_bps;
    delete c.fee_agreed_at;
    delete c.playfund_plan_enabled;    // the staff's switch; families see only the offer
    c.teams = teams.map(function (t) {
      var copy = Object.assign({}, t);
      delete copy.athletes;              // minors' data is never public
      copy.dues = t.dues_cents / 100;
      return copy;
    });
    return c;
  }
  // Fixture copy of the Worker's Founding Club Bonus: 1% of projected
  // installment dues, which are 20% of projected season dues, up to $750.
  // The demo club's projection is its roster at full dues.
  function foundingBonus() {
    var projectedCents = athletes.length * duesCents;
    var installmentCents = Math.round(projectedCents * 0.20);
    return {
      percent: 1,
      installment_share_percent: 20,
      cap_cents: 75000,
      projected_dues_cents: projectedCents > 0 ? projectedCents : null,
      projected_installment_cents: installmentCents,
      bonus_cents: Math.min(Math.round(installmentCents * 0.01), 75000)
    };
  }
  // The guide begins with a club that has only just registered, and the
  // rest of the demo is the same club mid-season. `stage` says which one the
  // club's own screens are shown: 'new' has no bank connected, no team and
  // no athlete until the set-up steps add them, and 'season' is the full
  // fixture. Outside the guide the stage is always 'season'.
  //
  // The team and the athlete a new club adds are the fixture's own 14U
  // Select and Marcus Bell, so the family that opens its link a few steps
  // later is the one the club just added.
  var stage = 'season';
  var setup = { bank: false, team: false, athlete: false, mates: [], extra: [] };
  var SETUP_TEAM = 1;
  var SETUP_ATHLETE = 'a-marcus-bell';
  // The teammates the new club pastes in as a roster: the fixture's own next
  // three athletes on that team, so nobody is added twice.
  function setupMates() {
    return teams[SETUP_TEAM].athletes.filter(function (a) {
      return a.id !== SETUP_ATHLETE && a.approval_status === 'approved';
    }).slice(0, 3);
  }
  function mateEmail(a) {
    return a.parent_email || (a.name.split(' ').pop().toLowerCase() + '.family@example.com');
  }
  function asAdded(a) {
    return Object.assign({}, a, { payment_status: 'unpaid', payment_method: null, payments: [] });
  }
  function newClubTeams() {
    if (!setup.team) return [];
    var t = teams[SETUP_TEAM];
    var first = findAthlete(SETUP_ATHLETE);
    var list = setup.athlete && first ? [asAdded(first)] : [];
    var mates = setupMates().filter(function (a) { return setup.mates.indexOf(a.id) !== -1; });
    return [Object.assign({}, t, { dues: t.dues_cents / 100, athletes: list.concat(mates.map(asAdded), setup.extra.map(asAdded)) })];
  }
  function authorizedClub() {
    var c = Object.assign({}, club);
    c.founding_bonus = foundingBonus();
    if (cfg.bonus > 0 && c.founding_bonus) { c.founding_bonus.bonus_cents = cfg.bonus * 100; c.founding_bonus.set_by_staff = true; }
    c.teams = stage === 'new' ? newClubTeams() : teams.map(function (t) {
      return Object.assign({}, t, { dues: t.dues_cents / 100 });
    });
    return c;
  }
  function stats() {
    if (stage === 'new') {
      var added = newClubTeams();
      return { total_athletes: added.length ? added[0].athletes.length : 0, funded_athletes: 0, fronted_cents: 0, collected_cents: 0 };
    }
    var fundedN = 0, frontedCents = 0, collectedCents = 0;
    athletes.forEach(function (a) {
      if (a.payment_status === 'plan_active') {
        fundedN++;
        frontedCents += a.plan.club_share_paid_cents;
        collectedCents += a.plan.paid_cents;
      } else if (['paid_full', 'bnpl_active', 'bnpl_complete'].indexOf(a.payment_status) !== -1) {
        fundedN++;
        frontedCents += Math.round(duesCents * (1 - cfg.feeBps / 10000));
        collectedCents += duesCents;
      }
    });
    return {
      total_athletes: athletes.length,
      funded_athletes: fundedN,
      fronted_cents: frontedCents,
      collected_cents: collectedCents
    };
  }
  function findAthlete(id) {
    for (var i = 0; i < athletes.length; i++) if (athletes[i].id === id) return athletes[i];
    return null;
  }
  function teamOf(a) {
    for (var i = 0; i < teams.length; i++) if (teams[i].id === a.team_id) return teams[i];
    return teams[0];
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Session the app believes it signed in with
  // ─────────────────────────────────────────────────────────────────────────
  function session() {
    return {
      access_token: 'demo.access.token',
      refresh_token: 'demo.refresh.token',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: {
        id: 'u-demo-club-admin',
        email: cfg.adminEmail,
        role: 'club_admin',
        club_id: club.id,
        team_id: null,
        display_name: cfg.adminName,
        club: { id: club.id, name: club.name, sport: club.sport, city: club.city, state: club.state, code: club.code }
      }
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Network: every Worker and Supabase call is answered here
  // ─────────────────────────────────────────────────────────────────────────
  // Not the browser's fetch: the loader in index.html has already replaced
  // that with one that refuses every origin but this page's own. Anything the
  // fixture does not answer is handed to it, never to the network directly.
  var guardedFetch = window.fetch;

  function reply(body, status) {
    return new Response(JSON.stringify(body == null ? {} : body), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  // A beat of latency, so "Signing in…" and "Looking up club…" are seen doing
  // their job rather than flashing past. Checkout gets a longer one.
  function after(ms, body, status) {
    return new Promise(function (res) {
      setTimeout(function () { res(reply(body, status)); }, ms);
    });
  }
  function headerOf(init, name) {
    var h = (init && init.headers) || null;
    if (!h) return '';
    try {
      if (typeof h.get === 'function') return h.get(name) || '';
    } catch (e) { /* not a Headers */ }
    var want = name.toLowerCase();
    for (var k in h) if (k.toLowerCase() === want) return String(h[k] || '');
    return '';
  }
  function bodyOf(init) {
    try { return JSON.parse((init && init.body) || '{}'); } catch (e) { return {}; }
  }

  var state = { linksSent: 0, remindersSent: 0 };

  function route(method, path, url, init) {
    var authed = !!headerOf(init, 'Authorization');
    var body = bodyOf(init);
    var m;

    // Analytics: swallowed. A demo must not land in the pilot's own numbers.
    if (path === '/events') return after(0, { ok: true });

    if (path === '/config') {
      return after(60, { stripePublishableKey: 'pk_demo_not_a_real_key' });
    }

    if (method === 'POST' && path === '/auth/login') {
      if (!body.email || !body.password) return after(200, { error: 'email and password required' }, 400);
      return after(420, session());
    }
    if (method === 'POST' && path === '/auth/refresh') return after(120, session());
    if (method === 'POST' && path === '/auth/forgot-password') return after(400, { ok: true });
    if (method === 'POST' && path === '/auth/signup') {
      return after(500, Object.assign(session(), {
        user: Object.assign(session().user, { role: 'parent', club_id: null })
      }));
    }

    if (method === 'GET' && path === '/parent/athletes') {
      var mine = athletes.filter(function (a) { return a.parent_email === 'ana.bell@example.com'; });
      return after(260, {
        athletes: mine.map(function (a) {
          var t = teamOf(a);
          return Object.assign({}, a, {
            team: { id: t.id, name: t.name, dues_cents: t.dues_cents, season_start: t.season_start, season_end: t.season_end },
            club: { id: club.id, name: club.name, code: club.code, city: club.city, state: club.state }
          });
        })
      });
    }

    if (method === 'GET' && (m = path.match(/^\/club\/([^/]+)\/stripe-status$/))) {
      if (stage === 'new' && !setup.bank) return after(180, { connected: false, charges_enabled: false, details_submitted: false });
      return after(180, { connected: true, charges_enabled: true, details_submitted: true });
    }
    if (method === 'POST' && (m = path.match(/^\/club\/([^/]+)\/stripe-onboard$/))) {
      return after(300, { client_secret: 'demo_connect_secret' });
    }
    if (method === 'POST' && (m = path.match(/^\/club\/([^/]+)\/send-payment-links$/))) {
      var unpaid = stage === 'new'
        ? (newClubTeams()[0] || { athletes: [] }).athletes
        : athletes.filter(function (a) {
          return a.approval_status === 'approved' && a.payment_status === 'unpaid';
        });
      state.linksSent += unpaid.length;
      return after(700, { success: true, sent: unpaid.length, skipped: [] });
    }
    if (method === 'GET' && (m = path.match(/^\/club\/([^/]+)$/))) {
      var code = decodeURIComponent(m[1]).toUpperCase();
      if (code !== club.code) return after(220, { error: 'Club not found' }, 404);
      return authed
        ? after(320, { club: authorizedClub(), stats: stats() })
        : after(320, { club: publicClub() });
    }
    if (method === 'POST' && path === '/club/register') {
      return after(900, {
        club: { id: 'c-new-demo', name: body.name, code: 'DEMO' + Math.floor(rand() * 900 + 100), teams: body.teams || [] },
        message: 'Registration received. Check your email for a link to set up your account.'
      }, 201);
    }

    if (method === 'POST' && path === '/team') {
      // A new club's first team is the fixture's own, with nobody on it yet.
      if (stage === 'new') {
        setup.team = true;
        return after(600, { team: Object.assign({}, teams[SETUP_TEAM], { athletes: [] }) }, 201);
      }
      var t = {
        id: 't-new-' + (++seq),
        name: body.name,
        age_group: body.age_group,
        dues_cents: body.dues_cents,
        season_start: body.season_start,
        season_end: body.season_end,
        dues_due_date: body.dues_due_date || daysBefore(body.season_start, club.default_deadline_days_before_season),
        fees: body.fees || [],
        athletes: []
      };
      teams.push(t);
      return after(600, { team: t }, 201);
    }

    if (method === 'POST' && path === '/athlete') {
      var tIdx = 0;
      for (var i = 0; i < teams.length; i++) if (teams[i].id === body.team_id) tIdx = i;
      // A new club's first athlete is the fixture's own, not a second copy.
      var known = stage === 'new' ? findAthlete(SETUP_ATHLETE) : null;
      if (known && !setup.athlete && String(body.athlete_name || '').trim() === known.name) {
        setup.athlete = true;
        return after(700, { athlete: asAdded(known), payment_invite_sent: true, club_can_accept_payments: true }, 201);
      }
      // Nor are the teammates it pastes in as a roster.
      var mate = stage === 'new' ? setupMates().filter(function (a) {
        return a.name === String(body.athlete_name || '').trim();
      })[0] : null;
      if (mate) {
        if (setup.mates.indexOf(mate.id) === -1) setup.mates.push(mate.id);
        return after(300, { athlete: asAdded(mate), payment_invite_sent: true, club_can_accept_payments: true }, 201);
      }
      var created = addAthlete(body.athlete_name, tIdx, 'unpaid', null, null, body.parent_email);
      if (stage === 'new') setup.extra.push(created);
      // Self-serve registrations stay pending in production. Demo mode keeps
      // that honest: the athlete the club added is approved, one a parent
      // adds is not, and the approval wall is part of the story.
      created.approval_status = authed ? 'approved' : 'pending';
      return after(700, {
        athlete: created,
        payment_invite_sent: authed,
        club_can_accept_payments: true
      }, 201);
    }
    if (method === 'POST' && (m = path.match(/^\/athlete\/([^/]+)\/approve$/))) {
      var ap = findAthlete(m[1]);
      if (ap) ap.approval_status = 'approved';
      return after(450, { success: true, payment_invite_sent: true, club_can_accept_payments: true });
    }
    // The club marks a family that paid it directly, or takes the mark back.
    if (method === 'POST' && (m = path.match(/^\/athlete\/([^/]+)\/paid-outside$/))) {
      var po = findAthlete(m[1]);
      if (!po) return after(300, { error: 'Athlete not found' }, 404);
      if (body.paid && po.payment_status !== 'unpaid' && po.payment_status !== 'paid_outside') {
        return after(300, { error: "This athlete has paid, or is paying, through PlayFund, so they can't be marked as paid outside it.", reason: 'not_unpaid' }, 409);
      }
      if (!body.paid && po.payment_status !== 'paid_outside' && po.payment_status !== 'unpaid') {
        return after(300, { error: "This athlete isn't marked as paid outside PlayFund.", reason: 'not_marked' }, 409);
      }
      po.payment_status = body.paid ? 'paid_outside' : 'unpaid';
      return after(400, { success: true, payment_status: po.payment_status });
    }
    if (method === 'POST' && (m = path.match(/^\/athlete\/([^/]+)\/notify-club$/))) {
      return after(600, { success: true });
    }
    if (method === 'DELETE' && (m = path.match(/^\/athlete\/([^/]+)$/))) {
      var del = findAthlete(m[1]);
      if (del) {
        athletes.splice(athletes.indexOf(del), 1);
        var t2 = teamOf(del);
        if (t2.athletes.indexOf(del) !== -1) t2.athletes.splice(t2.athletes.indexOf(del), 1);
      }
      return after(400, { success: true });
    }
    if (method === 'POST' && (m = path.match(/^\/athlete\/([^/]+)\/checkout$/))) {
      var ca = findAthlete(m[1]);
      if (!ca) return after(300, { error: 'Athlete not found' }, 404);
      if (ca.approval_status === 'pending') {
        return after(300, { error: "This athlete is still waiting on the club to confirm they're on the roster before you can pay." }, 403);
      }
      // The app sends payment_choice ('bank' | 'card' | 'klarna'). The sheet
      // below draws two kinds: installments, and everything else.
      var demoChoice = body.payment_choice || (body.payment_type === 'bnpl' ? 'klarna' : 'card');
      pendingCheckout = { athleteId: ca.id, type: demoChoice === 'klarna' ? 'bnpl' : 'full', choice: demoChoice };
      return after(500, { client_secret: 'cs_demo_' + ca.id });
    }
    // One payment for several athletes of a family.
    if (method === 'POST' && path === '/checkout/combined') {
      var together = (body.athlete_ids || []).map(findAthlete);
      if (together.length < 2 || together.some(function (a) { return !a; })) return after(300, { error: 'Athlete not found' }, 404);
      var notUnpaid = together.filter(function (a) { return a.payment_status !== 'unpaid'; });
      if (notUnpaid.length) {
        return after(300, { error: 'One of these athletes is already paid or being paid. You can pay for the other athletes now.', reason: 'not_unpaid', athlete_ids: notUnpaid.map(function (a) { return a.id; }) }, 409);
      }
      var togetherChoice = body.payment_choice || 'card';
      pendingCheckout = { athleteId: together[0].id, athleteIds: together.map(function (a) { return a.id; }), type: togetherChoice === 'klarna' ? 'bnpl' : 'full', choice: togetherChoice };
      return after(500, { client_secret: 'cs_demo_combined_' + together[0].id, total_cents: duesCents * together.length });
    }
    // The 4-payment plan: agreeing makes the plan and opens the stand-in
    // sheet for its first payment.
    if (method === 'POST' && (m = path.match(/^\/athlete\/([^/]+)\/plan$/))) {
      var pa = findAthlete(m[1]);
      if (!pa) return after(300, { error: 'Athlete not found' }, 404);
      if (body.agree !== true) return after(200, { error: 'Please read and agree to the plan terms first.', reason: 'consent_required' }, 400);
      if (pa.approval_status === 'pending') return after(300, { error: 'This athlete is still waiting on the club.', reason: 'athlete_pending' }, 403);
      if (pa.payment_status !== 'unpaid') return after(300, { error: 'This registration is already paid.', reason: 'already_paid' }, 409);
      var made = makePlan(pa);
      pendingCheckout = { athleteId: pa.id, type: 'plan', choice: 'plan' };
      return after(500, {
        client_secret: 'cs_demo_plan_' + pa.id,
        plan: { status: made.status, total_cents: made.total_cents, terms_version: 'demo', installments: made.installments.map(function (i) {
          return { number: i.number, amount_cents: i.amount_cents, due_date: i.due_date, status: i.status };
        }) }
      });
    }
    // Pay and card links go only to a parent signed in to the athlete's
    // account, and the demo has none.
    if (method === 'GET' && (m = path.match(/^\/athlete\/([^/]+)\/plan-links$/))) {
      return after(150, { error: 'Sign in to the account this athlete is saved on.' }, 401);
    }
    if (method === 'GET' && path === '/checkout/session-email') {
      return after(200, { email: 'ana.bell@example.com' });
    }
    if (method === 'GET' && path === '/athletes/status') {
      var ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean);
      return after(180, {
        statuses: ids.map(function (id) {
          var a = findAthlete(id);
          return a ? { id: a.id, payment_status: a.payment_status, approval_status: a.approval_status } : null;
        }).filter(Boolean)
      });
    }
    if (method === 'GET' && (m = path.match(/^\/athlete\/([^/]+)$/))) {
      var ga = findAthlete(m[1]);
      if (!ga) return after(200, { error: 'Athlete not found' }, 404);
      var gt = teamOf(ga);
      return after(200, {
        athlete: Object.assign({}, ga, { team_name: gt.name, dues: gt.dues_cents / 100, has_parent_email: !!ga.parent_email }),
        payments: (ga.payments || []).map(function (pp) {
          return Object.assign({}, pp, { amount: pp.amount_cents / 100 });
        }),
        plan: planView(ga)
      });
    }

    if (method === 'POST' && path === '/remind') {
      var rt = null;
      for (var j = 0; j < teams.length; j++) if (teams[j].id === body.team_id) rt = teams[j];
      var n = rt ? rt.athletes.filter(function (a) { return a.payment_status === 'unpaid'; }).length : 0;
      state.remindersSent += n;
      return after(800, { sent: n, skipped: [], total: n });
    }
    if (method === 'POST' && path === '/scholarship/apply') return after(700, { success: true });
    if (method === 'POST' && path === '/invite') return after(700, { success: true });
    if (method === 'POST' && path === '/contact') return after(600, { success: true });
    if (method === 'POST' && path === '/parent-request') return after(600, { success: true });

    if (method === 'GET' && path === '/admin/clubs') {
      return after(400, { clubs: [Object.assign({}, club, { stats: stats(), plan_count: staffPlans().length })] });
    }
    // The roster asks when the processor expects to pay the club for each
    // payment. The demo has no processor, so there are no dates to show.
    if (method === 'GET' && (m = path.match(/^\/admin\/clubs\/([^/]+)\/payments$/))) {
      return after(200, { payments: [] });
    }
    // Staff: the 4-payment plan. Nothing in the demo is charged, sent or saved.
    if (method === 'GET' && path === '/admin/plans') {
      return after(300, { plans: staffPlans(), limit: 100, offset: 0, more: false, total_outstanding_cents: plansOutstanding(), ceiling_cents: 500000 });
    }
    if (method === 'GET' && (m = path.match(/^\/admin\/clubs\/([^/]+)\/plans$/))) {
      return after(300, { plans: staffPlans(), limit: 100, offset: 0, more: false, outstanding_cents: plansOutstanding() });
    }
    if (method === 'GET' && (m = path.match(/^\/admin\/clubs\/([^/]+)\/shortfall$/))) {
      return after(300, { cap_cents: 250000, sent_cents: 0, left_cents: 0, capped: false, installments: [], owed_after_late_payment_cents: 0, late: [] });
    }
    if (method === 'POST' && path === '/admin/run-plan-sweep') {
      return after(500, { ok: true, dry: true, today: planDay(0), plans: staffPlans().length, actions: [], errors: [], stuck: [] });
    }
    if (method === 'PATCH' && (m = path.match(/^\/admin\/clubs\/([^/]+)$/)) && typeof body.playfund_plan_enabled === 'boolean') {
      club.playfund_plan_enabled = body.playfund_plan_enabled;
      if (body.playfund_plan_enabled) club.playfund_plan = { enabled: true, max_amount_cents: 200000, payments: 4, spacing_days: 14, terms_version: 'demo', club_paid_upfront: true };
      else delete club.playfund_plan;
      return after(300, { club: Object.assign({}, club) });
    }
    if (method === 'POST' && /^\/admin\/(plans\/[^/]+\/(move-date|cancel)|clubs\/[^/]+\/shortfall\/sent)$/.test(path)) {
      return after(300, { error: 'Not available in demo mode. Nothing was changed.' }, 409);
    }

    // Supabase is only reached for auth lookups; nothing in the demo needs one.
    if (path.indexOf('/auth/v1/') === 0) return after(150, { id: 'u-demo-club-admin', email: cfg.adminEmail });

    console.warn('[demo] unrouted call, answered locally and NOT sent:', method, path);
    return after(150, { error: 'Not available in demo mode.' }, 501);
  }

  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || String(input || '');
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    // Matched on the whole origin, so an address that only starts with the
    // Worker's name is not mistaken for it.
    var u = null;
    try { u = new URL(url, document.baseURI); } catch (e) { /* left to the guard */ }
    if (!u || (u.origin !== WORKER && u.origin !== SUPA)) {
      return guardedFetch(input, init);
    }
    if (method === 'POST' && u.origin === WORKER && SENDS_EMAIL.test(u.pathname)) {
      notice('Demo only: no email was sent, and nothing was saved.');
    }
    return route(method, u.pathname, u, init);
  };

  // The app tidies its own one-time parameters out of the address with
  // history.replaceState, and takes the rest of the query with them. Left
  // alone, that would drop the demo parameter and make the next reload a
  // visit without it. Any address the app writes keeps the parameter.
  ['pushState', 'replaceState'].forEach(function (name) {
    var native = window.history[name];
    window.history[name] = function (state, title, url) {
      if (url != null) {
        try {
          var next = new URL(String(url), window.location.href);
          var kept = false;
          next.searchParams.forEach(function (v, k) { if (k.toLowerCase() === 'demo') kept = true; });
          if (!kept) { next.searchParams.set('demo', '1'); url = next.href; }
        } catch (e) { /* left as given */ }
      }
      return native.call(window.history, state, title, url);
    };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Stripe stand-ins
  //
  // js.stripe.com and connect.js are still <script> tags in <head>, but in
  // demo mode the loader's policy stops both from running, so these are the
  // only versions the app ever sees. They are still defined as getters whose
  // setter ignores the write, so nothing that runs later can put a real SDK
  // in their place.
  // ─────────────────────────────────────────────────────────────────────────
  var pendingCheckout = null;

  function fakeEmbeddedCheckout(opts) {
    var mounted = null;
    return {
      mount: function (selector) {
        mounted = document.querySelector(selector);
        if (!mounted) return;
        var type = (pendingCheckout && pendingCheckout.type) || 'full';
        mounted.innerHTML = checkoutMarkup(type, pendingCheckout && pendingCheckout.choice);
        var pay = mounted.querySelector('[data-demo-pay]');
        if (pay) pay.addEventListener('click', function () {
          pay.disabled = true;
          pay.textContent = 'Processing…';
          // The fixture flips on the click, not when the theatre finishes:
          // anything that reads the club's payout in the next second — a
          // presenter who jumps straight back to the dashboard — must not be
          // able to catch the roster mid-payment.
          if (pendingCheckout) {
            var a = findAthlete(pendingCheckout.athleteId);
            if (a && pendingCheckout.type === 'plan') startPlan(a);
            else if (pendingCheckout.athleteIds) pendingCheckout.athleteIds.map(findAthlete).forEach(function (each) { if (each) markPaid(each, pendingCheckout.type, pendingCheckout.choice); });
            else if (a) markPaid(a, pendingCheckout.type, pendingCheckout.choice);
          }
          setTimeout(function () {
            if (opts && typeof opts.onComplete === 'function') opts.onComplete();
          }, 900);
        });
        var decline = mounted.querySelector('[data-demo-decline]');
        // Opens the app's own screen for a family that was not approved, in
        // the app's own words. Nothing is invented here about the reason.
        if (decline) decline.addEventListener('click', function (e) {
          e.preventDefault();
          if (typeof window.showDeclineScreen === 'function') window.showDeclineScreen();
        });
      },
      destroy: function () { if (mounted) mounted.innerHTML = ''; },
      unmount: function () { if (mounted) mounted.innerHTML = ''; }
    };
  }

  function money(n) {
    return '$' + Math.round(n).toLocaleString('en-US');
  }

  function checkoutMarkup(type, choice) {
    var head =
      '<div style="border:1px solid var(--line); border-radius:var(--r-lg); overflow:hidden;">' +
        '<div style="background:var(--paper-dim); padding:10px 14px; font-size:11.5px; font-weight:700; letter-spacing:0.03em; color:var(--ink-soft); display:flex; justify-content:space-between; align-items:center;">' +
          '<span>STAND-IN FOR THE PAYMENT SHEET</span><span style="color:var(--fund-green);">NO CARD IS CHARGED</span>' +
        '</div>';
    var foot = '</div>';

    // Installments. The approved line and nothing more: no per-payment
    // amounts and no dates, because the payment partner sets the schedule
    // and PlayFund is not told it.
    if (type === 'bnpl') {
      return head +
        '<div style="padding:18px 16px;">' +
          '<div style="font-size:13px; color:var(--ink-soft); margin-bottom:4px;">Here the family is handed to our payment partner. Installments are subject to approval by our payment partner.</div>' +
          '<div style="font-size:19px; font-weight:800; color:var(--ink); margin:14px 0 4px;">Commonly 4 interest-free payments, if approved</div>' +
          '<div style="font-size:12.5px; color:var(--ink-soft); margin-bottom:16px;">Season dues ' + money(cfg.dues) + '</div>' +
          '<button class="btn btn-primary" data-demo-pay style="width:100%;">Continue as if approved</button>' +
          '<div style="text-align:center; margin-top:12px;">' +
            '<a href="#" data-demo-decline style="font-size:12px; color:var(--ink-faint);">Show a family that is not approved</a>' +
          '</div>' +
        '</div>' + foot;
    }

    // The 4-payment plan's first payment. The amount is the plan's own.
    if (type === 'plan') {
      var planFor = pendingCheckout && findAthlete(pendingCheckout.athleteId);
      var firstCents = planFor && planFor.plan ? planFor.plan.installments[0].amount_cents : Math.floor(duesCents / 4);
      return head +
        '<div style="padding:18px 16px;">' +
          '<div style="font-size:13px; color:var(--ink-soft); margin-bottom:16px;">Here the family pays the first of 4 payments by card. Card details live in the processor\'s own frame and never reach PlayFund. The other three payments are charged to the same card on the dates the family agreed to.</div>' +
          '<button class="btn btn-primary" data-demo-pay style="width:100%;">Pay first payment $' + (firstCents / 100).toFixed(2) + '</button>' +
        '</div>' + foot;
    }

    if (choice === 'bank') {
      return head +
        '<div style="padding:18px 16px;">' +
          '<div style="font-size:13px; color:var(--ink-soft); margin-bottom:16px;">Here the family connects a bank account in the processor\'s own frame. Bank details never reach PlayFund. A real bank payment takes a few business days to clear; this one is marked paid straight away.</div>' +
          '<button class="btn btn-primary" data-demo-pay style="width:100%;">Pay ' + money(cfg.dues) + ' by bank</button>' +
        '</div>' + foot;
    }

    return head +
      '<div style="padding:18px 16px;">' +
        '<div style="font-size:13px; color:var(--ink-soft); margin-bottom:14px;">Card details live in the processor\'s own frame and never reach PlayFund. This is a drawing of it.</div>' +
        '<div class="field" style="margin-bottom:10px;"><label>Card number</label>' +
          '<input type="text" value="4242 4242 4242 4242" readonly style="background:var(--paper-dim); color:var(--ink-soft);"></div>' +
        '<div style="display:flex; gap:10px; margin-bottom:16px;">' +
          '<div class="field" style="flex:1;"><label>Expiry</label><input type="text" value="04 / 30" readonly style="background:var(--paper-dim); color:var(--ink-soft);"></div>' +
          '<div class="field" style="flex:1;"><label>CVC</label><input type="text" value="123" readonly style="background:var(--paper-dim); color:var(--ink-soft);"></div>' +
        '</div>' +
        '<button class="btn btn-primary" data-demo-pay style="width:100%;">Pay ' + money(cfg.dues) + '</button>' +
      '</div>' + foot;
  }

  function markPaid(a, type, choice) {
    a.payment_status = type === 'bnpl' ? 'bnpl_active' : 'paid_full';
    a.payment_method = type === 'bnpl' ? 'klarna' : choice === 'bank' ? 'us_bank_account' : 'card';
    a.payments = [{
      id: 'pay-' + a.id,
      created_at: new Date().toISOString(),
      amount_cents: duesCents,
      status: 'succeeded',
      payment_method: a.payment_method,
      installment_number: null,
      stripe_payment_intent: refFor(a.id + '-paid')
    }];
  }

  var stripeStub = function () {
    return {
      initEmbeddedCheckout: function (opts) { return Promise.resolve(fakeEmbeddedCheckout(opts)); },
      elements: function () { return { create: function () { return { mount: function () {} }; } }; }
    };
  };
  function define(name, value) {
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        get: function () { return value; },
        set: function () { /* the real SDK is ignored in demo mode */ }
      });
    } catch (e) { window[name] = value; }
  }
  define('Stripe', stripeStub);

  // Club bank onboarding. Connect.js renders a custom element; the stand-in is
  // a div that says what the club would actually be asked for, and exits the
  // way the real one does.
  function fakeConnectInit() {
    return {
      create: function () {
        var el = document.createElement('div');
        var onExit = null;
        el.setOnExit = function (fn) { onExit = fn; };
        el.innerHTML =
          '<div style="border:1px solid var(--line); border-radius:var(--r-lg); overflow:hidden;">' +
            '<div style="background:var(--paper-dim); padding:10px 14px; font-size:11.5px; font-weight:700; letter-spacing:0.03em; color:var(--ink-soft);">STAND-IN FOR THE BANK CONNECTION</div>' +
            '<div style="padding:18px 16px;">' +
              '<div style="font-size:13.5px; color:var(--ink); font-weight:700; margin-bottom:8px;">What your treasurer is asked for</div>' +
              '<ul style="margin:0 0 16px; padding-left:18px; font-size:13px; color:var(--ink-soft); line-height:1.8;">' +
                '<li>The club\'s legal name and EIN</li>' +
                '<li>The account payouts land in</li>' +
                '<li>ID for the people who own or run the club</li>' +
              '</ul>' +
              '<div style="font-size:12.5px; color:var(--ink-faint); margin-bottom:16px;">Handled by our payment partner, in their own frame. PlayFund never sees it. You can stop and come back to it.</div>' +
              '<button class="btn btn-primary" data-demo-connect style="width:100%;">Finish connecting</button>' +
            '</div>' +
          '</div>';
        setTimeout(function () {
          var b = el.querySelector('[data-demo-connect]');
          if (b) b.addEventListener('click', function () { if (onExit) onExit(); });
        }, 0);
        return el;
      }
    };
  }
  define('stripeConnectReady', Promise.resolve(fakeConnectInit));
  define('StripeConnect', { init: fakeConnectInit, onLoad: function () {} });

  // The promise index.html builds in <head> still exists in its own closure
  // and still rejects on its 15s timer, because connect.js can no longer
  // reach the onLoad hook it was waiting for. Nothing reads it any more, so
  // the only thing it produces is a red line in the console during a demo.
  window.addEventListener('unhandledrejection', function (e) {
    var msg = String((e.reason && e.reason.message) || e.reason || '');
    if (/Stripe Connect failed to load/.test(msg)) e.preventDefault();
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Reset: every run of the demo starts from the same place
  // ─────────────────────────────────────────────────────────────────────────
  var PARENT_ATHLETES = 'playfund_parent_athletes';

  function seededParentAthletes() {
    return ['a-marcus-bell', 'a-elena-bell'].map(function (id) {
      var a = findAthlete(id);
      if (!a) return null;
      return {
        id: 'local-' + id,
        supabaseId: a.id,
        name: a.name,
        clubId: club.id,
        clubCode: club.code,
        teamId: a.team_id,
        paymentStatus: null,
        termWeeks: null,
        history: null,
        parentEmail: a.parent_email,
        approvalStatus: 'approved'
      };
    }).filter(Boolean);
  }

  // The app's own storage keys are shadowed in memory rather than written to.
  //
  // Two reasons. A real parent who ever opens a ?demo=1 link has their own
  // athlete list in localStorage under this exact key, and seeding the demo
  // over it would delete their registrations. And a demo that leaves nothing
  // behind resets by reloading the page, which is the one recovery a
  // presenter can perform without thinking.
  var SHADOWED = {
    'playfund_parent_athletes': 1,
    'pf_club_session': 1,
    'pf_parent_session': 1,
    'pf_club_verify_cache': 1,
    'pf_events_session_id': 1,
    'pf_admin_token': 1
  };
  var shadow = {};
  (function shadowStorage() {
    var proto = window.Storage && window.Storage.prototype;
    if (!proto) return;
    var get = proto.getItem, set = proto.setItem, del = proto.removeItem;
    proto.getItem = function (k) {
      if (SHADOWED[k]) return Object.prototype.hasOwnProperty.call(shadow, k) ? shadow[k] : null;
      return get.call(this, k);
    };
    proto.setItem = function (k, v) {
      if (SHADOWED[k]) { shadow[k] = String(v); return; }
      return set.call(this, k, v);
    };
    proto.removeItem = function (k) {
      if (SHADOWED[k]) { delete shadow[k]; return; }
      return del.call(this, k);
    };
  })();
  shadow[PARENT_ATHLETES] = JSON.stringify(seededParentAthletes());

  // ─────────────────────────────────────────────────────────────────────────
  // Badge, so nobody ever mistakes this for the live app
  // ─────────────────────────────────────────────────────────────────────────
  var CSS =
    '.pfd-badge{position:fixed;top:10px;left:10px;z-index:2000;background:#004643;color:#fff;' +
      'font:700 10.5px/1 Inter,sans-serif;letter-spacing:.08em;padding:6px 9px;border-radius:6px;' +
      'text-transform:uppercase;pointer-events:none;opacity:.85}' +
    // On a phone the corner badge sat on the back arrow and the wordmark, so
    // there it is a thin strip across the very top instead.
    '@media (max-width:640px){.pfd-badge{top:0;left:0;right:0;border-radius:0;text-align:center;' +
      'font-size:9px;padding:3px 0;opacity:.92}}' +
    '.pfd-notice{position:fixed;left:14px;bottom:14px;z-index:2000;max-width:min(300px,calc(100vw - 28px));' +
      'background:#fff;color:#004643;border:1.5px solid #004643;border-radius:10px;padding:10px 13px;' +
      'font:600 13px/1.45 Inter,sans-serif;box-shadow:0 10px 30px rgba(0,70,67,.18);pointer-events:none}' +
    '@media (max-width:640px){.pfd-notice{left:14px;right:14px;bottom:auto;top:26px;max-width:none}}' +
    '.pfd-guide{position:fixed;right:14px;bottom:14px;z-index:2000;width:330px;max-width:calc(100vw - 28px);' +
      'background:#04302E;color:#fff;border-radius:14px;padding:16px 18px 14px;' +
      'font-family:Inter,sans-serif;box-shadow:0 18px 50px rgba(0,70,67,.28)}' +
    '.pfd-guide:not(.is-full):not(.is-min){width:300px;padding:11px 14px 12px}' +
    '.pfd-guide.is-min{width:auto;padding:9px 13px}' +
    // On a phone, a step whose subject is at the foot of the screen moves the
    // panel to the top so it does not sit on it.
    '@media (max-width:640px){.pfd-guide.is-top{bottom:auto;top:30px}}' +
    '.pfd-top{display:flex;align-items:center;justify-content:space-between;margin-bottom:7px}' +
    '.pfd-step{font:700 10.5px/1 Inter,sans-serif;letter-spacing:.08em;color:#8FD3B6;text-transform:uppercase}' +
    '.pfd-nav{display:flex;gap:6px}' +
    '.pfd-nav button{width:30px;height:26px;border:1px solid rgba(255,255,255,.28);border-radius:7px;background:transparent;' +
      'color:#fff;font:700 14px/1 Inter,sans-serif;cursor:pointer;padding:0}' +
    '.pfd-nav button:disabled{opacity:.3;cursor:default}' +
    '.pfd-menu{max-height:66vh;overflow:auto;margin:0 -4px 9px;padding:6px 0;' +
      'border-top:1px solid rgba(255,255,255,.14);border-bottom:1px solid rgba(255,255,255,.14)}' +
    '.pfd-menu button{display:block;width:100%;text-align:left;border:0;border-radius:7px;background:transparent;' +
      'color:#fff;font:500 13px/1.3 Inter,sans-serif;padding:7px 8px;cursor:pointer}' +
    '.pfd-menu button:hover,.pfd-menu button.is-on{background:rgba(255,255,255,.13)}' +
    '.pfd-say{font-size:14.5px;font-weight:700;line-height:1.4}' +
    '.pfd-guide.is-full .pfd-say{line-height:1.45;margin-bottom:8px}' +
    '.pfd-guide.is-full .pfd-top{margin-bottom:9px}' +
    '.pfd-note{font-size:12.5px;line-height:1.55;color:rgba(255,255,255,.66)}' +
    '.pfd-do{font-size:12px;line-height:1.5;color:#8FD3B6;margin-top:10px}' +
    '.pfd-keys{font-size:10.5px;color:rgba(255,255,255,.42);margin-top:12px;border-top:1px solid rgba(255,255,255,.12);padding-top:9px}' +
    '.pfd-bar{height:3px;background:rgba(255,255,255,.14);border-radius:2px;margin-top:11px;overflow:hidden}' +
    '.pfd-bar i{display:block;height:100%;background:#5BA888;transition:width .3s ease}' +
    '.pfd-ring{outline:3px solid #5BA888;outline-offset:3px;border-radius:10px;transition:outline-color .2s}' +
    // The stand-in for a family's inbox. It sits over the app and under the
    // guide panel, and nothing in the email can be clicked.
    '.pfd-mail-back{position:fixed;top:0;right:0;bottom:0;left:0;z-index:1900;background:rgba(4,48,46,.5);overflow:auto;' +
      'padding:44px 12px 130px;-webkit-overflow-scrolling:touch}' +
    // On a phone the "no email was sent" notice is at the top, so the card
    // starts below it.
    '@media (max-width:640px){.pfd-mail-back{padding-top:96px}}' +
    '.pfd-mail{max-width:600px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden;' +
      'box-shadow:0 18px 50px rgba(0,70,67,.28);font-family:Inter,sans-serif}' +
    '.pfd-mail-bar{display:flex;justify-content:space-between;gap:12px;background:#F4F7F6;padding:10px 14px;' +
      'font:700 11.5px/1.3 Inter,sans-serif;letter-spacing:.03em;color:#6B7280;text-transform:uppercase}' +
    '.pfd-mail-bar b{color:#5BA888;text-align:right}' +
    '.pfd-mail-head{padding:12px 14px;border-bottom:1px solid #E5E7EB;font-size:12.5px;line-height:1.7;color:#6B7280;' +
      'overflow-wrap:anywhere}' +
    '.pfd-mail-head b{color:#004643}' +
    '.pfd-mail-subject{font-size:15px;font-weight:700;color:#004643;line-height:1.4;margin-bottom:4px}' +
    '.pfd-mail-body{pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif}' +
    '.pfd-mail-body table{max-width:100%}' +
    '.pfd-mail-body table[width="520"]{width:100%;max-width:520px}';

  function injectCSS() {
    var s = document.createElement('style');
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  // The app's own screens say an email went out, because in the real product
  // one does. In the demo none does, and someone clicking through alone should
  // not be left waiting for it. These are the calls that would have sent one.
  var SENDS_EMAIL = /^\/(auth\/forgot-password|club\/register|club\/[^/]+\/send-payment-links|athlete\/[^/]+\/notify-club|remind|scholarship\/apply|invite|contact|parent-request)$/;
  var noticeEl = null, noticeTimer = null;
  function notice(text) {
    if (!cfg.showChrome || !document.body) return;
    if (!noticeEl) {
      noticeEl = document.createElement('div');
      noticeEl.className = 'pfd-notice';
      noticeEl.setAttribute('role', 'status');
    }
    noticeEl.textContent = text;
    document.body.appendChild(noticeEl);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(function () {
      if (noticeEl.parentNode) noticeEl.parentNode.removeChild(noticeEl);
    }, 9000);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Guide panel
  //
  // Each step has one line that makes its point. `go` performs the step, so
  // the whole demo can be driven with the → key; and if the screen is clicked
  // by hand instead, the observer below notices the screen it produced and
  // moves the panel along.
  // ─────────────────────────────────────────────────────────────────────────
  function payout() {
    return Math.round(stats().fronted_cents / 100);
  }

  // Opens the screen a family reaches from their emailed link.
  //
  // The club has to be in the app's own clubCache first: getAthleteClubTeam
  // resolves an athlete's club and team through that cache and nothing else,
  // so entering the parent flow cold — a ?screen= link, or the decline step
  // before anyone has signed in as the club — throws on an undefined club.
  function parentLink(athleteId, then) {
    var a = findAthlete(athleteId);
    if (!a) return Promise.resolve();
    return window.fetchClub(club.code).then(function () {
      var list = JSON.parse(localStorage.getItem(PARENT_ATHLETES) || '[]');
      window.state.athletes = list;
      var local = list.filter(function (x) { return x.supabaseId === athleteId; })[0];
      if (!local) return;
      window.state.activeAthleteId = local.id;
      window.state.parentClub = authorizedClub();
      window.state.parentTeam = teamOf(a);
      window.openAthleteDetail(local.id);
      if (typeof then === 'function') then();
    });
  }

  // Waits for the element rather than assuming it is there. The step before
  // this one often opens a screen that is still resolving a (stubbed) network
  // call, so a presenter pressing → twice in quick succession would otherwise
  // find nothing to click and the demo would silently stall.
  function clickIn(selector, tries) {
    var left = tries == null ? 20 : tries;
    var el = document.querySelector(selector);
    if (el) { el.click(); return; }
    if (left > 0) setTimeout(function () { clickIn(selector, left - 1); }, 120);
  }

  function onPlan(athleteId) {
    var a = findAthlete(athleteId);
    return !!a && !!a.plan && a.plan.status !== 'pending';
  }

  // Opens a family's plan as it stands once the first payment is made. If
  // nobody has paid it on the stand-in sheet, the fixture records the first
  // payment the way that sheet does. The app then asks for the athlete's
  // status, as it does whenever a parent comes back, and opens its own plan
  // screen.
  function planAfterFirstPayment(athleteId) {
    var a = findAthlete(athleteId);
    if (!a) return Promise.resolve();
    if (!onPlan(athleteId)) {
      if (a.payment_status !== 'unpaid') return Promise.resolve();
      startPlan(a);
    }
    return window.fetchClub(club.code).then(function () {
      var list = JSON.parse(localStorage.getItem(PARENT_ATHLETES) || '[]');
      window.state.athletes = list;
      window.state.parentClub = authorizedClub();
      window.state.parentTeam = teamOf(a);
      return window.syncPaymentStatuses(list).then(function () {
        var local = list.filter(function (x) { return x.supabaseId === athleteId; })[0];
        if (local) window.openAthleteDetail(local.id);
      });
    });
  }

  // The roster has no id on a row, so the row is found by the athlete's name.
  function rosterRow(name) {
    var rows = document.querySelectorAll('#rosterList .roster-row');
    for (var i = 0; i < rows.length; i++) {
      var n = rows[i].querySelector('.roster-name');
      if (n && n.textContent === name) return rows[i];
    }
    return null;
  }

  // ── The set-up steps ────────────────────────────────────────────────────
  // Each one can be reached cold, by a number key or the back arrow, so each
  // puts the new club in the state its screen needs before opening it.
  function setupStage(level) {
    stage = 'new';
    setup.bank = level >= 1;
    setup.team = level >= 2;
    setup.athlete = level >= 3;
    setup.mates = level >= 3 ? setupMates().map(function (a) { return a.id; }) : [];
  }
  function seasonStage() { stage = 'season'; }
  // Signs the club in the way the deep links do, and hands the app the club
  // as the Worker would send it now.
  function asClub() {
    try { sessionStorage.setItem('pf_club_session', JSON.stringify(session())); } catch (e) {}
    window.state.club = authorizedClub();
    return window.state.club;
  }
  function isOpen(name) {
    var el = document.getElementById('screen-' + name);
    return !!el && el.classList.contains('active');
  }
  function setValue(id, value) {
    var el = document.getElementById(id);
    if (el) el.value = value == null ? '' : String(value);
    return el;
  }

  var STATES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
    CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
    IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
    MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
    NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
    NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
    RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
    VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming' };
  // The demo club's place as the form's two fields: a town and a state. A
  // place given as a state alone fills the state and leaves the town empty.
  function placeParts() {
    var parts = cfg.city.split(',');
    var town = parts[0].trim();
    var st = (parts[1] || '').trim();
    var names = Object.keys(STATES).map(function (k) { return STATES[k]; });
    if (!st && names.indexOf(town) !== -1) return { town: '', state: town };
    return { town: town, state: STATES[st.toUpperCase()] || (names.indexOf(st) !== -1 ? st : '') };
  }
  // The registration form, filled in with the demo club's own details.
  function fillRegistration() {
    if (!isOpen('club-register-1')) window.showScreen('club-register-1', true);
    var place = placeParts();
    var sportEl = document.getElementById('reg1Sport');
    setValue('reg1ClubName', cfg.clubName);
    if (sportEl) {
      sportEl.value = cfg.sport;
      if (sportEl.value !== cfg.sport) sportEl.value = 'Other';
    }
    setValue('reg1City', place.town);
    setValue('reg1State', place.state);
    setValue('reg1SeasonStart', SEASON.start);
    setValue('reg1SeasonEnd', SEASON.end);
    setValue('reg1Athletes', athletes.length);
    setValue('regDues', cfg.dues.toLocaleString('en-US'));
    setValue('reg1Name', cfg.adminName);
    setValue('reg1Email', cfg.adminEmail);
    var err = document.getElementById('reg1Error');
    if (err) err.textContent = '';
    window.updateRegEstimate();
  }
  // The add-team form, filled in with the fixture's own team: its name, its
  // dates and the lines its dues are made of.
  function fillTeam() {
    if (!isOpen('add-team')) {
      setupStage(1);
      asClub();
      window.showAddTeamScreen();
    }
    var t = teams[SETUP_TEAM];
    setValue('addTeamName', t.name);
    setValue('addTeamAge', t.age_group);
    setValue('addTeamStart', t.season_start);
    setValue('addTeamEnd', t.season_end);
    window.syncAddTeamDeadline();
    setValue('addTeamDue', t.dues_due_date);
    window.addTeamFees = t.fees.map(function (f) { return { label: f.label, amount: f.amount }; });
    window.renderAddTeamFees();
  }
  function fillAthlete() {
    var a = findAthlete(SETUP_ATHLETE);
    window.showAddAthleteScreen();
    setValue('addAthleteAdminName', a ? a.name : '');
    setValue('addAthleteAdminEmail', a ? a.parent_email : '');
  }
  // The same screen with a roster pasted in as a sheet's rows, and checked.
  function pasteRoster() {
    var first = findAthlete(SETUP_ATHLETE);
    var rows = (first ? [first] : []).concat(setupMates());
    window.showAddAthleteScreen();
    setValue('rosterImportText', ['Athlete\tParent email'].concat(rows.map(function (a) {
      return a.name + '\t' + mateEmail(a);
    })).join('\n'));
    window.checkRosterImport();
  }
  function rosterIsChecked() {
    var btn = document.getElementById('rosterImportAddBtn');
    return isOpen('add-athlete-admin') && !!btn && btn.style.display !== 'none' && !btn.disabled;
  }
  function newClubOverview(level) {
    setupStage(level);
    asClub();
    window.openClubOverview();
  }
  function askIsOpen() {
    var back = document.getElementById('askBackdrop');
    return !!back && back.classList.contains('open');
  }

  // Puts a family back to "has not paid yet", in the fixture and in what the
  // family's own browser remembers, so a step reached by the back arrow
  // shows the same thing it showed going forwards.
  function unpay(athleteId) {
    var a = findAthlete(athleteId);
    if (!a || a.payment_status === 'unpaid') return;
    a.payment_status = 'unpaid';
    a.payment_method = null;
    a.payments = [];
    a.plan = null;
    try {
      var fresh = seededParentAthletes().filter(function (x) { return x.supabaseId === athleteId; })[0];
      var list = JSON.parse(localStorage.getItem(PARENT_ATHLETES) || '[]').map(function (x) {
        return x.supabaseId === athleteId && fresh ? fresh : x;
      });
      localStorage.setItem(PARENT_ATHLETES, JSON.stringify(list));
    } catch (e) {}
  }
  // The family's steps: the full club, and a family that has not paid.
  function familyLink(then) {
    seasonStage();
    unpay('a-marcus-bell');
    return parentLink('a-marcus-bell', then);
  }
  // The family's confirmation screen, reached without the payment sheet.
  function familyPaid(then) {
    seasonStage();
    unpay('a-marcus-bell');
    return parentLink('a-marcus-bell', function () {
      var a = findAthlete('a-marcus-bell');
      markPaid(a, 'bnpl');
      window.recordAthletePayment('bnpl', null, a.payments[0]);
      window.showScreen('confirm-terms', true);
      if (typeof then === 'function') then();
    });
  }
  function payButton() {
    return isOpen('embedded-checkout') ? document.querySelector('[data-demo-pay]:not([disabled])') : null;
  }

  // An athlete a parent added themselves, waiting for the club. The same one
  // &pending=1 adds at the start.
  function addPendingAthlete() {
    if (findAthlete('a-pending-1')) return;
    var p = addAthlete('Tyler Nash', 1, 'unpaid', null, 'a-pending-1', 'nash.family@example.com');
    p.approval_status = 'pending';
  }

  // Takes that athlete away again, unless the demo was opened with
  // &pending=1. Says whether there was one to take away.
  function dropPendingAthlete() {
    if (cfg.pending) return false;
    for (var i = 0; i < athletes.length; i++) {
      if (athletes[i].id === 'a-pending-1') { athletes.splice(i, 1); return true; }
    }
    return false;
  }

  // ── The email preview ───────────────────────────────────────────────────
  // A stand-in for a family's inbox, holding the Worker's own email with
  // this demo's club and dues in it. Nothing in it can be clicked: the
  // links are taken off, because in the real email they open the real app.
  var mailEl = null;
  function escapeText(t) {
    return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  // A quarter of the dues, written the way the Worker writes it.
  function quarterText() {
    var q = Math.round(cfg.dues * 100 / 4) / 100;
    return '$' + q.toLocaleString('en-US', { minimumFractionDigits: q % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }
  // The email's one fee row, once for each line of this club's dues.
  function feeRows(html) {
    var parts = html.split('PFDEMOFEELABEL');
    if (parts.length !== 2) return html;
    var from = parts[0].lastIndexOf('<tr>');
    var to = parts[1].indexOf('</tr>');
    if (from === -1 || to === -1) return html;
    var before = parts[0].slice(from), after = parts[1].slice(0, to + 5);
    return parts[0].slice(0, from) + fees.map(function (f) {
      return before + escapeText(f.label) + after.replace('$8,888,888', '$' + f.amount.toLocaleString('en-US'));
    }).join('') + parts[1].slice(to + 5);
  }
  function fillMarks(text, asHtml) {
    return (asHtml ? feeRows(String(text)) : String(text))
      .split('PFDEMOCLUBNAME').join(asHtml ? escapeText(cfg.clubName) : cfg.clubName)
      .split('PFDEMOCODE').join(cfg.code)
      .split('$8,888,888').join('$' + cfg.dues.toLocaleString('en-US'))
      .split('$2,222,222').join(quarterText());
  }
  function hideEmail() {
    if (mailEl && mailEl.parentNode) mailEl.parentNode.removeChild(mailEl);
    mailEl = null;
  }
  function showEmail(which) {
    var mail = DEMO_EMAILS[which];
    hideEmail();
    if (!mail || !cfg.showChrome) return;
    var body = String(mail.html).replace(/^[\s\S]*?<body[^>]*>/i, '').replace(/<\/body>[\s\S]*$/i, '');
    mailEl = document.createElement('div');
    mailEl.className = 'pfd-mail-back';
    mailEl.innerHTML =
      '<div class="pfd-mail" role="img">' +
        '<div class="pfd-mail-bar"><span>Stand-in for a family\u2019s inbox</span><b>No email is sent</b></div>' +
        '<div class="pfd-mail-head"><div class="pfd-mail-subject"></div>' +
          '<div><b>From</b> <span data-pfd-from></span></div><div><b>To</b> <span data-pfd-to></span></div></div>' +
        '<div class="pfd-mail-body"></div>' +
      '</div>';
    mailEl.querySelector('.pfd-mail-subject').textContent = fillMarks(mail.subject);
    mailEl.querySelector('[data-pfd-from]').textContent = fillMarks(mail.from);
    mailEl.querySelector('[data-pfd-to]').textContent = mail.to;
    mailEl.querySelector('.pfd-mail').setAttribute('aria-label', 'The email a family gets: ' + fillMarks(mail.subject));
    var bodyEl = mailEl.querySelector('.pfd-mail-body');
    bodyEl.innerHTML = fillMarks(body, true);
    Array.prototype.forEach.call(bodyEl.querySelectorAll('a'), function (a) { a.removeAttribute('href'); });
    document.body.appendChild(mailEl);
  }

  // Every line below is on the shared screen, in a recording and in the
  // one-file build, so a club reads all of it. Nothing here is a note to the
  // presenter. `say` is the point of the step, `note` one supporting line,
  // and `doing` names what is on screen. Anything about fees, payout,
  // installments, credit or risk is the approved wording and no more.
  var steps = [
    // ── A. The club sets itself up ────────────────────────────────────────
    {
      screen: 'club-register-1',
      section: 'Club set-up',
      say: 'Set-up starts with one short form about your season.',
      note: 'No account and no card are needed to start.',
      doing: 'The club registration form, filled in for ' + cfg.clubName + '.',
      go: function () {
        setupStage(0);
        fillRegistration();
        window.scrollTo(0, 0);
      }
    },
    {
      screen: 'club-register-1',
      say: 'The season’s dues show before any bank details are asked for.',
      note: 'Athletes times dues. A ballpark is enough here.',
      doing: 'The “Season dues to collect” figure on the form.',
      go: function () {
        setupStage(0);
        fillRegistration();
      },
      ring: function () {
        var el = document.getElementById('regEstTotal');
        return el ? el.parentNode : null;
      }
    },
    {
      screen: 'club-register-4',
      say: 'The club gets an email link to finish setting up.',
      note: 'The screen lists what happens next.',
      doing: 'The screen a club sees after it registers.',
      go: function () {
        setupStage(0);
        if (!isOpen('club-register-1') || !document.getElementById('reg1ClubName').value) fillRegistration();
        window.regSubmitForm();
      }
    },
    {
      screen: 'set-password',
      say: 'The link opens this screen, where the club sets a password.',
      note: '',
      doing: 'The set password screen.',
      go: function () {
        setupStage(0);
        window.showScreen('set-password', true);
        setValue('setPasswordEmail', cfg.adminEmail);
        setValue('newPasswordInput', 'demo-password');
        setValue('confirmPasswordInput', 'demo-password');
      }
    },
    {
      screen: 'club-select',
      say: 'Then the treasurer signs in.',
      note: 'Built for a volunteer treasurer, not a finance team.',
      doing: 'The club sign-in screen, filled in for ' + cfg.clubName + '.',
      go: function () {
        setupStage(0);
        try { sessionStorage.removeItem('pf_club_session'); } catch (e) {}
        window.enterClubMode();
        setTimeout(function () {
          setValue('clubEmailInput', cfg.adminEmail);
          setValue('clubPasswordInput', 'demo-password');
        }, 60);
      }
    },
    {
      screen: 'club-overview',
      section: 'Bank connection',
      say: 'A new club’s dashboard asks for one thing first: its bank.',
      note: 'That is where the club’s payouts land.',
      doing: 'The dashboard of a club that has just registered.',
      go: function () {
        setupStage(0);
        if (isOpen('club-select') && document.getElementById('clubEmailInput').value) window.submitClubLogin();
        else newClubOverview(0);
      },
      ring: '#stripeConnectBanner'
    },
    {
      screen: 'club-stripe-onboarding',
      say: 'Bank details go to our payment partner, never to PlayFund.',
      note: 'The club can stop and come back to this step.',
      doing: 'A stand-in for the bank connection. Nothing is collected.',
      go: function () {
        setupStage(0);
        asClub();
        window.startStripeOnboarding();
      }
    },
    {
      screen: 'club-overview',
      say: 'With the bank connected, the club is ready to accept payments.',
      note: 'Next it adds a team and its athletes.',
      doing: 'The dashboard once the bank is connected.',
      go: function () { newClubOverview(1); },
      ring: '#stripeConnectBanner'
    },
    // ── B. A team, and what its dues consist of ───────────────────────────
    {
      screen: 'add-team',
      section: 'Team and dues',
      say: 'Next the club adds a team, its season dates and its deadline.',
      note: 'Payment reminders to families are scheduled from the deadline.',
      doing: 'The add team form, filled in for 14U Select.',
      go: function () {
        fillTeam();
        window.scrollTo(0, 0);
      }
    },
    {
      screen: 'add-team',
      say: 'The club lists what the dues consist of, line by line.',
      note: 'Families see these same lines before they pay.',
      doing: 'The fee breakdown on the add team form.',
      go: function () { fillTeam(); },
      ring: '#addTeamFeeList'
    },
    // ── C. The roster ─────────────────────────────────────────────────────
    {
      screen: 'add-athlete-admin',
      section: 'Roster',
      say: 'Add athletes one at a time, each with a parent email.',
      note: '',
      doing: 'The add athlete form, filled in for Marcus Bell.',
      go: function () {
        setupStage(2);
        var c = asClub();
        window.state.team = c.teams[0];
        fillAthlete();
        window.scrollTo(0, 0);
      }
    },
    {
      screen: 'add-athlete-admin',
      core: true,
      say: 'Or paste the whole roster, or choose a file.',
      note: 'Or email your roster to admin@playfundai.com and we add it for you.',
      doing: 'A roster pasted from a sheet, checked before anyone is added.',
      go: function () {
        setupStage(2);
        var c = asClub();
        window.state.team = c.teams[0];
        pasteRoster();
      },
      ring: '#rosterImportPreview'
    },
    {
      screen: 'roster',
      core: true,
      say: 'The athletes are on the roster, and each family is emailed its link.',
      note: 'The club checks the roster once. PlayFund sends the links.',
      doing: 'The new team’s roster, with its first athletes.',
      go: function () {
        if (rosterIsChecked() && stage === 'new' && !setup.athlete) {
          window.submitRosterImport();
          return;
        }
        setupStage(3);
        var c = asClub();
        window.state.team = c.teams[0];
        window.openRoster();
      },
      ring: function () { return rosterRow('Marcus Bell'); }
    },
    // ── D. The email a family gets ────────────────────────────────────────
    // A family is emailed its link when its athlete goes on the roster, so
    // there is no separate step for the club to send anything.
    {
      screen: 'roster',
      core: true,
      section: 'Email to families',
      say: 'This is the email each family gets.',
      note: 'The real email, shown with a made-up family. The demo sends nothing.',
      doing: 'A stand-in for a family’s inbox, with the payment link email.',
      go: function () {
        if (!isOpen('roster') || stage !== 'new') {
          setupStage(3);
          var c = asClub();
          window.state.team = c.teams[0];
          window.openRoster();
        }
        showEmail('paymentLink');
      }
    },
    // ── F. The family pays ────────────────────────────────────────────────
    {
      screen: 'athlete-detail',
      core: true,
      section: 'Family payment screen',
      say: 'The link opens the family’s payment screen. Parents need no account.',
      note: '',
      doing: 'Marcus Bell’s link, as the family opens it.',
      go: function () { familyLink(); }
    },
    {
      screen: 'athlete-detail',
      say: 'The family sees what the dues cover, line by line.',
      note: 'That comes before the choice of how to pay.',
      doing: 'The “What this covers” panel.',
      go: function () { if (!isOpen('athlete-detail') || stage !== 'season') familyLink(); },
      ring: '#breakdownPanel'
    },
    {
      screen: 'athlete-detail',
      core: true,
      section: 'Cash back',
      say: 'Families earn 1% cash back on eligible youth sports registration payments.',
      note: 'Up to $10 per family, however they pay. The amount shows under the price.',
      doing: 'The PlayFund Cash line under the price.',
      go: function () { if (!isOpen('athlete-detail') || stage !== 'season') familyLink(); },
      ring: '#parentCashback'
    },
    {
      screen: 'combined-plan',
      section: 'Two children',
      say: 'A family with two children sees both in one place.',
      note: 'They can pay for both together, in one payment.',
      doing: 'The Bell family’s two athletes.',
      go: function () {
        unpay('a-elena-bell');
        familyLink(function () { window.openCombinedPlan(); });
      }
    },
    {
      screen: 'embedded-checkout',
      core: true,
      section: 'Ways to pay',
      say: 'Families can pay in full or in installments.',
      note: 'Commonly 4 interest-free payments, if approved. Installments are subject to approval by our payment partner.',
      doing: 'A stand-in for the payment sheet. No card is charged.',
      go: function () {
        familyLink(function () { window.openStripeCheckout('bnpl'); });
      }
    },
    {
      screen: 'confirm-terms',
      core: true,
      say: 'The club gets its money up front.',
      note: 'Our payment partner runs the installments and sends the reminders, so the club is not chasing payments.',
      doing: 'The family’s confirmation screen.',
      go: function () {
        if (payButton()) payButton().click();
        else familyPaid();
      }
    },
    {
      screen: 'payment-history',
      say: 'The family can look up its payments at any time.',
      note: '',
      doing: 'Marcus Bell’s payment history.',
      go: function () {
        if (isOpen('confirm-terms')) window.openPaymentHistory();
        else familyPaid(function () { window.openPaymentHistory(); });
      }
    },
    // ── The club, mid-season ──────────────────────────────────────────────
    {
      screen: 'club-overview',
      core: true,
      section: 'Club payout',
      say: 'Mid-season, one number first: the club’s payout.',
      note: 'Under it, how many athletes are funded and the season’s dues. Funded means the club has its money for that athlete.',
      doing: 'The same club’s dashboard, part of the way through its season.',
      go: function () {
        seasonStage();
        dropPendingAthlete();
        asClub();
        window.openClubOverview();
      }
    },
    {
      screen: 'club-overview',
      core: true,
      section: 'Who has paid',
      say: 'Then who has paid and who has not.',
      note: 'Three rows: funded, still deciding, and needs another option.',
      doing: 'The three rows under the payout.',
      go: function () {
        if (!dropPendingAthlete() && isOpen('club-overview') && stage === 'season') return;
        seasonStage();
        asClub();
        window.openClubOverview();
      },
      ring: '.status-buckets'
    },
    {
      screen: 'club-overview',
      section: 'Founding Club Bonus',
      say: 'Founding clubs get a bonus at the start of their first season.',
      note: 'The bonus is up to $750.',
      doing: 'The Founding Club Bonus line under the payout.',
      go: function () {
        if (!dropPendingAthlete() && isOpen('club-overview') && stage === 'season') return;
        seasonStage();
        asClub();
        window.openClubOverview();
      },
      ring: '#overviewCashbackNote'
    },
    {
      screen: 'club-overview',
      section: 'Parent adds a child',
      say: 'A parent can add their own child. The club approves first.',
      note: 'No payment can be collected until the club confirms the athlete is on the roster.',
      doing: 'An athlete a parent added, waiting for the club.',
      go: function () {
        seasonStage();
        addPendingAthlete();
        asClub();
        window.openClubOverview();
      },
      ring: '#pendingApprovalOverviewBanner'
    },
    {
      screen: 'roster',
      core: true,
      section: 'Team roster and reminders',
      say: 'Each team has a roster with every athlete’s payment status.',
      note: '',
      doing: 'The 14U Select roster.',
      go: function () {
        seasonStage();
        var c = asClub();
        window.state.team = c.teams[1];
        window.openRoster();
        window.scrollTo(0, 0);
      }
    },
    {
      screen: 'roster',
      say: 'One button emails a reminder to this team\u2019s unpaid families.',
      note: '',
      doing: 'The reminder button on the roster.',
      go: function () {
        if (isOpen('roster') && stage === 'season') return;
        seasonStage();
        var c = asClub();
        window.state.team = c.teams[1];
        window.openRoster();
      },
      ring: '#rosterRemindBtn'
    },
    {
      screen: 'invite-admin',
      section: 'Coaches',
      say: 'The club can invite a coach to look after one team.',
      note: 'The coach gets an email to set a password, and sees that team’s roster.',
      doing: 'The invite form, reached from a team’s roster.',
      go: function () {
        seasonStage();
        var c = asClub();
        window.showInviteAdminScreen();
        setValue('inviteAdminName', 'Coach Williams');
        setValue('inviteAdminEmail', 'coach@example.com');
        setValue('inviteAdminTeam', c.teams[1].id);
      }
    },
    // ── A family that is not approved, and the club's plan ────────────────
    {
      screen: 'decline',
      section: 'Not approved: 4-payment plan',
      say: 'If a family is not approved, they still have options.',
      note: 'They can pay in 4 payments on the club\u2019s plan, pay in full, or pay the club directly.',
      doing: 'What a family sees when it is not approved.',
      go: function () {
        seasonStage();
        unpay('a-elena-bell');
        parentLink('a-elena-bell', function () { window.showDeclineScreen(); });
      }
    },
    {
      screen: 'plan-terms',
      say: 'The family can choose the club\u2019s 4-payment plan.',
      note: 'Four payments two weeks apart, the first at registration. No fees or interest to the parent, and a reminder before each payment.',
      doing: 'The plan agreement, with its four dates.',
      go: function () {
        seasonStage();
        unpay('a-elena-bell');
        parentLink('a-elena-bell', function () {
          window.showDeclineScreen();
          window.openPlanTerms();
        });
      }
    },
    {
      screen: 'plan-view',
      say: 'After the first payment: one paid, three scheduled.',
      note: 'The family sees its plan. A reminder goes out before each payment.',
      doing: 'Elena Bell\u2019s plan, as the family sees it once the first payment is made.',
      go: function () {
        seasonStage();
        planAfterFirstPayment('a-elena-bell');
      }
    },
    {
      screen: 'roster',
      say: 'The club is paid its full share when the first payment is made.',
      note: 'PlayFund collects the other three payments. A missed one is not the club\u2019s to chase.',
      doing: 'Elena Bell\u2019s row on the team roster.',
      go: function () {
        var a = findAthlete('a-elena-bell');
        if (!a) return;
        seasonStage();
        var c = asClub();
        window.state.team = c.teams.filter(function (t) { return t.id === a.team_id; })[0];
        window.openRoster();
      },
      ring: function () { return rosterRow('Elena Bell'); }
    },
    {
      screen: 'faq',
      section: 'FAQ',
      say: 'The app’s FAQ answers the questions families and clubs ask.',
      note: '',
      doing: 'The “How it works” screen.',
      go: function () { window.showScreen('faq'); window.scrollTo(0, 0); }
    }
  ];
  // A step belongs to the section named on it, or on the nearest step before
  // it. The section guide lists where each section starts in this build, so
  // a short build lists only the sections it still has.
  var inSection = '';
  steps.forEach(function (s) { if (s.section) inSection = s.section; else s.section = inSection; });
  if (cfg.short) steps = steps.filter(function (s) { return s.core === true; });
  var sections = [];
  steps.forEach(function (s, i) {
    if (!sections.length || sections[sections.length - 1].title !== s.section) sections.push({ title: s.section, at: i });
  });

  var idx = -1;
  var guideEl = null;
  var ringEl = null;
  var minimised = false;
  var menuOpen = false;
  var full = cfg.guideFull;

  function clearRing() {
    if (ringEl) ringEl.classList.remove('pfd-ring');
    ringEl = null;
  }

  // The panel is compact unless asked otherwise: the step number, the one
  // line that makes the step's point, and back and next. The longer lines
  // (`note`, `doing`, the progress bar and the keys) show with the I key or
  // with &guide=full.
  function render() {
    if (!guideEl) return;
    if (minimised) {
      guideEl.classList.add('is-min');
      guideEl.classList.remove('is-full');
      guideEl.innerHTML = '<div class="pfd-step" style="margin:0;">Demo guide &middot; press G</div>';
      return;
    }
    guideEl.classList.remove('is-min');
    guideEl.classList.toggle('is-full', full);
    guideEl.classList.toggle('is-top', !!steps[Math.max(0, idx)].panelTop);
    var s = steps[Math.max(0, idx)];
    var n = Math.max(0, idx) + 1;
    guideEl.innerHTML =
      '<div class="pfd-top">' +
        '<div class="pfd-step">' + (full ? 'Step ' : '') + n + ' of ' + steps.length + '</div>' +
        '<div class="pfd-nav">' +
          '<button type="button" data-pfd="menu" aria-label="Sections" aria-expanded="' + (menuOpen ? 'true' : 'false') + '">☰</button>' +
          '<button type="button" data-pfd="prev" aria-label="Back"' + (n <= 1 ? ' disabled' : '') + '>←</button>' +
          '<button type="button" data-pfd="next" aria-label="Next"' + (n >= steps.length ? ' disabled' : '') + '>→</button>' +
        '</div>' +
      '</div>' +
      '<div class="pfd-say"></div>' +
      (full
        ? '<div class="pfd-note"></div>' +
          '<div class="pfd-do"></div>' +
          '<div class="pfd-bar"><i style="width:' + Math.round(n / steps.length * 100) + '%"></i></div>' +
          '<div class="pfd-keys">→ next · ← back · S sections · R reset · G hide · I less</div>'
        : '');
    var sayEl = guideEl.querySelector('.pfd-say');
    sayEl.textContent = s.say;
    // The section guide: closed until the presenter asks for it, with the
    // button or the S key. Choosing a section goes to its first step.
    if (menuOpen) {
      var menu = document.createElement('div');
      menu.className = 'pfd-menu';
      sections.forEach(function (sec) {
        var b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('data-pfd-sec', String(sec.at));
        b.textContent = sec.title;
        if (sec.title === s.section) b.className = 'is-on';
        menu.appendChild(b);
      });
      guideEl.insertBefore(menu, sayEl);
    }
    if (!full) return;
    var noteEl = guideEl.querySelector('.pfd-note');
    noteEl.textContent = s.note || '';
    noteEl.style.display = s.note ? '' : 'none';
    guideEl.querySelector('.pfd-do').textContent = idx < 0 ? 'Press → to begin.' : s.doing;
  }

  function goTo(i) {
    if (i < 0 || i >= steps.length) return;
    idx = i;
    menuOpen = false;
    clearRing();
    var s = steps[i];
    // Whatever the last step left over the app is put away first: the email
    // preview, and a question the app is still asking (answered "Cancel").
    hideEmail();
    if (!s.keepAsk && askIsOpen()) document.getElementById('askCancel').click();
    if (typeof s.go === 'function') {
      try { s.go(); } catch (e) { console.warn('[demo] step failed:', e); }
    }
    render();
    if (s.ring) ringWhenThere(s, 8);
  }
  // The ring goes on once the element is on the page. A roster is drawn a
  // moment after its screen opens, so this looks again a few times.
  function ringWhenThere(s, left) {
    setTimeout(function () {
      if (steps[idx] !== s) return;            // the presenter has moved on
      var el = typeof s.ring === 'function' ? s.ring() : document.querySelector(s.ring);
      if (el && el.offsetParent !== null) {
        clearRing();
        ringEl = el;
        el.classList.add('pfd-ring');
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } else if (left > 0) {
        ringWhenThere(s, left - 1);
      }
    }, 320);
  }
  function next() { goTo(idx + 1); }
  function prev() { goTo(idx - 1); }

  function reset() {
    clearRing();
    window.location.reload();
  }

  function mountGuide() {
    injectCSS();
    if (cfg.showChrome) {
      var badge = document.createElement('div');
      badge.className = 'pfd-badge';
      badge.textContent = 'Demo · no live data';
      document.body.appendChild(badge);
    }
    if (!cfg.guide || !cfg.showChrome) return;
    guideEl = document.createElement('div');
    guideEl.className = 'pfd-guide';
    document.body.appendChild(guideEl);
    render();
    // Back and next on the panel itself, for a presenter with no keyboard
    // to hand. The panel is redrawn at each step, so the click is caught here.
    guideEl.addEventListener('click', function (e) {
      var sec = e.target && e.target.closest ? e.target.closest('[data-pfd-sec]') : null;
      if (sec) { goTo(parseInt(sec.getAttribute('data-pfd-sec'), 10)); return; }
      var b = e.target && e.target.closest ? e.target.closest('[data-pfd]') : null;
      if (!b || b.disabled) return;
      var what = b.getAttribute('data-pfd');
      if (what === 'menu') { menuOpen = !menuOpen; render(); }
      else if (what === 'next') next();
      else prev();
    });

    document.addEventListener('keydown', function (e) {
      var tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      // Space and Enter press a focused button or link, and that is left to
      // them. Enter is not a guide key at all.
      var onControl = !!(e.target && e.target.closest && e.target.closest('button, a, summary, [role="button"], [onclick]'));
      if (e.key === 'ArrowRight' || (e.key === ' ' && !onControl)) { e.preventDefault(); next(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); prev(); }
      else if (e.key === 'r' || e.key === 'R') { reset(); }
      else if (e.key === 'g' || e.key === 'G') { minimised = !minimised; menuOpen = false; render(); }
      else if (e.key === 's' || e.key === 'S') { menuOpen = !menuOpen; minimised = false; render(); }
      else if (e.key === 'Escape' && menuOpen) { menuOpen = false; render(); }
      else if (e.key === 'i' || e.key === 'I') { full = !full; minimised = false; render(); }
      else if (/^[1-9]$/.test(e.key)) { goTo(parseInt(e.key, 10) - 1); }
    });

    // If the presenter clicks the screen themselves rather than pressing →,
    // keep the guide in step with where they actually are.
    var obs = new MutationObserver(function () {
      var active = document.querySelector('.screen.active');
      if (!active) return;
      var name = active.id.replace('screen-', '');
      if (idx + 1 < steps.length && steps[idx + 1].screen === name && steps[idx + 1].screen !== (steps[idx] || {}).screen) {
        idx = idx + 1;
        render();
      }
    });
    document.querySelectorAll('.screen').forEach(function (el) {
      obs.observe(el, { attributes: true, attributeFilter: ['class'] });
    });

    if (cfg.auto) {
      var tick = setInterval(function () {
        if (idx + 1 >= steps.length) { clearInterval(tick); return; }
        next();
      }, cfg.hold);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Entry
  //
  // Runs after the app's own load handler, so it has the last word on which
  // screen the demo opens on.
  // ─────────────────────────────────────────────────────────────────────────
  // Screenshot mode. The phone card is normally at least a viewport tall, so
  // a capture of a short screen is mostly empty background and a capture of a
  // long one is cut off. Here the card is exactly as tall as its content, and
  // the page reports that height in the title — which is how demo/capture.mjs
  // learns what window size to ask Chrome for, without a headless driver.
  function shotMode() {
    var s = document.createElement('style');
    s.textContent =
      '#app{min-height:0 !important;border-radius:22px !important;opacity:1 !important}' +
      'body{padding:26px 22px !important;align-items:flex-start !important;background:#E8EEEE !important}' +
      '#splash{display:none !important}' +
      // Nothing may be mid-flight when the shutter opens.
      //
      // The app fades its header in and rises each screen from opacity 0.
      // Those are compositor-driven, and a headless Chrome running with
      // --disable-gpu does not always tick them: the transition sits at its
      // start value for the whole life of the page. An `opacity: 1
      // !important` does not rescue it either, because the running
      // transition is what getComputedStyle reports.
      //
      // The symptom was a phone with an empty header, no wordmark and no
      // back arrow, which reads as a broken export rather than a timing
      // problem. Turning transitions and animations off removes the
      // mechanism rather than fighting its result.
      '*,*::before,*::after{transition:none !important;animation:none !important}' +
      '#header{opacity:1 !important;transform:none !important}' +
      '.screen{overflow:visible !important;opacity:1 !important}' +
      '.footer-spacer{flex:0 0 18px !important}' +
      // Nothing is painted until the page says it is ready. The screenshot
      // pass runs no JavaScript of its own, so this is the only way to stop
      // it photographing a half-painted frame, which is what produced a
      // header with no wordmark and no back arrow.
      'html{visibility:hidden}html.pfd-shot-ready{visibility:visible}';
    document.head.appendChild(s);

    function report() {
      // The card, not the body: body keeps a 100vh floor, so measuring it
      // reports the window rather than the content and leaves a band of
      // empty background under every short screen.
      var app = document.getElementById('app');
      var h = app ? app.getBoundingClientRect().height : document.body.scrollHeight;
      document.title = 'shot:' + Math.ceil(h + 52);
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          document.documentElement.classList.add('pfd-shot-ready');
        });
      });
    }

    // Wait for Anton and Inter before reporting a height or being
    // photographed. A webfont in its block period paints nothing at all, and
    // a capture that lands there comes out with an empty header and a height
    // measured from text that was not there. Intermittent, and it only shows
    // up on a cold profile, which is every run of demo/capture.mjs.
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () { setTimeout(report, 500); });
      setTimeout(report, 4000);                 // fonts blocked entirely
    } else {
      setTimeout(report, 2000);
    }
  }

  window.addEventListener('load', function () {
    document.title = 'PlayFund \u00b7 demo';
    setTimeout(function () {
      mountGuide();
      if (cfg.shot) setTimeout(shotMode, 500);

      var screen = cfg.screen;
      var role = cfg.role;

      if (screen) {
        // Some screens need their data put in place before they are shown.
        if (/^(club-overview|roster|send-links|add-team|add-athlete-admin|club-settings|invite-admin|club-stripe-onboarding)$/.test(screen)) {
          window.state.club = authorizedClub();
          try { sessionStorage.setItem('pf_club_session', JSON.stringify(session())); } catch (e) {}
          if (screen === 'club-overview') { window.openClubOverview(); return; }
          if (screen === 'roster') { window.state.team = teams[1]; window.openRoster(); return; }
          if (screen === 'add-athlete-admin') { window.state.team = teams[1]; window.showAddAthleteScreen(); return; }
          // The roster with the send-links confirmation over it. The dialog's
          // words are the app's own, which is the point: it is the product
          // that says families are emailed, not the deck.
          if (screen === 'send-links') {
            window.state.team = teams[1];
            window.openRoster();
            setTimeout(function () {
              // The backdrop is absolute, so on a phone, where the viewport is
              // the whole screen, the sheet sits over what you are looking at.
              // A screenshot window is as tall as the roster, which parks the
              // sheet 2,000px below the fold. Pinning it to the viewport is
              // what the club actually sees, not a liberty taken for the photo.
              var st = document.createElement('style');
              st.textContent = '#askBackdrop{position:fixed !important}';
              document.head.appendChild(st);
              window.ask({
                title: 'Send payment links?',
                body: "Every approved family who hasn't paid yet gets an email with a link to this team's dues.",
                confirmLabel: 'Send links'
              });
            }, 260);
            return;
          }
          if (screen === 'club-stripe-onboarding') { window.startStripeOnboarding(); return; }
        }
        if (/^(athlete-detail|confirm-now|confirm-terms|payment-history|payment-mgmt|decline|parent-home|combined-plan|scholarship-apply|embedded-checkout)$/.test(screen)) {
          parentLink('a-marcus-bell', function () {
            if (screen === 'athlete-detail') return;
            if (screen === 'parent-home') { window.renderAthleteList(); window.showScreen('parent-home', true); return; }
            if (screen === 'combined-plan') { window.openCombinedPlan(); return; }
            if (screen === 'decline') { window.showDeclineScreen(); return; }
            if (screen === 'scholarship-apply') { window.showScholarshipScreen(); return; }
            if (screen === 'payment-history') { window.openPaymentHistory(); return; }
            if (screen === 'embedded-checkout') { window.openStripeCheckout(cfg.method === 'full' ? 'full' : 'bnpl'); return; }
            if (screen === 'confirm-now' || screen === 'confirm-terms') {
              var a = findAthlete('a-marcus-bell');
              markPaid(a, screen === 'confirm-terms' ? 'bnpl' : 'full');
              window.recordAthletePayment(screen === 'confirm-terms' ? 'bnpl' : 'full', null, a.payments[0]);
              window.showScreen(screen, true);
              return;
            }
            window.showScreen(screen, true);
          });
          return;
        }
        // Any other screen is shown as it stands, if the app has one by
        // that name. An unknown name is ignored and the demo opens as usual.
        if (document.getElementById('screen-' + screen)) {
          window.showScreen(screen, true);
          return;
        }
      }

      if (cfg.hasAthlete) return;               // the app's own deep link wins

      if (role === 'parent') {
        window.enterParentMode();
        return;
      }
      if (role === 'club') {
        window.state.club = authorizedClub();
        try { sessionStorage.setItem('pf_club_session', JSON.stringify(session())); } catch (e) {}
        window.openClubOverview();
        return;
      }
      if (cfg.guide) goTo(0);
    }, 1200);                                    // after the splash has flown
  });

  // Handy at the console during a demo: PF_DEMO.club, PF_DEMO.payout()
  window.PF_DEMO = {
    cfg: cfg, club: club, teams: teams, athletes: athletes,
    stats: stats, payout: payout, markPaid: markPaid, reset: reset,
    next: next, prev: prev, goTo: goTo, steps: steps
  };

  // Last line on purpose. The loader in index.html lets the app start only
  // once this is set, so a failure anywhere above leaves the app unstarted.
  boot.ready = true;

  console.log('%c[demo] PlayFund demo mode is on. Requests are answered on this page or refused.', 'color:#5BA888;font-weight:700');
})();
