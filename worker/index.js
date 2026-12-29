import { KLARNA_PERCENT, KLARNA_MAX_AMOUNT_CENTS } from "./fee-config.js";
import { applicationFeeCents, PAYMENT_CHOICES, STRIPE_METHOD_FOR_CHOICE } from "./fees.js";
import { DEFAULT_DEADLINE_DAYS_BEFORE_SEASON, BANK_CLEARING_DAYS } from "./timing-config.js";
import { resolveDeadline, withTiming, todayInUS } from "./timing.js";
import { CASHBACK_OFFER_VERSION, CASHBACK_LABEL, FAMILY_CASHBACK_CAP_CENTS, FOUNDING_CLUB_BONUS_CAP_CENTS, PROJECTED_DUES_MAX_CENTS } from "./cashback-config.js";
import { familyCashbackOffer, foundingClubBonus, foundingClubBonusStatus, validProjectedDuesCents, validBonusSetCents, familyCashbackList, familyPaidElsewhereCents } from "./cashback.js";
import { PLAN_PAYMENTS, PLAN_SPACING_DAYS, PLAN_MAX_AMOUNT_CENTS, PLAN_TOTAL_OUTSTANDING_CEILING_CENTS, PLAN_TERMS_VERSION, PLAN_SHORTFALL_LABEL, PLAN_ADVANCE_LABEL, PLAN_CHECKOUT_SECONDS, PLAN_STUCK_RUNS, PLAN_CONTACT_PERIOD_DAYS, PLAN_RUN_REQUEST_BUDGET_DEFAULT, PLAN_RUN_PLAN_RESERVE, PLAN_RUN_HISTORY_RESERVE, PLAN_RUN_ALERT_RESERVE, PLAN_DISPUTE_CLOSED_STATUSES, PLAN_MISSED_PAYMENT_BRANDS_BLOCKED } from "./plan-config.js";
import { COMBINED_MIN_ATHLETES, COMBINED_MAX_ATHLETES, combinedAthleteIds, combinedMetadata, combinedEntries, sessionCoversAthlete, spreadAcrossRows, nameList, isUnpaidStatus } from "./combined.js";
import { planSchedule, planAmountAllowed, advanceShares, installmentFeeCents, lastGraceDay, totalOutstandingCents, planOutstandingCents, planFitsUnderCeiling, installmentsToCharge, installmentsToRemind, installmentsToRetry, installmentsToReplay, installmentsToMarkMissed, redatedInstallments, laterToRedate, chargeDay, pendingHoldCents, secondNoticeDue, planStatusAfterPayment, clubShortfall, familyBlocked, familyContactTimes, contactAllowed, dateMoveCheck, heldBack, planRunPriority, neverRetryDecline, cardNotRetriedNote, cardChangedNote, disputeOpenNote, disputeClosedNote, disputeNote, disputedInstallments, planHeldForDispute } from "./plan.js";
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// index.js
// Stripe Payment Method Configuration scoped to paying by card: cards, Apple
// Pay and Google Pay only, with Link and every BNPL method (Klarna, Affirm, Afterpay) turned
// off. Not a secret — it lives in wrangler.toml [vars], same as the
// publishable key.
//
// It is per-mode. A pmc_ created in the sandbox does not exist in live mode,
// and this used to be hardcoded to the sandbox object, so swapping in live
// keys returned "No such payment_method_configuration" on pay-in-full while
// Klarna — which uses payment_method_types instead — kept working. Half a
// checkout, with the working half hiding the broken one.
var CORS = {
  "Access-Control-Allow-Origin": "*",
  // PATCH and DELETE are both used by the app (PATCH /admin/clubs/:id for a
  // club's fee and reminder settings, DELETE /athlete/:id from three roster
  // screens). Omitting them here failed the browser's preflight, so those
  // calls threw before reaching the Worker and surfaced as "Network error" —
  // the requests never arrived, so nothing showed up in the Worker logs either.
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS }
  });
}
__name(json, "json");
function err(message, status = 400) {
  return json({ error: message }, status);
}
__name(err, "err");
// The plan's run counts every outgoing request it makes, so it can stop
// before the platform's limit on requests in one run. The run hands its
// own copy of env to the helpers below, carrying the count. With no count
// on env, which is every other caller, this does nothing.
class PlanBudgetError extends Error {}
function countRequest(env) {
  const meter = env && env.planRequests;
  if (!meter) return;
  if (meter.used >= meter.limit) throw new PlanBudgetError("This run has no requests left.");
  meter.used++;
}
__name(countRequest, "countRequest");
// A club can mark an athlete as paid outside PlayFund: cash, a check, or a
// payment app. Nothing is charged and nothing is paid out for it, so it earns
// no cash back and is in no total of money collected. It stops the reminders
// and closes the athlete's payment link. The mark can be taken back.
const PAID_OUTSIDE = "paid_outside";
const PAID_OUTSIDE_METHODS = ["cash", "check", "app", "other"];
const PAID_OUTSIDE_MESSAGE = "Your club has marked this registration as paid, so there is nothing to pay here. If that is not right, contact your club.";
async function supabase(env, method, path, body) {
  countRequest(env);
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    method,
    headers: {
      "apikey": env.SUPABASE_SERVICE_KEY,
      "Authorization": `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      "Content-Type": "application/json",
      "Prefer": method === "POST" ? "return=representation" : "return=minimal"
    },
    body: body ? JSON.stringify(body) : void 0
  });
  const text = await res.text();
  try {
    return { ok: res.ok, status: res.status, data: JSON.parse(text) };
  } catch {
    return { ok: res.ok, status: res.status, data: text };
  }
}
__name(supabase, "supabase");
function randomClubCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  const bytes = crypto.getRandomValues(new Uint8Array(7));
  for (let i = 0; i < 7; i++) code += alphabet[bytes[i] % alphabet.length];
  return code;
}
__name(randomClubCode, "randomClubCode");
function toStripeFormParams(obj, prefix) {
  const params = [];
  for (const [key, value] of Object.entries(obj)) {
    const paramKey = prefix ? `${prefix}[${key}]` : key;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        const itemKey = `${paramKey}[${i}]`;
        if (item !== null && typeof item === "object") {
          params.push(...toStripeFormParams(item, itemKey));
        } else {
          params.push([itemKey, String(item)]);
        }
      });
    } else if (typeof value === "object") {
      params.push(...toStripeFormParams(value, paramKey));
    } else {
      params.push([paramKey, String(value)]);
    }
  }
  return params;
}
__name(toStripeFormParams, "toStripeFormParams");
// options.idempotencyKey: sent as the Idempotency-Key header, so a request
// repeated with the same key is carried out once. Left out, no such header
// is sent.
async function stripe(env, method, path, params, options) {
  countRequest(env);
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: {
      "Authorization": `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(options && options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {})
    },
    body: params ? new URLSearchParams(toStripeFormParams(params)).toString() : void 0
  });
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}
__name(stripe, "stripe");
// The date the payment processor expects to pay a club for each payment, read
// from the processor and never worked out here.
//
// A payment is a destination charge, so the club's share exists as a separate
// payment on the club's own account. The processor stamps that one with the
// date its funds become available, and on a daily automatic payout schedule
// that is the day the payout is sent. The bank may post it later.
//
// One request per payment, so only the most recent ones are looked up. A
// payment with no answer, for any reason, simply carries no date.
const PAYOUT_DATE_LOOKUPS = 30;
async function expectedPayoutDates(env, payments) {
  const wanted = payments
    .filter((p) => p.status === "succeeded" && p.stripe_payment_intent)
    .slice(0, PAYOUT_DATE_LOOKUPS);
  const found = {};
  await Promise.all(wanted.map(async (p) => {
    try {
      const res = await stripe(
        env,
        "GET",
        `/payment_intents/${encodeURIComponent(p.stripe_payment_intent)}?expand[]=latest_charge.transfer.destination_payment.balance_transaction`
      );
      if (!res.ok) return;
      const bt = res.data?.latest_charge?.transfer?.destination_payment?.balance_transaction;
      if (!bt || typeof bt !== "object" || !Number.isFinite(bt.available_on)) return;
      found[p.id] = {
        expected_payout_date: new Date(bt.available_on * 1000).toISOString().slice(0, 10),
        // "pending" until that date, "available" once the funds are released.
        payout_funds_status: bt.status === "available" ? "available" : "pending"
      };
    } catch (e) {
      console.error(`Payout date lookup failed for payment ${p.id}: ${e && e.message}`);
    }
  }));
  return found;
}
__name(expectedPayoutDates, "expectedPayoutDates");
// Every page of a list at the processor, oldest request first. Null when a
// page fails or the list is longer than the pages allowed, so a caller never
// works from part of a list without knowing.
const PROCESSOR_LIST_PAGES = 10;
async function stripeListAll(env, path) {
  const rows = [];
  let after = "";
  for (let page = 0; page < PROCESSOR_LIST_PAGES; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await stripe(env, "GET", `${path}${sep}limit=100${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`);
    if (!res.ok || !Array.isArray(res.data?.data)) return null;
    rows.push(...res.data.data);
    if (!res.data.has_more || !res.data.data.length) return rows;
    after = res.data.data[res.data.data.length - 1].id;
  }
  return null;
}
__name(stripeListAll, "stripeListAll");
// What the processor knows about a club's payments that the Worker's own
// records do not: refunds, disputes, cash back already sent, a club's bonus
// already sent, and whether the club's payouts are connected. The processor
// is the only record of what was sent. A refund or transfer counts as cash
// back or a bonus once a person has marked it sent, which labels it there.
//
// Returns { adjustments, club_sent_cents, payouts_connected } in the shape
// cashback.js takes, or null when the processor could not be read in full.
// club_sent_cents and payouts_connected are only read when the club's
// account is given. Reads only.
async function cashbackProcessorState(env, payments, clubAccountId) {
  try {
    // A combined payment for several athletes is one payment at the
    // processor and one row per athlete here, so a payment there can stand
    // for several rows.
    const byIntent = {};
    for (const p of payments) if (p.stripe_payment_intent) (byIntent[p.stripe_payment_intent] || (byIntent[p.stripe_payment_intent] = [])).push(p);
    const [refunds, disputes, transfers, account] = await Promise.all([
      stripeListAll(env, "/refunds"),
      stripeListAll(env, "/disputes"),
      clubAccountId ? stripeListAll(env, `/transfers?destination=${encodeURIComponent(clubAccountId)}`) : Promise.resolve(void 0),
      clubAccountId ? stripe(env, "GET", `/accounts/${encodeURIComponent(clubAccountId)}`) : Promise.resolve(void 0)
    ]);
    if (!refunds || !disputes || transfers === null) return null;
    if (account && !account.ok) return null;
    const adjustments = {};
    const rowsOf = (intent) => byIntent[typeof intent === "string" ? intent : intent && intent.id] || [];
    const entry = (row) => adjustments[row.id] || (adjustments[row.id] = { refunded_cents: 0, disputed: false, cashback_sent_cents: 0 });
    for (const r of refunds) {
      if (r.status === "failed" || r.status === "canceled") continue;
      const rows = rowsOf(r.payment_intent);
      if (!rows.length || !Number.isInteger(r.amount)) continue;
      if (r.metadata && r.metadata[CASHBACK_LABEL] === "family") {
        // Cash back is sent against the family's largest row.
        entry(rows.reduce((best, p) => ((p.amount_cents || 0) > (best.amount_cents || 0) ? p : best))).cashback_sent_cents += r.amount;
      } else if (rows.length === 1) {
        entry(rows[0]).refunded_cents += r.amount;
      } else {
        // A refund on a combined payment comes off its rows in turn, the
        // athlete the refund is labelled for first (metadata athlete_id).
        const shares = spreadAcrossRows(
          rows.map((p) => ({ ...p, taken_cents: adjustments[p.id] ? adjustments[p.id].refunded_cents : 0 })),
          r.amount,
          r.metadata && r.metadata.athlete_id
        );
        for (const p of rows) if (shares[p.id]) entry(p).refunded_cents += shares[p.id];
      }
    }
    for (const d of disputes) {
      // A dispute the club won leaves the payment standing.
      if (d.status === "won") continue;
      for (const p of rowsOf(d.payment_intent)) entry(p).disputed = true;
    }
    let clubSent;
    if (transfers) {
      clubSent = 0;
      for (const t of transfers) {
        if (t.metadata && t.metadata[CASHBACK_LABEL] === "club" && Number.isInteger(t.amount)) {
          clubSent += t.amount - (Number.isInteger(t.amount_reversed) ? t.amount_reversed : 0);
        }
      }
    }
    return { adjustments, club_sent_cents: clubSent, payouts_connected: account ? account.data.payouts_enabled === true : false };
  } catch (e) {
    console.error(`Cash back: could not read the processor: ${e && e.message}`);
    return null;
  }
}
__name(cashbackProcessorState, "cashbackProcessorState");
// Who may see and record cash back: PlayFund staff only.
async function requirePlayfundAdmin(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  const token = authHeader.replace("Bearer ", "").trim();
  if (!token) return err("Authorization required", 401);
  const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
  });
  if (!userRes.ok) return err("Invalid token", 401);
  const userData = await userRes.json();
  const profileRes = await supabase(env, "GET", `/user_profiles?id=eq.${userData.id}&select=role`);
  if (profileRes.data?.[0]?.role !== "playfund_admin") return err("Forbidden", 403);
  return null;
}
__name(requirePlayfundAdmin, "requirePlayfundAdmin");
// A club's teams, athletes and succeeded payments, as the cash back sums need them.
async function clubCashbackRows(env, clubId) {
  const teamsRes = await supabase(env, "GET", `/teams?select=id,name,season_start&club_id=eq.${clubId}`);
  const teams = teamsRes.data || [];
  const teamIds = teams.map((t) => t.id);
  let athletes = [];
  let payments = [];
  if (teamIds.length) {
    const athRes = await supabase(
      env,
      "GET",
      `/athletes?select=id,name,team_id,parent_email&team_id=in.(${teamIds.join(",")})`
    );
    athletes = athRes.data || [];
    const athleteIds = athletes.map((a) => a.id);
    if (athleteIds.length) {
      const paymentsRes = await supabase(
        env,
        "GET",
        `/payments?select=id,created_at,amount_cents,status,payment_method,athlete_id,stripe_payment_intent&athlete_id=in.(${athleteIds.join(",")})&status=eq.succeeded`
      );
      payments = paymentsRes.data || [];
    }
  }
  return { teams, athletes, payments };
}
__name(clubCashbackRows, "clubCashbackRows");
// The dues a club expects to collect in its first season, as staff set it,
// or null. It is read on its own so that a failure here, such as the column
// not being there yet, leaves the rest of the club's record readable.
async function clubProjectedDuesCents(env, clubId) {
  try {
    const res = await supabase(env, "GET", `/clubs?select=projected_dues_cents&id=eq.${clubId}`);
    const value = res.ok ? res.data?.[0]?.projected_dues_cents : null;
    return validProjectedDuesCents(value) ? value : null;
  } catch (e) {
    console.error(`Projected dues: could not be read: ${e && e.message}`);
    return null;
  }
}
__name(clubProjectedDuesCents, "clubProjectedDuesCents");
// The Founding Club Bonus PlayFund has set for this one club, in cents, or
// null when the bonus is worked out from the projection as usual.
async function clubBonusSetCents(env, clubId) {
  try {
    const res = await supabase(env, "GET", `/clubs?select=founding_bonus_cents&id=eq.${clubId}`);
    const value = res.ok ? res.data?.[0]?.founding_bonus_cents : null;
    return validBonusSetCents(value) ? value : null;
  } catch (e) {
    console.error(`Founding bonus: the set amount could not be read: ${e && e.message}`);
    return null;
  }
}
__name(clubBonusSetCents, "clubBonusSetCents");
async function stripeV2(env, method, path, body) {
  const res = await fetch(`https://api.stripe.com/v2${path}`, {
    method,
    headers: {
      "Authorization": `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Stripe-Version": "2026-07-29.dahlia",
      "Content-Type": "application/json"
    },
    body: body ? JSON.stringify(body) : void 0
  });
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}
__name(stripeV2, "stripeV2");
async function supabaseSignIn(env, email, password) {
  const res = await fetch(
    `${env.SUPABASE_URL}/auth/v1/token?grant_type=password`,
    {
      method: "POST",
      headers: {
        "apikey": env.SUPABASE_ANON_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ email, password })
    }
  );
  return { ok: res.ok, data: await res.json() };
}
__name(supabaseSignIn, "supabaseSignIn");
async function verifyStripeSignature(body, sigHeader, secret) {
  const encoder = new TextEncoder();
  const parts = sigHeader.split(",");
  const timestamp = parts.find((p) => p.startsWith("t=")).slice(2);
  const signature = parts.find((p) => p.startsWith("v1=")).slice(3);
  const payload = `${timestamp}.${body}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  const computed = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return computed === signature;
}
__name(verifyStripeSignature, "verifyStripeSignature");
async function verifyResendSignature(body, svixId, svixTimestamp, svixSignature, secret) {
  if (!svixId || !svixTimestamp || !svixSignature || !secret) return false;
  const secretBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const signedContent = `${svixId}.${svixTimestamp}.${body}`;
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedContent));
  const computed = btoa(String.fromCharCode(...new Uint8Array(sig)));
  const candidates = svixSignature.split(" ").map((s) => s.split(",")[1]).filter(Boolean);
  return candidates.includes(computed);
}
__name(verifyResendSignature, "verifyResendSignature");
async function signUnsubscribe(email, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(email.toLowerCase().trim()));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(signUnsubscribe, "signUnsubscribe");
// Every send goes through here. Resend answers 200 on success and 4xx with a
// JSON body explaining the refusal (unverified sender, invalid recipient,
// suppressed address). Ten call sites used bare `await fetch(...)` and threw the
// response away, so a refusal resolved normally and the caller carried on as
// though the mail had gone. Combined with RESEND_WEBHOOK_SECRET being unset,
// which makes us reject Resend's bounce callbacks too, a dead recipient failed
// silently in both directions. That is how a parent request reached the
// database on 2026-10-07 with nobody receiving the alert.
//
// Takes the fetch options unchanged so the call sites convert by swapping the
// call prefix, and reads the recipient and subject back out of the body for the
// log line rather than taking another argument.
// One place that turns an email subject into a stable bucket, so the weekly
// metrics digest can group mail by type instead of by subject line, which
// carries an athlete or club name and is therefore unique per send.
//
// It sits next to the code that writes those subjects deliberately: when a
// subject changes, this is in the same file and the same diff. Anything not
// listed falls to "Other", which is how a new mail type announces itself.
function emailKind(subject) {
  const s = String(subject == null ? "" : subject);
  if (!s) return "Unknown";
  if (/^Reset your PlayFund password/i.test(s)) return "Password reset";
  // The four-payment plan. These come first because they are anchored at
  // the start, and a club's name later in a subject could otherwise match
  // one of the looser patterns below.
  if (/^Your payment plan with .* is set up$/i.test(s)) return "Plan confirmed";
  if (/^Upcoming payment on your payment plan with /i.test(s)) return "Plan reminder";
  if (/^A payment didn.t go through on your payment plan with /i.test(s)) return "Plan payment failed";
  if (/^Your payment plan with .* is paused$/i.test(s)) return "Plan paused";
  if (/^ACTION NEEDED: .*\bplan\b/i.test(s)) return "Plan staff alert";
  if (/^Reminder:/i.test(s)) return "Payment reminder";
  if (/^(PlayFund receipt|Receipt):/i.test(s)) return "Receipt";
  if (/is registered with/i.test(s)) return "Registration confirmed";
  if (/is confirmed/i.test(s)) return "Payment confirmed";
  if (/needs your approval/i.test(s)) return "Approval needed";
  if (/^Welcome to PlayFund/i.test(s)) return "Club welcome";
  if (/^ACTION NEEDED/i.test(s)) return "Action needed (internal)";
  if (/New club:/i.test(s)) return "New club (internal)";
  if (/^New enquiry:/i.test(s)) return "Site enquiry (internal)";
  if (/^Parent request:/i.test(s)) return "Parent request (internal)";
  if (/wants to arrange payment directly/i.test(s)) return "Direct payment request (internal)";
  if (/^PlayFund weekly metrics/i.test(s)) return "Weekly digest (internal)";
  return "Other";
}
__name(emailKind, "emailKind");

async function resendSend(env, opts) {
  let meta = {};
  try { meta = JSON.parse(opts && opts.body || "{}"); } catch {}
  const who = `${JSON.stringify(meta.to)} "${meta.subject || ""}"`;
  countRequest(env);
  let res;
  try {
    res = await fetch("https://api.resend.com/emails", opts);
  } catch (e) {
    console.error(`Email FAILED to ${who}: ${String(e)}`);
    return { ok: false, error: String(e) };
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try { detail = JSON.stringify(await res.json()); } catch {}
    // Loud, with the recipient, because the usual cause is an address that does
    // not exist and this line is the only way anyone finds out.
    console.error(`Email REJECTED to ${who}: ${res.status} ${detail}`);
    return { ok: false, error: detail, status: res.status };
  }
  // Resend has no endpoint that returns how much mail we sent, so the opens
  // and clicks its webhook delivers would have no denominator unless we count
  // sends ourselves. The recipient is deliberately left out: the subject and
  // kind are all the weekly digest needs, and parent addresses are already in
  // athletes, so there is no reason to copy them into an analytics table.
  let sentId = null;
  try { sentId = ((await res.json()) || {}).id || null; } catch {}
  const logged = await supabase(env, "POST", "/events", {
    event_name: "email_sent",
    session_id: null,
    athlete_id: null,
    club_id: null,
    properties: { resend_email_id: sentId, subject: meta.subject || null, kind: emailKind(meta.subject) }
  }).catch((e) => ({ ok: false, status: 0, data: String(e) }));
  // A send that happened matters more than a metric that did not, so this
  // never changes the return value. It does get said out loud, because a
  // silently broken denominator makes every open rate in the digest a lie.
  if (!logged.ok) {
    console.error(`Could not record email_sent for ${who}: ${logged.status} ${JSON.stringify(logged.data)}`);
  }
  return { ok: true, id: sentId };
}
__name(resendSend, "resendSend");

// Where a visit came from, as the page reports it: the utm labels on the link
// that was followed, or the name of the referring site. Only short labels are
// kept. Anything else is dropped, so an address or a phone number that ended up
// in a link never reaches the events table.
function visitSource(given) {
  const label = (v) => {
    const s = typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, "-") : "";
    return /^[a-z0-9][a-z0-9._-]{0,59}$/.test(s) && !/^[\d.-]{7,15}$/.test(s) ? s : null;
  };
  const from = given && typeof given === "object" ? given : {};
  return { source: label(from.source), medium: label(from.medium), campaign: label(from.campaign) };
}
__name(visitSource, "visitSource");

// Whether an inquiry was sent from one of our own addresses. The address
// itself is not recorded.
function fromUs(email) {
  return /@playfundai\.com$/i.test(String(email || "").trim());
}
__name(fromUs, "fromUs");

function unsubscribeLink(env, email) {
  const workerUrl = env.WORKER_URL || "https://playfund-worker.playfund.workers.dev";
  return signUnsubscribe(email, env.UNSUBSCRIBE_SECRET || "").then(
    (sig) => `${workerUrl}/unsubscribe?email=${encodeURIComponent(email)}&sig=${sig}`
  );
}
__name(unsubscribeLink, "unsubscribeLink");
async function getSuppression(env, email) {
  if (!email) return null;
  const res = await supabase(env, "GET", `/suppressed_emails?email=eq.${encodeURIComponent(email.toLowerCase().trim())}&select=reason`);
  return res.data?.[0] || null;
}
__name(getSuppression, "getSuppression");
async function isSuppressed(env, email) {
  return !!(await getSuppression(env, email));
}
__name(isSuppressed, "isSuppressed");
async function isHardSuppressed(env, email) {
  const row = await getSuppression(env, email);
  return !!row && (row.reason === "bounced" || row.reason === "complained");
}
__name(isHardSuppressed, "isHardSuppressed");
async function suppressEmail(env, email, reason) {
  if (!email) return;
  try {
    await supabase(env, "POST", "/suppressed_emails", {
      email: email.toLowerCase().trim(),
      reason
    });
  } catch (e) {
  }
}
__name(suppressEmail, "suppressEmail");
// Text a person typed, or that came back from the database, on its way into
// an email body or a page this Worker serves. It is always text there, never
// markup. Every template in this file passes such values through here.
function escHtml(t) {
  return String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
__name(escHtml, "escHtml");
// A club's name as the sender name on an email, without the characters that
// would end the name and begin an address.
function fromName(name) {
  return String(name == null ? "" : name).replace(/[<>"\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() || "Your club";
}
__name(fromName, "fromName");
// Typed text on its way into the database. Returns it trimmed, "" when
// nothing was typed, or null when it is refused: not a string, longer than
// `max`, or holding an angle bracket or a control character. Letters in any
// script, accents, apostrophes, hyphens, ampersands and quotation marks all
// pass. The templates above escape every value whether or not it came
// through here.
function typedText(value, max) {
  if (!value) return "";
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.length > max || /[<>\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}
__name(typedText, "typedText");
// The same for a name or a place. A tab or a line break inside one, which a
// name pasted from a spreadsheet can carry, becomes a space.
function typedName(value, max) {
  return typedText(typeof value === "string" ? value.replace(/\s*[\t\n\r\v\f]+\s*/g, " ") : value, max);
}
__name(typedName, "typedName");
// The reply for a value typedText or typedName did not return as text.
function typedTextError(what, max, got) {
  if (got === "") return `${what} is required.`;
  return `${what} can't include <, > or control characters, and must be ${max} characters or fewer.`;
}
__name(typedTextError, "typedTextError");
// A bank payment takes days to clear. From the moment the parent submits it
// until the processor reports a result, the athlete is still "unpaid", with
// athletes.bank_pending_at saying a payment is on its way. While it is, the
// club sees "clearing", the family is not reminded, and a second payment is
// refused. BANK_CLEARING_DAYS bounds it, in case no result is ever reported.
const BANK_PENDING_MESSAGE = "A bank payment for this registration is on its way and takes a few business days to clear, so there is nothing to pay right now. If you think that is wrong, email admin@playfundai.com.";
function bankClearing(athlete, now = Date.now()) {
  if (!athlete || !athlete.bank_pending_at) return false;
  if (athlete.payment_status && athlete.payment_status !== "unpaid") return false;
  const since = Date.parse(athlete.bank_pending_at);
  return Number.isFinite(since) && now - since < BANK_CLEARING_DAYS * 864e5;
}
__name(bankClearing, "bankClearing");
// Only an athlete who is still unpaid is marked, and the first mark stands.
async function markBankPending(env, athleteId) {
  if (!athleteId) return;
  await supabase(
    env,
    "PATCH",
    `/athletes?id=eq.${encodeURIComponent(athleteId)}&bank_pending_at=is.null&or=(payment_status.eq.unpaid,payment_status.is.null)`,
    { bank_pending_at: new Date().toISOString() }
  );
}
__name(markBankPending, "markBankPending");
async function clearBankPending(env, athleteId) {
  if (!athleteId) return;
  await supabase(env, "PATCH", `/athletes?id=eq.${encodeURIComponent(athleteId)}&bank_pending_at=not.is.null`, { bank_pending_at: null });
}
__name(clearBankPending, "clearBankPending");
// Sent when a bank turns a payment down days after the parent submitted it.
// A card that is declined is seen at once on the payment page; this is not.
async function sendBankPaymentFailedEmail(env, club, athlete, amountCents, names) {
  // names: every athlete the payment covered, when it was for several.
  const several = Array.isArray(names) && names.length > 1;
  const paidFor = several ? nameList(names) : athlete.name;
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY || !athlete.parent_email) return { ok: false };
  if (await isHardSuppressed(env, athlete.parent_email)) return { ok: false };
  const esc = escHtml;
  const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
  const payUrl = `${APP_URL}?code=${encodeURIComponent(club.code || "")}&athlete=${encodeURIComponent(athlete.id)}`;
  const amount = "$" + (amountCents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background-color:#F4F7F6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px;background-color:#FFFFFF;border-radius:16px;overflow:hidden;">
    <tr><td style="background-color:#004643;padding:20px 32px;">
      <span style="font-size:22px;font-weight:800;color:#FFFFFF;">Play</span><span style="font-size:22px;font-weight:800;color:#5BA888;">Fund</span>
    </td></tr>
    <tr><td style="padding:32px 32px 8px;">
      <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#5BA888;">${esc(club.name)}</p>
      <h1 style="margin:0 0 16px;font-size:24px;font-weight:800;color:#004643;line-height:1.25;">Your bank payment didn't go through</h1>
      <p style="margin:0 0 16px;font-size:15px;color:#374151;line-height:1.6;">Your bank did not complete the ${amount} payment for <strong style="color:#004643;">${esc(paidFor)}</strong>${several ? ". Nothing was taken from your account, and their registrations are still unpaid." : "'s registration. Nothing was taken from your account, and the registration is still unpaid."}</p>
      <p style="margin:0 0 24px;font-size:15px;color:#374151;line-height:1.6;">You can pay again from the same account, or choose another way to pay.</p>
      <a href="${payUrl}" style="display:inline-block;background-color:#004643;color:#FFFFFF;text-decoration:none;font-size:16px;font-weight:700;padding:14px 26px;border-radius:10px;">Choose how to pay</a>
    </td></tr>
    <tr><td style="padding:20px 32px 28px;">
      <p style="margin:0;padding-top:18px;border-top:1px solid #E8EDEC;font-size:13px;color:#6B7280;line-height:1.6;">Your bank can tell you why it turned the payment down. Questions for us? Reply to this email or write to <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.</p>
    </td></tr>
  </table>
</td></tr></table></body></html>`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "PlayFund <admin@playfundai.com>",
        to: [athlete.parent_email],
        subject: `Your bank payment for ${paidFor} didn't go through`,
        html
      })
    });
    return { ok: true };
  } catch (e) {
    console.error("Bank payment failed email could not be sent:", e);
    return { ok: false };
  }
}
__name(sendBankPaymentFailedEmail, "sendBankPaymentFailedEmail");
// Password reset email. Sent from admin@ through Resend rather than letting
// Supabase mail it, so it matches every other email the product sends and comes
// from an address a club already recognises.
async function sendPasswordResetEmail(env, email, resetUrl) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY) return { ok: false, error: "RESEND_API_KEY not configured" };
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#F4F7F6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px;">
  <table width="100%" style="max-width:520px;background:#FFFFFF;border-radius:14px;overflow:hidden;">
    <tr><td style="padding:28px 28px 8px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#5BA888;">PlayFund</p>
      <h1 style="margin:0 0 12px;font-size:22px;color:#004643;">Reset your password</h1>
      <p style="margin:0 0 20px;font-size:15px;color:#374151;">Use the button below to choose a new password. The link expires in 24 hours and can only be used once.</p>
      <a href="${resetUrl}" style="display:inline-block;background:#004643;color:#FFFFFF;text-decoration:none;font-size:15px;font-weight:700;padding:12px 22px;border-radius:10px;">Reset password</a>
      <p style="margin:20px 0 0;font-size:13px;color:#6B7280;">If you didn't ask for this, you can ignore this email. Your password won't change until you use the link.</p>
    </td></tr>
    <tr><td style="padding:0 28px 28px;">
      <p style="margin:18px 0 0;font-size:13px;color:#6B7280;">Questions? Reply to this email or reach <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.</p>
    </td></tr>
  </table></td></tr></table></body></html>`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "PlayFund <admin@playfundai.com>",
        to: [email],
        subject: "Reset your PlayFund password",
        html
      })
    });
    return { ok: true };
  } catch (e) {
    console.error("Password reset email failed:", e);
    return { ok: false, error: String(e) };
  }
}
__name(sendPasswordResetEmail, "sendPasswordResetEmail");
// The invitation a coach or club admin gets when a club adds them. Sent from
// admin@ through Resend, like every other email here, so it names the club
// and the team and looks like the rest of the product. The link goes to our
// own page, which exchanges the token only on a real click.
function inviteEmailParts({ role, clubName, teamName, displayName }) {
  const esc = escHtml;
  const club = clubName || "your club";
  const isCoach = role === "team_admin" && teamName;
  const what = isCoach ? teamName : club;
  const first = (displayName || "").trim().split(/\s+/)[0];
  const subject = isCoach ? `${club} invited you to manage ${teamName} on PlayFund` : `You're invited to manage ${club} on PlayFund`;
  const lead = isCoach
    ? `${esc(club)} added you to help manage <strong style="color:#004643;">${esc(teamName)}</strong> on PlayFund, which the club uses to collect its registration payments.`
    : `You've been added as an administrator for <strong style="color:#004643;">${esc(club)}</strong> on PlayFund, which the club uses to collect its registration payments.`;
  const can = isCoach
    ? ["See your team's roster", "See which families have paid and which haven't", "Add athletes to the roster"]
    : ["Set up teams and rosters", "See which families have paid and which haven't", "Follow the club's payouts"];
  return { esc, club, what, first, subject, lead, can };
}
__name(inviteEmailParts, "inviteEmailParts");
function inviteEmailHtml(invite, setupUrl) {
  const { esc, club, what, first, lead, can } = inviteEmailParts(invite);
  const rows = can.map((line) => `<tr><td width="22" valign="top" style="padding:5px 0;font-size:15px;color:#5BA888;font-weight:700;">&#10003;</td><td style="padding:5px 0;font-size:15px;color:#374151;line-height:1.5;">${line}</td></tr>`).join("");
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background-color:#F4F7F6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px;background-color:#FFFFFF;border-radius:16px;overflow:hidden;">
    <tr><td style="background-color:#004643;padding:20px 32px;">
      <span style="font-size:22px;font-weight:800;color:#FFFFFF;">Play</span><span style="font-size:22px;font-weight:800;color:#5BA888;">Fund</span>
    </td></tr>
    <tr><td style="padding:32px 32px 8px;">
      <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#5BA888;">${esc(club)}</p>
      <h1 style="margin:0 0 16px;font-size:26px;font-weight:800;color:#004643;line-height:1.25;">You're invited to manage ${esc(what)}</h1>
      <p style="margin:0 0 20px;font-size:15px;color:#374151;line-height:1.6;">${first ? `Hi ${esc(first)}. ` : ""}${lead}</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 24px;">${rows}</table>
      <a href="${setupUrl}" style="display:inline-block;background-color:#004643;color:#FFFFFF;text-decoration:none;font-size:16px;font-weight:700;padding:14px 26px;border-radius:10px;">Set up your account</a>
      <p style="margin:20px 0 0;font-size:13px;color:#6B7280;line-height:1.6;">You'll choose a password, then sign in with this email address. The link works once. If it has stopped working, ask ${esc(club)} to invite you again.</p>
    </td></tr>
    <tr><td style="padding:20px 32px 28px;">
      <p style="margin:0;padding-top:18px;border-top:1px solid #E8EDEC;font-size:13px;color:#6B7280;line-height:1.6;">Not expecting this? You can ignore this email and nothing will happen. Questions? Reply to this email or write to <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.</p>
    </td></tr>
  </table>
  <p style="margin:16px 0 0;font-size:12px;color:#9CA3AF;">PlayFund &middot; <a href="https://www.playfundai.com" style="color:#9CA3AF;">playfundai.com</a></p>
</td></tr></table></body></html>`;
}
__name(inviteEmailHtml, "inviteEmailHtml");
async function sendInviteEmail(env, email, invite, setupUrl) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY) return { ok: false, error: "RESEND_API_KEY not configured" };
  const { club, what, subject } = inviteEmailParts(invite);
  const text = `${club} invited you to manage ${what} on PlayFund, which the club uses to collect its registration payments.\n\nSet up your account: ${setupUrl}\n\nYou'll choose a password, then sign in with this email address. The link works once.\n\nNot expecting this? You can ignore this email. Questions: admin@playfundai.com`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "PlayFund <admin@playfundai.com>",
        to: [email],
        subject,
        html: inviteEmailHtml(invite, setupUrl),
        text
      })
    });
    return { ok: true };
  } catch (e) {
    console.error("Invite email failed:", e);
    return { ok: false, error: String(e) };
  }
}
__name(sendInviteEmail, "sendInviteEmail");
// One of four equal payments, for the installments box in a family's email.
// The installment provider sets the real plan; four payments is the common one.
function emailQuarter(dues) {
  const q = Math.round(dues * 100 / 4) / 100;
  return "$" + q.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(q) ? 0 : 2, maximumFractionDigits: 2 });
}
__name(emailQuarter, "emailQuarter");
// The club's own fee lines, shown under the season dues in a family's email.
// Left out unless the lines add up to the dues, so the email never shows a
// list that disagrees with its total.
function emailFeeRows(team) {
  const fees = (Array.isArray(team && team.fees) ? team.fees : []).filter((f) => f && typeof f.label === "string" && f.label.trim() && Number(f.amount) > 0);
  if (!fees.length) return "";
  const cents = fees.reduce((sum, f) => sum + Math.round(Number(f.amount) * 100), 0);
  if (cents !== (team.dues_cents || 0)) return "";
  return fees.map((f) => `
            <tr>
              <td style="font-size:12px;color:#9CA3AF;padding-top:4px;">${escHtml(f.label.trim())}</td>
              <td align="right" style="font-size:12px;color:#9CA3AF;padding-top:4px;">$${Number(f.amount).toLocaleString("en-US")}</td>
            </tr>`).join("");
}
__name(emailFeeRows, "emailFeeRows");
async function sendReminderEmail(env, club, team, athlete) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY) return { ok: false, error: "RESEND_API_KEY not configured" };
  if (!athlete.parent_email) return { ok: false, skipped: true };
  if (await isSuppressed(env, athlete.parent_email)) return { ok: false, skipped: true, reason: "suppressed" };
  const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
  const dues = (team.dues_cents || 0) / 100;
  const payUrl = `${APP_URL}?code=${encodeURIComponent(club.code)}&athlete=${encodeURIComponent(athlete.id)}`;
  const unsubUrl = await unsubscribeLink(env, athlete.parent_email);
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}
  </style></head><body style="margin:0;padding:0;background:#F4F7F6;">
  <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table cellpadding="0" cellspacing="0" width="520" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
    <tr><td style="background:#004643;padding:18px 28px;">
      <span style="font-size:20px;font-weight:800;color:#fff;">Play</span><span style="font-size:20px;font-weight:800;color:#5BA888;">Fund</span>
      <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">${escHtml(club.name)}</span>
    </td></tr>
    <tr><td style="padding:28px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">Action needed</p>
      <h2 style="margin:0 0 12px;font-size:22px;font-weight:800;color:#004643;">${escHtml(athlete.name)}'s registration is still open.</h2>
      <p style="margin:0 0 20px;font-size:15px;color:#6B7280;line-height:1.6;">
        ${escHtml(club.name)} is waiting for ${escHtml(athlete.name)}'s registration to be completed.
        The season is coming up, take a moment to register and choose how you'd like to pay.
      </p>
      <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;border-radius:10px;margin-bottom:20px;">
        <tr><td style="padding:16px;">
          <table cellpadding="0" cellspacing="0" width="100%">
            <tr>
              <td style="font-size:13px;color:#6B7280;">Season dues</td>
              <td align="right" style="font-size:16px;font-weight:800;color:#004643;">$${dues.toLocaleString()}</td>
            </tr>${emailFeeRows(team)}
            <tr>
              <td style="font-size:13px;color:#6B7280;padding-top:6px;">Team</td>
              <td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${escHtml(team.name)}</td>
            </tr>
          </table>
        </td></tr>
      </table>
      <table cellpadding="0" cellspacing="0" width="100%"><tr>
        <td width="48%" style="padding:14px;background:#004643;border-radius:10px;text-align:center;">
          <p style="margin:0 0 4px;font-size:11px;color:#5BA888;font-weight:700;text-transform:uppercase;">Pay in full</p>
          <p style="margin:0 0 10px;font-size:20px;font-weight:800;color:#fff;">$${dues.toLocaleString()}</p>
          <a href="${payUrl}&method=full" style="display:inline-block;background:#5BA888;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 16px;border-radius:6px;">Pay now</a>
        </td>
        <td width="4%"></td>
        <td width="48%" style="padding:14px;background:#F4F7F6;border-radius:10px;text-align:center;">
          <p style="margin:0 0 4px;font-size:11px;color:#9CA3AF;font-weight:700;text-transform:uppercase;">Installments</p>
          <p style="margin:0 0 2px;font-size:20px;font-weight:800;color:#004643;">${emailQuarter(dues)}<span style="font-size:13px;font-weight:500;color:#9CA3AF;"> x 4</span></p>
          <p style="margin:0 0 10px;font-size:11px;color:#9CA3AF;">Commonly 4 payments, if approved</p>
          <a href="${payUrl}&method=bnpl" style="display:inline-block;background:#004643;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 16px;border-radius:6px;">Set up plan</a>
        </td>
      </tr></table>
      <p style="margin:20px 0 0;font-size:12px;color:#9CA3AF;text-align:center;">
        Questions? Reply to this email, contact ${escHtml(club.name)} directly, or reach <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.
      </p>
      <p style="margin:8px 0 0;font-size:11px;color:#C0C6C4;text-align:center;">
        <a href="${unsubUrl}" style="color:#C0C6C4;">Unsubscribe from these reminders</a>
      </p>
    </td></tr>
  </table>
  </td></tr></table>
  </body></html>`;
  // Through the shared sender, so a reminder is counted as sent like every
  // other email and a club can be told when one went out.
  const res = await resendSend(env, {
    method: "POST",
    headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: `${fromName(club.name)} via PlayFund <admin@playfundai.com>`,
      to: [athlete.parent_email],
      subject: `Reminder: ${athlete.name}'s registration for ${club.name}`,
      html
    })
  });
  if (!res.ok) return { ok: false, error: res.error, status: res.status };
  await supabase(env, "PATCH", `/athletes?id=eq.${athlete.id}`, { last_reminder_sent_at: (/* @__PURE__ */ new Date()).toISOString() });
  return { ok: true };
}
__name(sendReminderEmail, "sendReminderEmail");
// Sent to a parent who registers their own athlete, replacing the one the
// send-registration-email Edge Function sends from hello@ — an address the
// repo retired everywhere else, on a function nobody maintains. Deliberately
// does NOT include a pay link: a self-registered athlete is pending until the
// club confirms them, and checkout refuses a pending athlete anyway.
async function sendParentRegistrationEmail(env, club, team, athlete) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY || !athlete.parent_email) return;
  if (await isHardSuppressed(env, athlete.parent_email)) return;
  const dues = (team.dues_cents || 0) / 100;
  const duesStr = dues > 0 ? `$${dues.toLocaleString()}` : "TBD";
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}
  </style></head><body style="margin:0;padding:0;background:#F4F7F6;">
  <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table cellpadding="0" cellspacing="0" width="520" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
    <tr><td style="background:#004643;padding:18px 28px;">
      <span style="font-size:20px;font-weight:800;color:#fff;">Play</span><span style="font-size:20px;font-weight:800;color:#5BA888;">Fund</span>
      <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">${escHtml(club.name)}</span>
    </td></tr>
    <tr><td style="padding:32px 28px 24px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">Registration received</p>
      <h1 style="margin:0 0 12px;font-size:24px;font-weight:800;color:#004643;line-height:1.25;">${escHtml(athlete.name)} is registered with ${escHtml(club.name)}.</h1>
      <p style="margin:0;font-size:15px;color:#6B7280;line-height:1.6;">${escHtml(club.name)} needs to confirm ${escHtml(athlete.name)} is on the roster. Once they do, we'll email you a link to pay. There's nothing to do until then.</p>
    </td></tr>
    <tr><td style="padding:0 28px 24px;">
      <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;border-radius:10px;">
        <tr><td style="padding:14px 16px;">
          <table cellpadding="0" cellspacing="0" width="100%">
            <tr><td style="font-size:13px;color:#6B7280;">Team</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;">${escHtml(team.name)}</td></tr>
            <tr><td style="font-size:13px;color:#6B7280;padding-top:6px;">Season dues</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${duesStr}</td></tr>
          </table>
        </td></tr>
      </table>
    </td></tr>
    <tr><td style="padding:0 28px 28px;">
      <p style="margin:0 0 4px;font-size:14px;color:#6B7280;">Questions? Reply to this email, contact ${escHtml(club.name)} directly, or reach <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.</p>
    </td></tr>
  </table></td></tr></table></body></html>`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${fromName(club.name)} via PlayFund <admin@playfundai.com>`,
        to: [athlete.parent_email],
        subject: `${athlete.name} is registered with ${club.name}`,
        html
      })
    });
  } catch (e) {
    console.error("sendParentRegistrationEmail failed:", e);
  }
}
__name(sendParentRegistrationEmail, "sendParentRegistrationEmail");

async function sendApprovalEmail(env, club, team, athlete) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY || !athlete.parent_email) return;
  // Only a hard bounce/complaint blocks this — a plain unsubscribe from
  // reminders shouldn't also swallow this one-time, non-marketing confirmation.
  if (await isHardSuppressed(env, athlete.parent_email)) return;
  const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
  const dues = (team.dues_cents || 0) / 100;
  const payUrl = `${APP_URL}?code=${encodeURIComponent(club.code)}&athlete=${encodeURIComponent(athlete.id)}`;
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}
  </style></head><body style="margin:0;padding:0;background:#F4F7F6;">
  <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table cellpadding="0" cellspacing="0" width="520" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
    <tr><td style="background:#004643;padding:18px 28px;">
      <span style="font-size:20px;font-weight:800;color:#fff;">Play</span><span style="font-size:20px;font-weight:800;color:#5BA888;">Fund</span>
      <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">${escHtml(club.name)}</span>
    </td></tr>
    <tr><td style="padding:28px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">You're confirmed</p>
      <h2 style="margin:0 0 12px;font-size:22px;font-weight:800;color:#004643;">${escHtml(athlete.name)} is confirmed on the roster.</h2>
      <p style="margin:0 0 20px;font-size:15px;color:#6B7280;line-height:1.6;">
        ${escHtml(club.name)} has confirmed ${escHtml(athlete.name)} is on the team. You can now complete payment for the season.
      </p>
      <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;border-radius:10px;margin-bottom:20px;">
        <tr><td style="padding:16px;">
          <table cellpadding="0" cellspacing="0" width="100%">
            <tr>
              <td style="font-size:13px;color:#6B7280;">Season dues</td>
              <td align="right" style="font-size:16px;font-weight:800;color:#004643;">$${dues.toLocaleString()}</td>
            </tr>${emailFeeRows(team)}
            <tr>
              <td style="font-size:13px;color:#6B7280;padding-top:6px;">Team</td>
              <td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${escHtml(team.name)}</td>
            </tr>
          </table>
        </td></tr>
      </table>
      <table cellpadding="0" cellspacing="0" width="100%"><tr>
        <td width="48%" style="padding:14px;background:#004643;border-radius:10px;text-align:center;">
          <p style="margin:0 0 4px;font-size:11px;color:#5BA888;font-weight:700;text-transform:uppercase;">Pay in full</p>
          <p style="margin:0 0 10px;font-size:20px;font-weight:800;color:#fff;">$${dues.toLocaleString()}</p>
          <a href="${payUrl}&method=full" style="display:inline-block;background:#5BA888;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 16px;border-radius:6px;">Pay now</a>
        </td>
        <td width="4%"></td>
        <td width="48%" style="padding:14px;background:#F4F7F6;border-radius:10px;text-align:center;">
          <p style="margin:0 0 4px;font-size:11px;color:#9CA3AF;font-weight:700;text-transform:uppercase;">Installments</p>
          <p style="margin:0 0 2px;font-size:20px;font-weight:800;color:#004643;">${emailQuarter(dues)}<span style="font-size:13px;font-weight:500;color:#9CA3AF;"> x 4</span></p>
          <p style="margin:0 0 10px;font-size:11px;color:#9CA3AF;">Commonly 4 payments, if approved</p>
          <a href="${payUrl}&method=bnpl" style="display:inline-block;background:#004643;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 16px;border-radius:6px;">Set up plan</a>
        </td>
      </tr></table>
      <p style="margin:20px 0 0;font-size:12px;color:#9CA3AF;text-align:center;">
        Questions? Reply to this email, contact ${escHtml(club.name)} directly, or reach <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.
      </p>
    </td></tr>
  </table>
  </td></tr></table>
  </body></html>`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${fromName(club.name)} via PlayFund <admin@playfundai.com>`,
        to: [athlete.parent_email],
        subject: `${athlete.name} is confirmed, you can now pay for ${club.name}`,
        html
      })
    });
    // Recorded so "send payment links" mails only the families still
    // waiting for theirs, and never the same link twice.
    if (athlete.id) {
      await supabase(env, "PATCH", `/athletes?id=eq.${athlete.id}`, { payment_link_sent_at: new Date().toISOString() });
    }
  } catch (e) {
    console.error("Approval email failed for", athlete.parent_email, e);
  }
}
__name(sendApprovalEmail, "sendApprovalEmail");
// planNote: for a payment on the four-payment plan, the line that says which
// payment this was and what comes next, as plain text. Left out, the line
// is the one for a payment in full or a Klarna payment.
// combined: for one payment that covered several athletes,
//   { names: [...], lines: [{ name, team, amount_cents }] }. `athlete` then
//   only says where the receipt goes.
async function sendReceiptEmail(env, club, athlete, amountCents, paymentMethod, newStatus, stripePaymentIntentId, chargedAt, planNote, planSubject, combined) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY || !athlete.parent_email) return;
  // A receipt is a required confirmation of a real transaction, not
  // marketing — only a hard bounce/complaint blocks it, never a plain
  // unsubscribe from reminders.
  if (await isHardSuppressed(env, athlete.parent_email)) return;
  const amount = (amountCents / 100).toLocaleString();
  const isKlarna = paymentMethod === "klarna";
  const chargedAtStr = (chargedAt || /* @__PURE__ */ new Date()).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "America/New_York"
  }) + " ET";
  const statusLine = planNote ? escHtml(planNote) : isKlarna
    ? (newStatus === "bnpl_complete" ? "Your Klarna installment plan is now fully paid off." : "This payment is part of your Klarna installment plan. Klarna will continue billing your remaining installments directly.")
    : "This covers the full season dues. Nothing else is due.";
  const paidFor = combined ? nameList(combined.names) : athlete.name;
  const breakdown = combined ? combined.lines.map((l) => `<tr>
              <td style="font-size:13px;color:#6B7280;padding-bottom:6px;">${escHtml(l.name)}${l.team ? `, ${escHtml(l.team)}` : ""}</td>
              <td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-bottom:6px;">$${(l.amount_cents / 100).toLocaleString()}</td>
            </tr>`).join("") : "";
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}
  </style></head><body style="margin:0;padding:0;background:#F4F7F6;">
  <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table cellpadding="0" cellspacing="0" width="520" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
    <tr><td style="background:#004643;padding:18px 28px;">
      <span style="font-size:20px;font-weight:800;color:#fff;">Play</span><span style="font-size:20px;font-weight:800;color:#5BA888;">Fund</span>
      <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">${escHtml(club.name)}</span>
    </td></tr>
    <tr><td style="padding:28px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">Payment received</p>
      <h2 style="margin:0 0 12px;font-size:22px;font-weight:800;color:#004643;">$${amount} received for ${escHtml(paidFor)}</h2>
      <p style="margin:0 0 20px;font-size:15px;color:#6B7280;line-height:1.6;">${statusLine}</p>
      <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;border-radius:10px;">
        <tr><td style="padding:16px;">
          <table cellpadding="0" cellspacing="0" width="100%">
            ${breakdown}<tr>
              <td style="font-size:13px;color:#6B7280;">Amount paid</td>
              <td align="right" style="font-size:16px;font-weight:800;color:#004643;">$${amount}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6B7280;padding-top:6px;">Payment method</td>
              <td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${isKlarna ? "Klarna" : paymentMethod === "us_bank_account" ? "Bank transfer" : "Card"}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6B7280;padding-top:6px;">Club</td>
              <td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${escHtml(club.name)}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6B7280;padding-top:6px;">Date</td>
              <td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${chargedAtStr}</td>
            </tr>
            ${stripePaymentIntentId ? `<tr>
              <td style="font-size:13px;color:#6B7280;padding-top:6px;">Transaction ID</td>
              <td align="right" style="font-size:12px;font-weight:700;color:#004643;padding-top:6px;font-family:monospace;">${escHtml(stripePaymentIntentId)}</td>
            </tr>` : ""}
          </table>
        </td></tr>
      </table>
      <p style="margin:16px 0 0;font-size:12px;color:#9CA3AF;text-align:center;">
        This charge was processed by Stripe, PlayFund's payment processor.${stripePaymentIntentId ? ` Keep the transaction ID above if you need to reference this payment with Stripe, your card issuer, or ${escHtml(club.name)}.` : ""}
      </p>
      <p style="margin:8px 0 0;font-size:12px;color:#9CA3AF;text-align:center;">
        Questions about this payment? Reply to this email, contact ${escHtml(club.name)} directly, or reach <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.
      </p>
    </td></tr>
  </table>
  </td></tr></table>
  </body></html>`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${fromName(club.name)} via PlayFund <admin@playfundai.com>`,
        to: [athlete.parent_email],
        subject: planSubject || `Receipt: $${amount} for ${paidFor} at ${club.name}`,
        html
      })
    });
  } catch (e) {
    console.error("Receipt email failed for", athlete.parent_email, e);
  }
}
__name(sendReceiptEmail, "sendReceiptEmail");
async function sendPendingApprovalEmail(env, club, team, athlete) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY || !club.admin_email) return;
  if (await isHardSuppressed(env, club.admin_email)) return;
  const dues = ((team && team.dues_cents) || 0) / 100;
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}
  </style></head><body style="margin:0;padding:0;background:#F4F7F6;">
  <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table cellpadding="0" cellspacing="0" width="520" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
    <tr><td style="background:#004643;padding:18px 28px;">
      <span style="font-size:20px;font-weight:800;color:#fff;">Play</span><span style="font-size:20px;font-weight:800;color:#5BA888;">Fund</span>
      <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">${escHtml(club.name)}</span>
    </td></tr>
    <tr><td style="padding:28px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">New pending athlete</p>
      <h2 style="margin:0 0 12px;font-size:22px;font-weight:800;color:#004643;">${escHtml(athlete.name)} was added by a parent</h2>
      <p style="margin:0 0 20px;font-size:15px;color:#6B7280;line-height:1.6;">
        This athlete was added directly by a parent, not through your team's registration link, so PlayFund can't confirm they're actually on the roster. No payment can be collected for them until you approve or remove them.
      </p>
      <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;border-radius:10px;margin-bottom:20px;">
        <tr><td style="padding:16px;">
          <table cellpadding="0" cellspacing="0" width="100%">
            <tr>
              <td style="font-size:13px;color:#6B7280;">Athlete</td>
              <td align="right" style="font-size:13px;font-weight:700;color:#004643;">${escHtml(athlete.name)}</td>
            </tr>
            ${team ? `<tr><td style="font-size:13px;color:#6B7280;padding-top:6px;">Team</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${escHtml(team.name)}</td></tr>` : ""}
            <tr>
              <td style="font-size:13px;color:#6B7280;padding-top:6px;">Season dues</td>
              <td align="right" style="font-size:16px;font-weight:800;color:#004643;padding-top:6px;">$${dues.toLocaleString()}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6B7280;padding-top:6px;">Parent email</td>
              <td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${escHtml(athlete.parent_email)}</td>
            </tr>
          </table>
        </td></tr>
      </table>
      <p style="margin:0;font-size:12px;color:#9CA3AF;text-align:center;">
        Sign in to PlayFund and open this team's roster to approve or remove them. Questions? Reach <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.
      </p>
    </td></tr>
  </table>
  </td></tr></table>
  </body></html>`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "PlayFund <admin@playfundai.com>",
        to: [club.admin_email],
        reply_to: athlete.parent_email || void 0,
        subject: `${athlete.name} needs your approval before they can pay`,
        html
      })
    });
  } catch (e) {
    console.error("Pending approval email failed for", club.admin_email, e);
  }
}
__name(sendPendingApprovalEmail, "sendPendingApprovalEmail");
// The platform fee is per club (clubs.fee_bps), set by a PlayFund admin.
// DEFAULT_FEE_BPS is only a fallback for a club whose rate was never set --
// it is NOT a published price, and must never be shown to a club as though a
// rate had been agreed with them. Anything customer-facing that would quote a
// percentage before that conversation has happened should show dues instead.
//
// 1000 is PlayFund's standard rate, decided 2026-12-03 (it was 800 from
// 2026-09-16). It is distinct from MIN_FEE_BPS, the floor a rate can never
// go below. A club can be discounted between the two deliberately.
var DEFAULT_FEE_BPS = 1000;
function clubFeeBps(club) {
  return club && club.fee_bps != null ? club.fee_bps : DEFAULT_FEE_BPS;
}
__name(clubFeeBps, "clubFeeBps");
function clubPayoutCents(duesCents, club) {
  return Math.round(duesCents * (1 - clubFeeBps(club) / 1e4));
}
__name(clubPayoutCents, "clubPayoutCents");
// "Can this club actually take money right now?" Both halves matter: a rate
// PlayFund has agreed (fee_agreed_at, see clubFeeBps) and a Stripe account
// that can accept charges. Used to decide whether to send a family a payment
// link at all -- sending one before both are true walks the parent into a
// dead end at checkout, which is a worse experience than waiting.
async function clubCanAcceptPayments(env, club) {
  if (!club || !club.fee_agreed_at) return false;
  if (!club.stripe_account_id) return false;
  try {
    const acctRes = await stripe(env, "GET", `/accounts/${club.stripe_account_id}`);
    if (!acctRes.ok) return false;
    return !!acctRes.data.charges_enabled;
  } catch (e) {
    console.error("clubCanAcceptPayments check failed:", e);
    return false;
  }
}
__name(clubCanAcceptPayments, "clubCanAcceptPayments");
// A club that has finished Stripe but has no agreed rate is fully blocked:
// families hit the checkout gate and the club can't do anything about it,
// because only PlayFund can set the rate. Tell staff the moment it happens
// rather than waiting for someone to notice or a parent to complain.
//
// Idempotency uses the events table rather than a new column, so this needs
// no migration: one club_awaiting_fee row per club, checked before sending.
async function alertIfClubAwaitingFee(env, club) {
  if (!club || !club.id || club.fee_agreed_at) return;
  try {
    const existing = await supabase(
      env,
      "GET",
      `/events?event_name=eq.club_awaiting_fee&club_id=eq.${club.id}&select=id&limit=1`
    );
    if (existing.data?.length) return;
    const RESEND_API_KEY = env.RESEND_API_KEY;
    if (!RESEND_API_KEY) return;
    const where = [club.city, club.state].filter(Boolean).join(", ");
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "PlayFund Alerts <admin@playfundai.com>",
        to: ["admin@playfundai.com"],
        subject: `ACTION NEEDED: set a rate for ${club.name}, families can't pay yet`,
        html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:520px;">
  <p style="margin:0 0 16px;font-size:15px;color:#B42318;"><strong>${escHtml(club.name)}</strong> has finished Stripe onboarding and can accept charges, but no PlayFund rate has been set, so every family is being turned away at checkout.</p>
  <p style="margin:0 0 8px;font-size:14px;color:#374151;">Club code: <strong>${escHtml(club.code || "none")}</strong>${where ? ` &middot; ${escHtml(where)}` : ""}</p>
  <p style="margin:0 0 16px;font-size:14px;color:#374151;">Set the rate in PlayFund Admin \u2192 ${escHtml(club.name)} \u2192 "PlayFund fee for this club". Saving it unlocks payments immediately.</p>
  <p style="margin:0;font-size:12px;color:#9CA3AF;">Sent once per club. The club cannot resolve this themselves.</p>
</div>`
      })
    });
    await supabase(env, "POST", "/events", {
      event_name: "club_awaiting_fee",
      club_id: club.id,
      properties: { code: club.code || null }
    });
  } catch (e) {
    console.error("alertIfClubAwaitingFee failed:", e);
  }
}
__name(alertIfClubAwaitingFee, "alertIfClubAwaitingFee");

async function sendClubWelcomeEmail(env, club, setupUrl) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY || !club.admin_email) return;
  if (await isHardSuppressed(env, club.admin_email)) return;
  // Everything a registrant typed is text, never markup. This email carries
  // the account setup link, so nothing typed into the form may be able to
  // change what surrounds it.
  const esc = escHtml;
  const fmt = (iso) => {
    if (!iso) return null;
    return new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  };
  const adminFirst = (club.admin_name || "there").split(" ")[0];
  const athleteCount = club.athlete_count || 0;
  const feesTotal = club.fees_per_athlete || 0;
  const totalDues = feesTotal * athleteCount;
  // Deliberately no payout figure and no fee percentage here. This email goes
  // out at registration, before any rate has been agreed with this club, so
  // quoting one (previously a hardcoded 5% default) presented an undecided
  // price as settled. Total dues is arithmetic on what they typed, commits to
  // nothing, and still shows the season's size. The real payout appears once
  // a rate exists on the club record.
  // No payout date either. The one that used to be here was the season start
  // plus 14 days, which has nothing to do with when the processor pays.
  const startStr = fmt(club.season_start);
  const endStr = fmt(club.season_end);
  const seasonDates = startStr && endStr ? `${startStr} to ${endStr}` : startStr || endStr || "TBD";
  const cityVal = club.city || "";
  const stateVal = club.state || "";
  const location = cityVal && stateVal && !cityVal.includes(stateVal) ? `${cityVal}, ${stateVal}` : cityVal || stateVal || "TBD";
  const duesStr = feesTotal > 0 ? `$${feesTotal.toLocaleString()}` : "TBD, set after signing in";
  const totalStr = totalDues > 0 ? `$${totalDues.toLocaleString()}` : "TBD";

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;}
    body{margin:0;padding:0;background-color:#F4F7F6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;}
  </style></head><body style="margin:0;padding:0;background-color:#F4F7F6;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="560" style="background-color:#FFFFFF;border-radius:16px;overflow:hidden;box-shadow:0 2px 16px rgba(0,0,0,0.08);">
    <tr><td style="background-color:#004643;padding:20px 32px;">
      <span style="font-size:22px;font-weight:800;color:#FFFFFF;">Play</span><span style="font-size:22px;font-weight:800;color:#5BA888;">Fund</span>
      <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">Club Registration</span>
    </td></tr>
    <tr><td style="padding:36px 32px 28px;border-bottom:1px solid #E8EDEC;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">You're all set</p>
      <h1 style="margin:0 0 12px;font-size:28px;font-weight:800;color:#004643;line-height:1.2;">${esc(adminFirst)}, ${esc(club.name)} is registered.</h1>
      <p style="margin:0;font-size:15px;color:#6B7280;line-height:1.6;">Set up your account below to connect your bank and start collecting, no call needed. Here's what you submitted.</p>
    </td></tr>
    <tr><td style="padding:0;background-color:#004643;">
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
        <tr><td style="padding:24px 32px 24px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">Season dues to collect</p>
          <p style="margin:0 0 6px;font-size:48px;font-weight:800;color:#FFFFFF;line-height:1;">${totalStr}</p>
          <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.6);">${athleteCount} athletes &middot; illustrative, based on what you entered</p>
        </td></tr>
      </table>
    </td></tr>
    <tr><td style="padding:24px 32px;border-bottom:1px solid #E8EDEC;">
      <p style="margin:0 0 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#9CA3AF;">What you submitted</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
        <tr><td style="padding:9px 0;border-bottom:1px solid #E8EDEC;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-size:13px;color:#6B7280;">Club name</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;">${esc(club.name)}</td></tr></table></td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #E8EDEC;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-size:13px;color:#6B7280;">Sport</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;">${esc(club.sport || "TBD")}</td></tr></table></td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #E8EDEC;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-size:13px;color:#6B7280;">Location</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;">${esc(location)}</td></tr></table></td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #E8EDEC;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-size:13px;color:#6B7280;">Season</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;">${seasonDates}</td></tr></table></td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #E8EDEC;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-size:13px;color:#6B7280;">Athletes</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;">${athleteCount || "TBD"}</td></tr></table></td></tr>
        <tr><td style="padding:9px 0;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-size:13px;color:#6B7280;">Season dues per athlete</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;">${duesStr}</td></tr></table></td></tr>
      </table>
    </td></tr>
    <tr><td align="center" style="padding:24px 32px;border-bottom:1px solid #E8EDEC;">
      <p style="margin:0 0 14px;font-size:14px;color:#6B7280;line-height:1.5;">Start by setting up your dashboard login, it only takes a minute.</p>
      ${setupUrl ? `<a href="${setupUrl}" style="display:inline-block;background-color:#004643;color:#FFFFFF;text-decoration:none;font-size:15px;font-weight:700;padding:14px 36px;border-radius:10px;letter-spacing:0.02em;">Set up your account</a>
      <p style="margin:12px 0 0;font-size:11px;color:#9CA3AF;">This link expires in 24 hours. Contact us if it's expired.</p>` : `<p style="margin:0;font-size:13px;color:#9CA3AF;">We'll follow up separately with your setup link.</p>`}
    </td></tr>
    <tr><td style="padding:24px 32px;border-bottom:1px solid #E8EDEC;">
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
        <td style="padding:16px;background-color:#F4F7F6;border-radius:12px;">
          <p style="margin:0 0 5px;font-size:13px;font-weight:700;color:#004643;">Have these ready when you connect your bank</p>
          <p style="margin:0;font-size:13px;color:#6B7280;line-height:1.6;">&bull; Club EIN (Employer Identification Number)<br>&bull; Bank account and routing number<br>&bull; Your team roster with parent emails</p>
        </td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:28px 32px;">
      <p style="margin:0 0 4px;font-size:14px;color:#6B7280;">Questions? Just reply to this email.</p>
      <p style="margin:0;font-size:14px;font-weight:700;color:#004643;">The PlayFund Team</p>
      <p style="margin:0;font-size:13px;color:#9CA3AF;"><a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a></p>
    </td></tr>
  </table>
  </td></tr></table>
  </body></html>`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "PlayFund <admin@playfundai.com>",
        to: [club.admin_email],
        subject: `Welcome to PlayFund, ${club.name}`,
        html
      })
    });
  } catch (e) {
    console.error("Club welcome email failed for", club.admin_email, e);
  }
}
__name(sendClubWelcomeEmail, "sendClubWelcomeEmail");
async function sendInternalClubAlert(env, club, inviteError) {
  const RESEND_API_KEY = env.RESEND_API_KEY;
  if (!RESEND_API_KEY) return;
  const dues = club.fees_per_athlete || 0;
  const athletes = club.athlete_count || 0;
  const totalDues = dues * athletes;
  const feeBps = clubFeeBps(club);
  const payout = Math.round(totalDues * (1 - feeBps / 1e4));
  const cityVal = club.city || "";
  const stateVal = club.state || "";
  const location = cityVal && stateVal && !cityVal.includes(stateVal) ? `${cityVal}, ${stateVal}` : cityVal || stateVal || "Not provided";
  const fmt = (iso) => {
    if (!iso) return "Not provided";
    return new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  };
  const seasonDates = club.season_start || club.season_end ? `${fmt(club.season_start)} to ${fmt(club.season_end)}` : "Not provided";
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}
    table{width:100%;border-collapse:collapse;}
    td{padding:9px 0;font-size:14px;border-bottom:1px solid #E8EDEC;}
    td:last-child{text-align:right;font-weight:700;color:#004643;}
    td:first-child{color:#6B7280;}
  </style></head><body>
  <div style="max-width:520px;margin:32px auto;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
    <div style="background:#004643;padding:18px 28px;">
      <span style="font-size:20px;font-weight:800;color:#fff;">Play</span><span style="font-size:20px;font-weight:800;color:#5BA888;">Fund</span>
      <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">New club registration</span>
    </div>
    <div style="padding:24px 28px;">
      <p style="margin:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#5BA888;">New club signed up</p>
      <h2 style="margin:0 0 4px;font-size:22px;font-weight:800;color:#004643;">${escHtml(club.name)}</h2>
      <p style="margin:0 0 20px;font-size:14px;color:#6B7280;">Submitted ${(/* @__PURE__ */ new Date()).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })}</p>
      <p style="margin:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#5BA888;">Estimated payout</p>
      <div style="font-size:36px;font-weight:800;color:#004643;margin:8px 0 4px;">$${payout > 0 ? payout.toLocaleString() : "TBD"}</div>
      <p style="font-size:13px;color:#9CA3AF;margin:0 0 20px;">${athletes} athletes &middot; ${payout > 0 ? "$" + totalDues.toLocaleString() : "TBD"} total dues</p>
      <table>
        <tr><td>Contact</td><td>${escHtml(club.admin_name || "unknown")} (${escHtml(club.admin_email || "no email")})</td></tr>
        <tr><td>Sport</td><td>${escHtml(club.sport || "unknown")}</td></tr>
        <tr><td>Location</td><td>${escHtml(location)}</td></tr>
        <tr><td>Season</td><td>${escHtml(seasonDates)}</td></tr>
        <tr><td>Athletes</td><td>${athletes || "unknown"}</td></tr>
        <tr><td>Dues per athlete</td><td>${dues > 0 ? "$" + dues.toLocaleString() : "unknown"}</td></tr>
        <tr><td>Club code</td><td style="font-family:monospace;">${escHtml(club.code || "unknown")}</td></tr>
      </table>
      <div style="margin-top:20px;padding:14px;background:#F4F7F6;border-radius:10px;">
        <p style="margin:0 0 4px;font-size:13px;font-weight:700;color:#004643;">Next step: reach out within 1 business day</p>
        <p style="margin:0;font-size:13px;color:#6B7280;">Reply to ${escHtml(club.admin_email || "the club")} to schedule the onboarding call. They need EIN and bank details.</p>
      </div>
    </div>
  </div>
  </body></html>`;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "PlayFund Alerts <admin@playfundai.com>",
        to: ["admin@playfundai.com"],
        subject: inviteError
          ? `ACTION NEEDED: setup link failed for ${club.name} (${location})`
          : `New club: ${club.name} (${location}), est. $${payout > 0 ? payout.toLocaleString() : "TBD"} payout`,
        html: inviteError
          ? `<p style="margin:0 0 16px;font-family:sans-serif;font-size:14px;color:#B42318;"><strong>Their welcome email went out with no setup link.</strong> They can't get into their account until someone sends them one. Error: ${escHtml(inviteError)}</p>${html}`
          : html
      })
    });
  } catch (e) {
    console.error("Internal club alert failed", e);
  }
}
__name(sendInternalClubAlert, "sendInternalClubAlert");
async function runScheduledReminders(env) {
  const clubsRes = await supabase(
    env,
    "GET",
    "/clubs?reminders_enabled=eq.true&select=id,name,code,reminder_pre_due_days,reminder_recurring_interval_days"
  );
  const clubs = clubsRes.data || [];
  let totalSent = 0;
  const errors = [];
  for (const club of clubs) {
    const teamsRes = await supabase(
      env,
      "GET",
      `/teams?club_id=eq.${club.id}&active=eq.true&dues_due_date=not.is.null&select=id,name,dues_cents,dues_due_date,fees`
    );
    const teams = teamsRes.data || [];
    for (const team of teams) {
      const athRes = await supabase(
        env,
        "GET",
        `/athletes?team_id=eq.${team.id}&select=id,name,parent_email,payment_status,last_reminder_sent_at,bank_pending_at&or=(payment_status.eq.unpaid,payment_status.is.null)`
      );
      // A family whose bank payment is on its way is not reminded.
      const athletes = (athRes.data || []).filter((a) => !bankClearing(a));
      const today = new Date((/* @__PURE__ */ new Date()).toISOString().slice(0, 10) + "T00:00:00Z");
      const due = new Date(team.dues_due_date + "T00:00:00Z");
      const daysUntilDue = Math.round((due - today) / 864e5);
      for (const athlete of athletes) {
        if (!athlete.parent_email) continue;
        let eligible = false;
        if (club.reminder_pre_due_days != null && daysUntilDue === club.reminder_pre_due_days && !athlete.last_reminder_sent_at) {
          eligible = true;
        }
        if (!eligible && club.reminder_recurring_interval_days && daysUntilDue < 0) {
          if (!athlete.last_reminder_sent_at) {
            eligible = true;
          } else {
            const daysSinceLast = Math.floor((Date.now() - new Date(athlete.last_reminder_sent_at).getTime()) / 864e5);
            if (daysSinceLast >= club.reminder_recurring_interval_days) eligible = true;
          }
        }
        if (eligible) {
          const r = await sendReminderEmail(env, club, team, athlete);
          if (r.ok) totalSent++;
          else errors.push({ athlete: athlete.name, email: athlete.parent_email, error: r.error || "unknown" });
        }
      }
    }
  }
  console.log(`Scheduled reminders: sent ${totalSent}`);
  return { sent: totalSent, errors };
}
__name(runScheduledReminders, "runScheduledReminders");
// ---------------------------------------------------------------------------
// Weekly metrics digest. Sent to admin@playfundai.com on Mondays, and on
// demand through POST /admin/send-weekly-metrics.
//
// The counting happens in Postgres (weekly_metrics, see
// migrations/2026-12-27-weekly-metrics-test-and-customer.sql) because the worker reaches
// Supabase through PostgREST, which cannot GROUP BY. This file only formats
// what comes back.
// ---------------------------------------------------------------------------

// Must match the weekly entry in worker/wrangler.toml. Mondays, 14:00 UTC,
// which is 10am New York in summer and 9am in winter.
var WEEKLY_METRICS_CRON = "0 14 * * 1";

var METRIC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function metricDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "?";
  return `${METRIC_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
__name(metricDate, "metricDate");

// Workers ship ICU, but a digest that renders identically wherever it is built
// is worth more than locale awareness in an internal email.
function metricNum(n) {
  return String(Number(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
__name(metricNum, "metricNum");

function buildWeeklyMetricsHtml(data) {
  const esc = escHtml;
  const n = (v) => Number(v || 0);

  const period = data.period || {};
  const site = data.site || {};
  const email = data.email || {};
  const app = Array.isArray(data.app) ? data.app : [];
  const sNow = site.now || {}, sPrev = site.prev || {};
  const eNow = email.now || {}, ePrev = email.prev || {};

  const tile = (label, value, prev) => ({ label, value, prev });

  // Equal thirds, stated three ways because email clients disagree about which
  // one they honour. Left to size themselves, the cells take their content's
  // width and "Unique opens" comes out half again as wide as "Sent".
  const tiles = (cells) => `<table style="width:100%;border-collapse:separate;border-spacing:0;margin:0 0 6px;table-layout:fixed;"><tr>${cells.map((c, i) => `<td width="33%" style="width:33.33%;padding:0 ${i === cells.length - 1 ? "0" : "10px"} 10px 0;vertical-align:top;">
      <div style="border:1px solid #E5E7EB;border-radius:10px;padding:13px 14px;">
        <div style="font-size:12px;color:#6B7280;line-height:1.3;">${esc(c.label)}</div>
        <div style="font-size:25px;color:#004643;font-weight:600;line-height:1.15;margin:3px 0 2px;">${metricNum(c.value)}</div>
        <div style="font-size:12px;color:#9CA3AF;">was ${metricNum(c.prev)}</div>
      </div></td>`).join("")}</tr></table>`;

  // Cells arrive escaped by the caller, because some of them carry markup.
  const table = (headers, rows, empty) => {
    if (!rows.length) return `<p style="margin:0 0 20px;font-size:13px;color:#9CA3AF;">${esc(empty)}</p>`;
    const th = headers.map((h, i) => `<th style="text-align:${i === 0 ? "left" : "right"};padding:6px 0 6px ${i === 0 ? "0" : "14px"};font-size:12px;color:#9CA3AF;font-weight:500;border-bottom:1px solid #E5E7EB;">${esc(h)}</th>`).join("");
    const tr = rows.map((cells) => `<tr>${cells.map((c, i) => `<td style="text-align:${i === 0 ? "left" : "right"};padding:7px 0 7px ${i === 0 ? "0" : "14px"};font-size:13px;color:#374151;border-bottom:1px solid #F3F4F6;">${c}</td>`).join("")}</tr>`).join("");
    return `<table style="width:100%;border-collapse:collapse;margin:0 0 22px;"><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table>`;
  };

  const heading = (t) => `<h2 style="margin:26px 0 12px;font-size:15px;color:#004643;">${esc(t)}</h2>`;

  // Unique opens over sends, both inside the window. Opens can belong to mail
  // sent before the window opened, so this is not a cohort rate and can pass
  // 100% in a quiet week. Said plainly in the footnote rather than clamped.
  const openRate = n(eNow.sent) > 0
    ? Math.round(100 * n(eNow.unique_opened) / n(eNow.sent)) + "%"
    : null;

  const notes = [];
  if (n(eNow.sent) === 0 && (n(eNow.opened) > 0 || n(eNow.clicked) > 0)) {
    notes.push("Opens or clicks arrived with no sends counted. Sends are recorded at the point we call Resend, which started recently, so email rates are not meaningful until a full week has passed.");
  }
  if (n(eNow.delivered) === 0 && n(eNow.sent) > 0) {
    notes.push("No delivery events. Resend accepted the mail, but its email.delivered webhook does not appear to be subscribed, so accepted and delivered cannot be told apart here.");
  }
  if (openRate) {
    notes.push("Open rate is unique opens in this window over sends in this window. An open can belong to mail sent earlier, so a quiet week can read above 100%.");
  }
  notes.push("Opens depend on the reader loading images, so they undercount. Clicks do not.");

  const siteRows = (site.pages || []).map((r) => [esc(r.path || "(none)"), metricNum(r.views), metricNum(r.visitors)]);
  const clickRows = (site.clicks || []).map((r) => [esc(r.label || "(no label)"), esc(r.path || ""), metricNum(r.clicks)]);
  const refRows = (site.referrers || []).map((r) => [esc(r.source), metricNum(r.visitors)]);
  const kindRows = (email.by_kind || []).map((r) => [
    esc(r.kind),
    metricNum(r.sent),
    metricNum(r.unique_opened),
    metricNum(r.clicked),
    n(r.bounced) > 0 ? `<span style="color:#B42318;">${metricNum(r.bounced)}</span>` : "0"
  ]);

  // Customers and our own testing apart. The database started telling them
  // apart with migrations/2026-12-27-weekly-metrics-test-and-customer.sql.
  // Until that is applied the counts are everyone together, and the email
  // says so.
  const split = Array.isArray(data.payments);
  const INQUIRY_EVENTS = ["site_contact_submitted", "parent_request_submitted", "club_registered"];
  const appRows = split
    ? app.filter((r) => !INQUIRY_EVENTS.includes(r.event_name))
        .map((r) => [esc(r.event_name), metricNum(r.customer), metricNum(r.test), metricNum(r.unknown), metricNum(r.prev_customer)])
    : app.map((r) => [esc(r.event_name), metricNum(r.n), metricNum(r.prev_n)]);
  const PAYMENT_LABELS = { settled: "Settled", refunded: "Settled, then refunded", clearing: "Bank payment clearing now", failed: "Failed" };
  const payRows = split
    ? data.payments.map((r) => [esc(PAYMENT_LABELS[r.state] || r.state), metricNum(r.customer), metricNum(r.test), metricNum(r.unknown), r.state === "clearing" ? "" : metricNum(r.prev_customer)])
    : [];
  const inquiries = data.inquiries || {};
  const INQUIRY_LABELS = { parent: "Parent requests", club: "Club inquiries", club_signup: "Club sign-ups" };
  const inquiryRows = (inquiries.totals || []).map((r) => [esc(INQUIRY_LABELS[r.kind] || r.kind), metricNum(r.customer), metricNum(r.test), metricNum(r.prev_customer)]);
  const inquirySourceRows = (inquiries.sources || []).map((r) => [esc(INQUIRY_LABELS[r.kind] || r.kind), esc(r.source), esc(r.campaign || ""), metricNum(r.n)]);
  if (split) {
    notes.unshift(
      "Test is anything at a club marked as a test club, any session with a staff sign-in, a preview copy of the site, or a visit opened with ?utm_source=playfund-test. No club means the session never reached a club, so it is not counted as a customer.",
      "Settled is what the payment processor reported as paid. checkout_completed and checkout_bank_submitted only mean the parent finished the payment page."
    );
    if (n(data.test_clubs) === 0) notes.unshift("No club is marked as a test club, so testing at a club is being counted as customers.");
  } else {
    notes.unshift("Our own testing is included in every number here. The database change that tells it apart has not been applied.");
  }

  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:600px;color:#374151;">
  <p style="margin:0 0 2px;font-size:19px;color:#004643;font-weight:600;">PlayFund weekly metrics</p>
  <p style="margin:0 0 4px;font-size:13px;color:#6B7280;">${esc(metricDate(period.start))} to ${esc(metricDate(period.end))}, against the ${n(period.days)} days before it.</p>

  ${split ? `${heading("Payments")}
  ${table(["State", "Customers", "Test", "No club", "Customers, week before"], payRows, "No payments this week.")}
  ${heading("Inquiries")}
  ${table(["Type", "Customers", "Test", "Customers, week before"], inquiryRows, "No inquiries this week.")}
  <p style="margin:0 0 6px;font-size:13px;color:#6B7280;">Where inquiries came from</p>
  ${table(["Type", "Source", "Campaign", "Inquiries"], inquirySourceRows, "No inquiries this week.")}` : ""}

  ${heading("Website")}
  ${tiles([
    tile("Visitors", sNow.visitors, sPrev.visitors),
    tile("Page views", sNow.page_views, sPrev.page_views),
    tile("Clicks", sNow.clicks, sPrev.clicks)
  ])}
  ${split ? `<p style="margin:6px 0 0;font-size:13px;color:#6B7280;">Our own visits left out: ${metricNum(sNow.test_visitors)}.</p>` : ""}
  <p style="margin:14px 0 6px;font-size:13px;color:#6B7280;">Pages</p>
  ${table(["Page", "Views", "Visitors"], siteRows, "No page views this week.")}
  <p style="margin:0 0 6px;font-size:13px;color:#6B7280;">Clicks</p>
  ${table(["Label", "Page", "Clicks"], clickRows, "No clicks this week.")}
  <p style="margin:0 0 6px;font-size:13px;color:#6B7280;">Where visitors came from</p>
  ${table(["Source", "Visitors"], refRows, "No referrers this week.")}

  ${heading("Email")}
  ${tiles([
    tile("Sent", eNow.sent, ePrev.sent),
    tile("Unique opens", eNow.unique_opened, ePrev.unique_opened),
    tile("Clicked", eNow.clicked, ePrev.clicked)
  ])}
  ${tiles([
    tile("Delivered", eNow.delivered, ePrev.delivered),
    tile("Bounced", eNow.bounced, ePrev.bounced),
    tile("Spam reports", eNow.complained, ePrev.complained)
  ])}
  ${openRate ? `<p style="margin:10px 0 0;font-size:14px;color:#004643;">Open rate <strong>${esc(openRate)}</strong>, from ${metricNum(eNow.unique_opened)} of ${metricNum(eNow.sent)} sends.</p>` : ""}
  <p style="margin:18px 0 6px;font-size:13px;color:#6B7280;">By type of mail</p>
  ${table(["Type", "Sent", "Unique opens", "Clicked", "Bounced"], kindRows, "No email activity this week.")}

  ${heading("Product")}
  ${table(split ? ["Event", "Customers", "Test", "No club", "Customers, week before"] : ["Event", "This week", "Week before"], appRows, "No product events this week.")}

  <div style="margin:26px 0 0;padding:14px;border-radius:8px;background:#F9FAFB;">
    ${notes.map((t) => `<p style="margin:0 0 8px;font-size:12px;color:#6B7280;line-height:1.5;">${esc(t)}</p>`).join("")}
    <p style="margin:0;font-size:12px;color:#9CA3AF;line-height:1.5;">Counted from the events table. Run <span style="font-family:ui-monospace,Menlo,monospace;">tools/pf-analytics</span> for the same site numbers on demand.</p>
  </div>
</div>`;
}
__name(buildWeeklyMetricsHtml, "buildWeeklyMetricsHtml");

async function runWeeklyMetrics(env, days) {
  const p_days = Number(days) > 0 ? Number(days) : 7;
  if (!env.RESEND_API_KEY) {
    console.error("Weekly metrics: RESEND_API_KEY is not set, nothing sent");
    return { ok: false, error: "RESEND_API_KEY not set" };
  }

  const res = await supabase(env, "POST", "/rpc/weekly_metrics", { p_days });
  if (!res.ok) {
    console.error(`Weekly metrics: weekly_metrics() failed, http=${res.status} body=${JSON.stringify(res.data)}`);
    return { ok: false, error: `rpc ${res.status}` };
  }
  // PostgREST returns a scalar jsonb result as the body itself. Tolerating the
  // single-row-array shape too costs one line and removes a way for this to
  // break on an upgrade.
  const data = Array.isArray(res.data) ? res.data[0] : res.data;
  if (!data || typeof data !== "object") {
    console.error(`Weekly metrics: unexpected rpc shape: ${JSON.stringify(res.data).slice(0, 300)}`);
    return { ok: false, error: "unexpected rpc shape" };
  }

  const period = data.period || {};
  const subject = `PlayFund weekly metrics, ${metricDate(period.start)} to ${metricDate(period.end)}`;
  const sent = await resendSend(env, {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: "PlayFund Metrics <admin@playfundai.com>",
      to: ["admin@playfundai.com"],
      subject,
      html: buildWeeklyMetricsHtml(data)
    })
  });
  if (!sent.ok) return { ok: false, error: sent.error || "send failed" };

  const s = data.site?.now || {}, e = data.email?.now || {};
  console.log(`Weekly metrics sent: visitors=${s.visitors || 0} page_views=${s.page_views || 0} clicks=${s.clicks || 0} emails_sent=${e.sent || 0} unique_opens=${e.unique_opened || 0}`);
  return { ok: true, subject, summary: { site: s, email: e } };
}
__name(runWeeklyMetrics, "runWeeklyMetrics");

// ---------------------------------------------------------------------------
// The four-payment plan run by PlayFund for a club.
//
// A parent pays the dues in four payments, two weeks apart. The first is
// taken in checkout when the parent agrees to the plan terms, and saves the
// card. The daily run charges the rest, sends a reminder before each one,
// tries a declined charge again, and pauses the plan when a payment is still
// unpaid after the grace period. Every plan email carries a signed link the
// parent can use to pay a payment themselves or change the card.
//
// The plan is off for a club until staff switch it on
// (clubs.playfund_plan_enabled), and the tables it uses arrive with
// migrations/2026-12-12-playfund-plan.sql. Every read of that column or
// those tables treats a failure as "the plan is off".
//
// One payment is never taken twice by this code. Before the daily run
// charges a payment it closes any checkout page still open for it, and
// looks up any earlier charge whose outcome it does not know. A payment
// that arrives and cannot be written down in full is answered with an
// error, so the processor delivers it again. If a payment is taken twice
// all the same, it is recorded and staff are told. Code never refunds.
//
// The numbers live in plan-config.js and the arithmetic in plan.js.
//
// Refunds when a child leaves partway through a plan are not handled here.
// That is not decided, and staff handle it by hand.
// ---------------------------------------------------------------------------

// Must match the plan entry in worker/wrangler.toml. On the hour from 14:00
// to 18:00 UTC, which is 9 a.m. to 1 p.m. US Eastern in winter and 10 a.m.
// to 2 p.m. in summer: after the reminder emails, and inside the hours plan
// emails may go, all year. Each run takes up what the one before left.
var PLAN_SWEEP_CRON = "0 14-18 * * *";
// The UTC hour of the day's last run.
var PLAN_LAST_RUN_UTC_HOUR = 18;

// An id on its way into a database query or a link.
const PLAN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// How many ids go into one database query, and how many rows come back in
// one page.
const PLAN_ID_CHUNK = 40;
const PLAN_PAGE_ROWS = 500;
const PLAN_MAX_PAGES = 40;

// A plan write that did not happen. Whoever catches it must not carry on as
// though it had.
class PlanWriteError extends Error {}
// A payment that another report of the same payment has already put on
// record, or is putting on record this moment.
class PlanAlreadyRecorded extends Error {}
// Whether the database refused a write because the row would be a second
// one where only one is allowed. Once the index of
// migrations/2026-12-13-payments-one-succeeded-per-intent.sql is there,
// that is how a second succeeded row for one payment is answered. Before
// it is, this is never true for the payments table.
function uniqueRefusal(res) {
  return !!res && res.status === 409 && !!res.data && res.data.code === "23505";
}
__name(uniqueRefusal, "uniqueRefusal");
function planMust(res, what) {
  if (!res || !res.ok) throw new PlanWriteError(`${what}: http=${res ? res.status : "none"}`);
  return res;
}
__name(planMust, "planMust");

// A write that reports the rows it changed, so the caller can tell whether
// a conditional update matched. Null when the write failed, an empty list
// when it matched nothing.
async function supabaseReturning(env, method, path, body) {
  countRequest(env);
  try {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
      method,
      headers: {
        "apikey": env.SUPABASE_SERVICE_KEY,
        "Authorization": `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        "Prefer": "return=representation"
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data) ? data : null;
  } catch (e) {
    return null;
  }
}
__name(supabaseReturning, "supabaseReturning");
// Rows whose `column` is one of `ids`, asked for a bounded number of ids at
// a time. Null when any part cannot be read.
async function selectIn(env, table, column, ids, select, extra = "") {
  const unique = [...new Set(ids)];
  const rows = [];
  for (let i = 0; i < unique.length; i += PLAN_ID_CHUNK) {
    const res = await supabase(env, "GET", `/${table}?${column}=in.(${unique.slice(i, i + PLAN_ID_CHUNK).join(",")})&select=${select}${extra}`);
    if (!res.ok || !Array.isArray(res.data)) return null;
    rows.push(...res.data);
  }
  return rows;
}
__name(selectIn, "selectIn");
// Every row a query matches, read a page at a time. `path` already carries
// a "?". Null when a page cannot be read or there are too many pages.
async function selectAll(env, path) {
  const rows = [];
  for (let page = 0; page < PLAN_MAX_PAGES; page++) {
    const res = await supabase(env, "GET", `${path}&order=id.asc&limit=${PLAN_PAGE_ROWS}&offset=${page * PLAN_PAGE_ROWS}`);
    if (!res.ok || !Array.isArray(res.data)) return null;
    rows.push(...res.data);
    if (res.data.length < PLAN_PAGE_ROWS) return rows;
  }
  return null;
}
__name(selectAll, "selectAll");
const byNumber = (a, b) => a.number - b.number;
// Whether staff have switched the plan on for a club. Read on its own so
// that a failure here, such as the column not being there yet, leaves the
// rest of the club's record readable and the plan off.
async function clubPlanEnabled(env, clubId) {
  try {
    const res = await supabase(env, "GET", `/clubs?select=playfund_plan_enabled&id=eq.${clubId}`);
    return res.ok && Array.isArray(res.data) && res.data[0]?.playfund_plan_enabled === true;
  } catch (e) {
    return false;
  }
}
__name(clubPlanEnabled, "clubPlanEnabled");
// What a page needs to offer the plan, or null when the club has it off.
// Whether staff have switched on paying this club in full at the start of
// each plan. Read by itself, so a database without the column reads as off.
async function clubPaidUpfront(env, clubId) {
  try {
    const res = await supabase(env, "GET", `/clubs?select=plan_upfront_enabled&id=eq.${clubId}`);
    return res.ok && Array.isArray(res.data) && res.data[0]?.plan_upfront_enabled === true;
  } catch (e) {
    return false;
  }
}
__name(clubPaidUpfront, "clubPaidUpfront");
async function clubPlanOffer(env, clubId) {
  if (!(await clubPlanEnabled(env, clubId))) return null;
  const upfront = await clubPaidUpfront(env, clubId);
  return {
    enabled: true,
    // The parent is told who the later payments are owed to.
    ...(upfront ? { club_paid_upfront: true } : {}),
    max_amount_cents: PLAN_MAX_AMOUNT_CENTS,
    payments: PLAN_PAYMENTS,
    spacing_days: PLAN_SPACING_DAYS,
    terms_version: PLAN_TERMS_VERSION
  };
}
__name(clubPlanOffer, "clubPlanOffer");
// The club's rate on a plan payment: its own agreed rate, the same one it
// pays on installments.
function planFeeBps(club) {
  return club && club.fee_bps != null ? club.fee_bps : Math.round(KLARNA_PERCENT * 1e4);
}
__name(planFeeBps, "planFeeBps");
// The rate a plan's payments are charged at: the club's rate on the day the
// plan was made, which is kept on the plan.
function planRate(plan, club) {
  return Number.isInteger(plan.fee_bps) ? plan.fee_bps : planFeeBps(club);
}
__name(planRate, "planRate");
function planMoney(cents) {
  return "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
__name(planMoney, "planMoney");
// "2026-12-25" as "Dec 25, 2026".
function planDate(iso) {
  const d = new Date(iso + "T12:00:00Z");
  if (isNaN(d)) return String(iso);
  return `${METRIC_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}
__name(planDate, "planDate");
// "a, b and c".
function planListOf(items) {
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : items.join("");
}
__name(planListOf, "planListOf");
function processorId(value) {
  if (typeof value === "string") return value;
  return value && typeof value.id === "string" ? value.id : null;
}
__name(processorId, "processorId");
// A plan as a parent's page may see it. No processor references.
function planForPage(plan, installments) {
  return {
    status: plan.status,
    total_cents: plan.total_cents,
    terms_version: plan.terms_version,
    installments: installments.map((i) => ({
      number: i.number,
      amount_cents: i.amount_cents,
      due_date: i.due_date,
      status: i.status
    }))
  };
}
__name(planForPage, "planForPage");
// A plan and its four payments. Null when there is no such plan. Throws
// when the database cannot be read, so the two are never confused.
async function readPlan(env, planId) {
  if (!PLAN_ID_RE.test(String(planId))) return null;
  const planRes = await supabase(env, "GET", `/payment_plans?id=eq.${planId}&select=*`);
  if (!planRes.ok || !Array.isArray(planRes.data)) throw new PlanWriteError(`plan ${planId} could not be read: http=${planRes.status}`);
  if (!planRes.data[0]) return null;
  const instRes = await supabase(env, "GET", `/plan_installments?plan_id=eq.${planId}&select=*&order=number.asc`);
  if (!instRes.ok || !Array.isArray(instRes.data)) throw new PlanWriteError(`plan ${planId} payments could not be read: http=${instRes.status}`);
  return { plan: planRes.data[0], installments: instRes.data };
}
__name(readPlan, "readPlan");
// The same, with null for a plan that cannot be read for any reason.
async function loadPlan(env, planId) {
  try {
    return await readPlan(env, planId);
  } catch (e) {
    return null;
  }
}
__name(loadPlan, "loadPlan");
// The same, with the athlete and the club the plan belongs to.
async function loadPlanContext(env, planId) {
  const loaded = await loadPlan(env, planId);
  if (!loaded) return null;
  const [athleteRes, clubRes] = await Promise.all([
    supabase(env, "GET", `/athletes?id=eq.${loaded.plan.athlete_id}&select=id,name,team_id,club_id,parent_email,payment_status`),
    supabase(env, "GET", `/clubs?id=eq.${loaded.plan.club_id}&select=id,name,code,stripe_account_id,fee_bps`)
  ]);
  const athlete = athleteRes.data?.[0];
  const club = clubRes.data?.[0];
  if (!athlete || !club) return null;
  return { ...loaded, athlete, club };
}
__name(loadPlanContext, "loadPlanContext");
// What a roster needs to know about each athlete's plan, by athlete id:
// its status, how many of its payments are made, what they add up to, and
// the club's share of them at the plan's own rate. Only plans that are
// running or finished are counted. An empty map when the plan tables
// cannot be read, so a roster still loads.
async function planRosterFigures(env, clubIds) {
  const figures = new Map();
  try {
    if (!clubIds.length) return figures;
    const plans = await selectIn(env, "payment_plans", "club_id", clubIds, "id,athlete_id,club_id,status,fee_bps,created_at", "&status=in.(active,paused,complete)");
    if (!plans || !plans.length) return figures;
    const clubs = await selectIn(env, "clubs", "id", plans.map((p) => p.club_id), "id,fee_bps");
    const paid = await selectIn(env, "plan_installments", "plan_id", plans.map((p) => p.id), "plan_id,amount_cents", "&status=eq.paid");
    if (!clubs || !paid) return figures;
    // What a club was sent at the start for payments not made yet. Read by
    // itself, so a database without the columns still gives the rest.
    let ahead = [];
    try {
      ahead = await selectIn(env, "plan_installments", "plan_id", plans.map((p) => p.id), "plan_id,advance_cents", "&advance_transfer_id=not.is.null&status=neq.paid") || [];
    } catch (e) {
      ahead = [];
    }
    // The newest plan of each athlete.
    plans.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    for (const plan of plans) {
      if (figures.has(plan.athlete_id)) continue;
      const rate = planRate(plan, clubs.find((c) => c.id === plan.club_id));
      const own = paid.filter((i) => i.plan_id === plan.id);
      figures.set(plan.athlete_id, {
        status: plan.status,
        payments: PLAN_PAYMENTS,
        paid_count: own.length,
        paid_cents: own.reduce((sum, i) => sum + i.amount_cents, 0),
        club_share_paid_cents: own.reduce((sum, i) => sum + i.amount_cents - installmentFeeCents(i.amount_cents, rate), 0) +
          ahead.filter((i) => i.plan_id === plan.id).reduce((sum, i) => sum + (Number.isInteger(i.advance_cents) ? i.advance_cents : 0), 0)
      });
    }
  } catch (e) {
    figures.clear();
  }
  return figures;
}
__name(planRosterFigures, "planRosterFigures");
// Whether an athlete counts as funded on a club's screens, and the club's
// share for them. An athlete on a running plan is funded, and so is one
// whose plan is finished, but the club's share is only of the plan
// payments actually made. A paused plan is not funded.
const FUNDED_PAYMENT_STATUSES = ["paid_full", "bnpl_active", "bnpl_complete", "plan_active"];
function athleteClubShareCents(athlete, duesCents, club, figures) {
  // Refunded in full: the club's share went back with it.
  if (athlete.refund_full === true) return 0;
  const plan = figures.get(athlete.id);
  if (athlete.payment_status === "plan_active" || athlete.payment_status === "plan_paused") {
    return plan ? plan.club_share_paid_cents : 0;
  }
  if (!FUNDED_PAYMENT_STATUSES.includes(athlete.payment_status)) return 0;
  if (plan && plan.status === "complete" && athlete.payment_status === "paid_full") return plan.club_share_paid_cents;
  return clubPayoutCents(duesCents, club);
}
__name(athleteClubShareCents, "athleteClubShareCents");
// What has been refunded on each athlete's payments, for the athletes that
// have had a refund: { refunded_cents, refund_full }. refund_full is true
// when everything the family paid has gone back. An empty map when the
// payments cannot be read, so a roster still loads without it.
async function refundsByAthlete(env, athleteIds) {
  const found = new Map();
  if (!athleteIds.length) return found;
  let rows = null;
  try {
    rows = await selectIn(env, "payments", "athlete_id", athleteIds, "athlete_id,amount_cents,refunded_cents", "&status=eq.succeeded");
  } catch (e) {
  }
  if (!rows) return found;
  const totals = new Map();
  for (const r of rows) {
    const t = totals.get(r.athlete_id) || { paid: 0, refunded: 0 };
    t.paid += r.amount_cents || 0;
    t.refunded += r.refunded_cents || 0;
    totals.set(r.athlete_id, t);
  }
  for (const [id, t] of totals) {
    if (t.refunded > 0) found.set(id, { refunded_cents: t.refunded, refund_full: t.refunded >= t.paid });
  }
  return found;
}
__name(refundsByAthlete, "refundsByAthlete");
// Tells staff about something on a plan that a person has to put right.
// Neither the email nor the log line names anyone: callers pass ids,
// amounts and counts only.
async function alertPlanStaff(env, what, lines) {
  console.error(`Plan needs a person: ${what}. ${lines.join(" ")}`);
  if (!env.RESEND_API_KEY) return;
  try {
    await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "PlayFund Alerts <admin@playfundai.com>",
        to: ["admin@playfundai.com"],
        subject: `ACTION NEEDED: ${what}`,
        html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:520px;">
  <p style="margin:0 0 16px;font-size:15px;color:#B42318;"><strong>${escHtml(what)}</strong></p>
  ${lines.map((line) => `<p style="margin:0 0 8px;font-size:14px;color:#374151;">${escHtml(line)}</p>`).join("")}
  <p style="margin:16px 0 0;font-size:12px;color:#9CA3AF;">Nothing was refunded or moved automatically. A person does that at the processor.</p>
</div>`
      })
    });
  } catch (e) {
    console.error(`Plan staff alert failed: ${e && e.message}`);
  }
}
__name(alertPlanStaff, "alertPlanStaff");

// --- Checkout pages ----------------------------------------------------------
//
// A checkout page for a plan payment is open for about half an hour, and
// its reference is kept on the payment it is for. Before that payment is
// charged any other way, the page is looked up: if it was paid, the payment
// is paid, and if it is still open it is closed first.

function planCheckoutExpiry() {
  return Math.floor(Date.now() / 1000) + PLAN_CHECKOUT_SECONDS;
}
__name(planCheckoutExpiry, "planCheckoutExpiry");
// Looks up the checkout page on record for a payment and closes it if it is
// still open. Returns { state }:
//   "none"     there is no page open now
//   "paid"     the page was paid (payment_intent is the payment)
//   "unknown"  the processor could not say, or would not close it. Nothing
//              may be charged for this payment until it can.
async function closeOpenSession(env, inst) {
  if (!inst.checkout_session) return { state: "none" };
  try {
    const found = await stripe(env, "GET", `/checkout/sessions/${encodeURIComponent(inst.checkout_session)}`);
    if (!found.ok) return { state: "unknown" };
    if (found.data.status === "complete") {
      return { state: "paid", payment_intent: processorId(found.data.payment_intent) };
    }
    if (found.data.status === "open") {
      const closed = await stripe(env, "POST", `/checkout/sessions/${encodeURIComponent(inst.checkout_session)}/expire`);
      if (!closed.ok) return { state: "unknown" };
    }
    const cleared = await supabase(env, "PATCH", `/plan_installments?id=eq.${inst.id}`, { checkout_session: null });
    if (!cleared.ok) return { state: "unknown" };
    inst.checkout_session = null;
    return { state: "none" };
  } catch (e) {
    return { state: "unknown" };
  }
}
__name(closeOpenSession, "closeOpenSession");
// Keeps a new checkout page's reference on the payment it is for. The write
// goes through only if the payment is still as the caller read it: not
// paid, no automatic charge under way, no other page recorded since, and
// the same amount sent to the club for it. If it does not go through, the
// new page is closed again and false comes back, so a page that is not on
// record is never left open.
async function keepSession(env, inst, sessionId) {
  const filters = [
    `id=eq.${inst.id}`,
    "status=neq.paid",
    "or=(attempt_state.is.null,attempt_state.neq.open)",
    inst.checkout_session ? `checkout_session=eq.${encodeURIComponent(inst.checkout_session)}` : "checkout_session=is.null",
    `shortfall_sent_cents=eq.${inst.shortfall_sent_cents || 0}`
  ];
  const kept = await supabaseReturning(env, "PATCH", `/plan_installments?${filters.join("&")}`, { checkout_session: sessionId });
  if (kept && kept.length) {
    inst.checkout_session = sessionId;
    return true;
  }
  try {
    await stripe(env, "POST", `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`);
  } catch (e) {
  }
  return false;
}
__name(keepSession, "keepSession");
// Cancels a plan: closes every checkout page open for it and marks it
// cancelled. Money already paid stays where it is. Returns { ok: true }, or
// { ok: false, reason } and the plan is left as it was:
//   "paid"     a page open for it has just been paid, so a payment is on
//              its way
//   "unknown"  the processor could not say whether a page is open or paid
//   "write"    the plan could not be marked
// options.pages: false skips the pages, for the one caller that is handling
// the payment made on the plan's only page.
async function cancelPlan(env, plan, installments, options = {}) {
  if (options.pages !== false) {
    for (const inst of installments.filter((i) => i.plan_id === plan.id && i.status !== "paid")) {
      const page = await closeOpenSession(env, inst);
      if (page.state !== "none") return { ok: false, reason: page.state };
    }
  }
  const res = await supabase(env, "PATCH", `/payment_plans?id=eq.${plan.id}&status=in.(pending,active,paused)`, { status: "cancelled" });
  if (!res.ok) return { ok: false, reason: "write" };
  plan.status = "cancelled";
  return { ok: true };
}
__name(cancelPlan, "cancelPlan");
// A plan that had payments on it was cancelled because the registration
// was paid another way. The family may have paid more than the dues, and a
// person decides what to do about it.
async function alertIfPaidPlanCancelled(env, plan, installments) {
  const paid = installments.filter((i) => i.plan_id === plan.id && i.status === "paid");
  if (!paid.length) return;
  await alertPlanStaff(env, "a plan with payments on it was cancelled because the registration was paid another way", [
    `Plan: ${plan.id}`,
    `Athlete id: ${plan.athlete_id}`,
    `Paid on the plan: ${planMoney(paid.reduce((sum, i) => sum + i.amount_cents, 0))} in ${paid.length} ${paid.length === 1 ? "payment" : "payments"}`,
    "The family may have paid more than the dues."
  ]);
}
__name(alertIfPaidPlanCancelled, "alertIfPaidPlanCancelled");
// Cancels whatever plan an athlete has, started or not. Used when the
// registration has been paid some other way, so nothing more is charged.
// Staff are told when a cancelled plan already had payments on it, because
// the family may have paid more than the dues, and when a plan could not
// be cancelled. Does nothing, quietly, when the plan tables cannot be read.
async function cancelAthletePlans(env, athleteId) {
  try {
    const res = await supabase(env, "GET", `/payment_plans?athlete_id=eq.${athleteId}&status=in.(pending,active,paused)&select=*`);
    if (!res.ok || !Array.isArray(res.data) || !res.data.length) return;
    const installments = await selectIn(env, "plan_installments", "plan_id", res.data.map((p) => p.id), "*") || [];
    for (const plan of res.data) {
      const done = await cancelPlan(env, plan, installments);
      if (!done.ok) {
        await alertPlanStaff(env, "a plan could not be cancelled after the registration was paid another way", [
          `Plan: ${plan.id}`,
          `Athlete id: ${athleteId}`,
          done.reason === "paid" ? "A payment was just made on one of its checkout pages." : "It will be tried again on the plan's next daily run."
        ]);
        continue;
      }
      await alertIfPaidPlanCancelled(env, plan, installments);
    }
  } catch (e) {
    console.error(`Plans could not be cancelled for athlete ${athleteId}: ${e && e.message}`);
  }
}
__name(cancelAthletePlans, "cancelAthletePlans");
// Whether an athlete has a plan that is active or paused. False when the
// plan tables cannot be read.
async function athleteHasRunningPlan(env, athleteId) {
  try {
    const res = await supabase(env, "GET", `/payment_plans?athlete_id=eq.${athleteId}&status=in.(active,paused)&select=id&limit=1`);
    return res.ok && Array.isArray(res.data) && res.data.length > 0;
  } catch (e) {
    return false;
  }
}
__name(athleteHasRunningPlan, "athleteHasRunningPlan");

// --- Signed links ------------------------------------------------------------
//
// A parent has no account, so a plan email carries links signed with
// UNSUBSCRIBE_SECRET. What is signed starts with "plan:", so a signature
// made for unsubscribing can never open a plan link, or the other way round.
// `what` is the payment's number for a pay link and "card" for the link that
// changes the card.
async function signPlanLink(env, planId, what) {
  if (!env.UNSUBSCRIBE_SECRET) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.UNSUBSCRIBE_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`plan:${planId}:${what}`));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(signPlanLink, "signPlanLink");
// Compares two strings in the same time whether or not they match.
function sameText(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
__name(sameText, "sameText");
async function planLinkValid(env, planId, what, sig) {
  if (!PLAN_ID_RE.test(String(planId)) || typeof sig !== "string" || !sig) return false;
  const expected = await signPlanLink(env, planId, what);
  return !!expected && sameText(expected, sig);
}
__name(planLinkValid, "planLinkValid");
async function planPayLink(env, plan, number) {
  const workerUrl = env.WORKER_URL || "https://playfund-worker.playfund.workers.dev";
  const sig = await signPlanLink(env, plan.id, String(number));
  return sig ? `${workerUrl}/plan/pay?p=${encodeURIComponent(plan.id)}&i=${number}&sig=${sig}` : null;
}
__name(planPayLink, "planPayLink");
async function planCardLink(env, plan) {
  const workerUrl = env.WORKER_URL || "https://playfund-worker.playfund.workers.dev";
  const sig = await signPlanLink(env, plan.id, "card");
  return sig ? `${workerUrl}/plan/card?p=${encodeURIComponent(plan.id)}&sig=${sig}` : null;
}
__name(planCardLink, "planCardLink");
function planPage(title, message, status = 200) {
  return new Response(
    `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:480px;margin:80px auto;padding:0 24px;color:#004643;text-align:center;"><h2>${escHtml(title)}</h2><p style="color:#6B7280;">${escHtml(message)}</p></body></html>`,
    { status, headers: { "Content-Type": "text/html" } }
  );
}
__name(planPage, "planPage");
function planAppUrl(env, club, athlete, outcome) {
  const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
  return `${APP_URL}?code=${encodeURIComponent(club.code || "")}&athlete=${encodeURIComponent(athlete.id)}&plan=${outcome}`;
}
__name(planAppUrl, "planAppUrl");
// What rides along on a plan payment at the processor. The webhook reads
// plan_id and installment back to record the payment against the plan.
function planPaymentMetadata(plan, athleteId, number, extra) {
  return {
    athlete_id: athleteId,
    payment_choice: "plan",
    plan_id: plan.id,
    installment: number,
    ...extra
  };
}
__name(planPaymentMetadata, "planPaymentMetadata");
// The club's account as the destination, and PlayFund's fee, for one plan
// payment. Empty once the club has already been sent money for this payment
// as a shortfall, or at the start of the plan: the payment then stays with
// PlayFund, so the club is not paid twice.
function planDestination(plan, club, installment) {
  if (installment.shortfall_sent_cents > 0 || installment.advance_cents > 0) return {};
  const fee = installmentFeeCents(installment.amount_cents, planRate(plan, club));
  return {
    application_fee_amount: fee,
    transfer_data: { destination: club.stripe_account_id }
  };
}
__name(planDestination, "planDestination");
// Saves a card as the one a plan charges, with the processor's record of
// the parent it belongs to.
//
// A declined payment whose earlier card must not be tried again (see
// plan.js) has that note replaced by the day the card changed, so the
// retry days still to come are tried on the new card. If that write does
// not happen the old note still names the old card, and so no longer stops
// anything.
async function savePlanCard(env, planId, customer, paymentMethod) {
  const pm = processorId(paymentMethod);
  const cus = processorId(customer);
  if (!PLAN_ID_RE.test(String(planId)) || !pm || !cus) return false;
  const res = await supabase(env, "PATCH", `/payment_plans?id=eq.${planId}&status=in.(active,paused)`, {
    stripe_payment_method: pm,
    stripe_customer: cus
  });
  if (!res.ok) return false;
  try {
    const stopped = `last_error=like.${encodeURIComponent(cardNotRetriedNote("*"))}&last_error=neq.${encodeURIComponent(cardNotRetriedNote(pm))}`;
    const noted = await supabase(env, "PATCH", `/plan_installments?plan_id=eq.${planId}&status=eq.failed_retrying&${stopped}`, {
      last_error: cardChangedNote(todayInUS())
    });
    if (!noted.ok) console.error(`Plan ${planId}: the card changed, but that could not be noted on its declined payment: http=${noted.status}`);
  } catch (e) {
    console.error(`Plan ${planId}: the card changed, but that could not be noted on its declined payment: ${e && e.message}`);
  }
  return true;
}
__name(savePlanCard, "savePlanCard");
const PLAN_LINK_CARD_NOTE = "This card will also be used for the remaining payments on your plan.";
// A page with one button, which sends the same signed values back as a
// POST. The links in plan emails open this first: looking at a link, as a
// mail scanner or a preview does, opens nothing at the processor.
function planConfirmPage(title, message, action, fields, label) {
  const inputs = Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${escHtml(name)}" value="${escHtml(value)}">`).join("");
  return new Response(
    `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:480px;margin:80px auto;padding:0 24px;color:#004643;text-align:center;"><h2>${escHtml(title)}</h2><p style="color:#6B7280;">${escHtml(message)}</p><form method="post" action="${escHtml(action)}">${inputs}<button type="submit" style="background:#004643;color:#fff;border:0;font-size:15px;font-weight:700;padding:14px 26px;border-radius:10px;cursor:pointer;">${escHtml(label)}</button></form></body></html>`,
    { status: 200, headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } }
  );
}
__name(planConfirmPage, "planConfirmPage");
// The links in plan emails.
//   GET  /plan/pay, /plan/card   a page with a button, and nothing else
//   POST /plan/pay, /plan/card   the button: opens the processor's page
//   GET  /plan/card/done         the parent is back from saving a card
// The processor's pages never show the card already on the plan: each
// starts with no saved parent, and what is entered there replaces it.
async function handlePlanLink(request, env, url, path) {
  const posted = request.method === "POST";
  const given = { p: url.searchParams.get("p") || "", i: url.searchParams.get("i") || "", sig: url.searchParams.get("sig") || "" };
  if (posted) {
    try {
      const form = await request.formData();
      for (const name of Object.keys(given)) {
        const value = form.get(name);
        if (typeof value === "string" && value) given[name] = value;
      }
    } catch (e) {
    }
  }
  const planId = given.p;
  const sig = given.sig;
  const invalid = () => planPage("Link not valid", "This link is missing or not valid. Contact admin@playfundai.com if you need help.", 403);
  const trouble = () => planPage("Something went wrong", "We couldn't open this just now. Nothing has been charged. Please try again in a moment, or contact admin@playfundai.com.", 502);
  const busy = () => planPage("Payment in progress", "A payment for this is being taken right now. Nothing new has been charged. Please try this link again in a few minutes.");

  if (path === "/plan/pay") {
    const number = parseInt(given.i, 10);
    if (!(number >= 1 && number <= PLAN_PAYMENTS)) return invalid();
    if (!(await planLinkValid(env, planId, String(number), sig))) return invalid();
    const ctx = await loadPlanContext(env, planId);
    if (!ctx) return invalid();
    const { plan, installments, athlete, club } = ctx;
    const inst = installments.find((i) => i.number === number);
    if (!inst) return invalid();
    if (inst.status === "paid") return planPage("Already paid", "This payment has already been made. Thank you.");
    if (plan.status !== "active" && plan.status !== "paused") {
      return planPage("Nothing to pay", "This payment plan is not open. Contact admin@playfundai.com if you think that's wrong.");
    }
    // An automatic charge for this payment is under way and its outcome is
    // not known yet. Opening a page now could take the payment twice.
    if (inst.attempt_state === "open") return busy();
    if (!posted) {
      return planConfirmPage(
        `Pay ${planMoney(inst.amount_cents)}`,
        `Payment ${number} of ${PLAN_PAYMENTS} on ${athlete.name}'s payment plan with ${club.name}. The card you use will also be used for the remaining payments.`,
        "/plan/pay",
        { p: plan.id, i: String(number), sig },
        "Continue to payment"
      );
    }
    if (!env.PAY_IN_FULL_PMC_ID || !club.stripe_account_id) return trouble();
    // One page at a time for a payment. An earlier one is closed first, and
    // if it turns out to have been paid there is nothing left to pay.
    const earlier = await closeOpenSession(env, inst);
    if (earlier.state === "paid") return planPage("Already paid", "This payment has just been made. Thank you.");
    if (earlier.state === "unknown") return trouble();
    const destination = planDestination(plan, club, inst);
    const metadata = planPaymentMetadata(plan, athlete.id, number, { plan_source: "link" });
    const sessionParams = {
      mode: "payment",
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: { name: `${athlete.name}, season dues, payment ${number} of ${PLAN_PAYMENTS}` },
          unit_amount: inst.amount_cents
        },
        quantity: 1
      }],
      // No saved parent is handed to the page, so it cannot show the card
      // already on the plan to whoever holds the link.
      customer_creation: "always",
      payment_intent_data: {
        // Paying here also saves the card for the payments still to come.
        setup_future_usage: "off_session",
        ...destination,
        metadata: {
          ...metadata,
          ...(destination.application_fee_amount != null ? { application_fee_cents: destination.application_fee_amount } : {}),
          cashback_offer: CASHBACK_OFFER_VERSION
        }
      },
      metadata,
      // Card only, the same configuration as paying in full by card.
      payment_method_configuration: env.PAY_IN_FULL_PMC_ID,
      excluded_payment_method_types: [STRIPE_METHOD_FOR_CHOICE.bank],
      custom_text: { submit: { message: PLAN_LINK_CARD_NOTE } },
      expires_at: planCheckoutExpiry(),
      success_url: planAppUrl(env, club, athlete, "paid"),
      cancel_url: planAppUrl(env, club, athlete, "cancelled")
    };
    // The page for a missed payment does not take the card brands in
    // PLAN_MISSED_PAYMENT_BRANDS_BLOCKED. Every other page takes them. If
    // the processor refuses the request as invalid with that restriction
    // on it, the page is made once more without it, so the parent can
    // still pay, and staff are told. Any other failure is left as it is.
    const restricted = inst.status === "missed";
    let sessionRes = await stripe(env, "POST", "/checkout/sessions", restricted
      ? { ...sessionParams, payment_method_options: { card: { restrictions: { brands_blocked: PLAN_MISSED_PAYMENT_BRANDS_BLOCKED } } } }
      : sessionParams);
    if (restricted && sessionRes.status === 400 && sessionRes.data?.error?.type === "invalid_request_error") {
      sessionRes = await stripe(env, "POST", "/checkout/sessions", sessionParams);
      if (sessionRes.ok) {
        await alertPlanStaff(env, "the card brand restriction was not accepted for a missed payment's page on a plan", [
          `Plan: ${plan.id}`,
          "The page was opened without the restriction, so the parent can still pay."
        ]);
      }
    }
    if (!sessionRes.ok || !sessionRes.data?.url || !sessionRes.data?.id) {
      const se = sessionRes.data && sessionRes.data.error || {};
      console.error(`Plan pay link failed: plan=${plan.id} installment=${number} http=${sessionRes.status} stripe_type=${se.type} stripe_code=${se.code} param=${se.param} msg=${se.message}`);
      return trouble();
    }
    // The payment changed while the page was being made: the daily run
    // began charging it, another page was opened for it, or the club was
    // sent money for it. The new page has been closed again.
    if (!(await keepSession(env, inst, sessionRes.data.id))) return busy();
    return new Response(null, { status: 303, headers: { "Location": sessionRes.data.url } });
  }

  if (!(await planLinkValid(env, planId, "card", sig))) return invalid();
  const ctx = await loadPlanContext(env, planId);
  if (!ctx) return invalid();
  const { plan, athlete, club } = ctx;
  if (plan.status !== "active" && plan.status !== "paused") {
    return planPage("Nothing to change", "This payment plan is not open. Contact admin@playfundai.com if you think that's wrong.");
  }

  if (path === "/plan/card") {
    if (!posted) {
      return planConfirmPage(
        "Change the card on your plan",
        `The card you save will be used for the remaining payments on ${athlete.name}'s payment plan with ${club.name}. Nothing is charged now.`,
        "/plan/card",
        { p: plan.id, sig },
        "Continue"
      );
    }
    if (!env.PAY_IN_FULL_PMC_ID) return trouble();
    const workerUrl = env.WORKER_URL || "https://playfund-worker.playfund.workers.dev";
    const metadata = { athlete_id: athlete.id, payment_choice: "plan", plan_id: plan.id };
    const sessionRes = await stripe(env, "POST", "/checkout/sessions", {
      mode: "setup",
      currency: "usd",
      customer_creation: "always",
      payment_method_configuration: env.PAY_IN_FULL_PMC_ID,
      excluded_payment_method_types: [STRIPE_METHOD_FOR_CHOICE.bank],
      setup_intent_data: { metadata },
      metadata,
      custom_text: { submit: { message: "This card will be used for the remaining payments on your plan." } },
      expires_at: planCheckoutExpiry(),
      success_url: `${workerUrl}/plan/card/done?p=${encodeURIComponent(plan.id)}&sig=${sig}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: planAppUrl(env, club, athlete, "cancelled")
    });
    if (!sessionRes.ok || !sessionRes.data?.url) {
      const se = sessionRes.data && sessionRes.data.error || {};
      console.error(`Plan card link failed: plan=${plan.id} http=${sessionRes.status} stripe_type=${se.type} stripe_code=${se.code} param=${se.param} msg=${se.message}`);
      return trouble();
    }
    return new Response(null, { status: 303, headers: { "Location": sessionRes.data.url } });
  }

  // /plan/card/done: the parent is back from saving a new card.
  if (posted) return invalid();
  const sessionId = url.searchParams.get("session_id") || "";
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return invalid();
  const sessionRes = await stripe(env, "GET", `/checkout/sessions/${sessionId}?expand[]=setup_intent`);
  const session = sessionRes.ok ? sessionRes.data : null;
  if (!session || session.mode !== "setup" || session.metadata?.plan_id !== plan.id) return invalid();
  const setupIntent = session.setup_intent && typeof session.setup_intent === "object" ? session.setup_intent : null;
  if (session.status !== "complete" || !setupIntent || setupIntent.status !== "succeeded") {
    return planPage("Card not saved", "The new card was not saved, so nothing has changed. You can try again from the link in your email.");
  }
  const saved = await savePlanCard(env, plan.id, session.customer || setupIntent.customer, setupIntent.payment_method);
  if (!saved) return trouble();
  return new Response(null, { status: 303, headers: { "Location": planAppUrl(env, club, athlete, "card_saved") } });
}
__name(handlePlanLink, "handlePlanLink");

// --- Emails ------------------------------------------------------------------
//
// Four emails: the plan is set up, a payment is coming, a payment did not go
// through, the plan is paused. Every stored value passes through escHtml.
// They are notices about a charge, so only a hard bounce or a complaint
// holds them back, the same as a receipt. Their subjects name the club and
// never the athlete, because subjects are logged.
function planEmailHtml(club, label, heading, bodyHtml) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}
  </style></head><body style="margin:0;padding:0;background:#F4F7F6;">
  <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
  <table cellpadding="0" cellspacing="0" width="520" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
    <tr><td style="background:#004643;padding:18px 28px;">
      <span style="font-size:20px;font-weight:800;color:#fff;">Play</span><span style="font-size:20px;font-weight:800;color:#5BA888;">Fund</span>
      <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">${escHtml(club.name)}</span>
    </td></tr>
    <tr><td style="padding:28px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">${escHtml(label)}</p>
      <h2 style="margin:0 0 12px;font-size:22px;font-weight:800;color:#004643;">${escHtml(heading)}</h2>
      ${bodyHtml}
      <p style="margin:20px 0 0;font-size:12px;color:#9CA3AF;text-align:center;">
        Questions? Reply to this email, contact ${escHtml(club.name)} directly, or reach <a href="mailto:admin@playfundai.com" style="color:#5BA888;text-decoration:none;">admin@playfundai.com</a>.
      </p>
    </td></tr>
  </table>
  </td></tr></table>
  </body></html>`;
}
__name(planEmailHtml, "planEmailHtml");
function planEmailParagraph(text) {
  return `<p style="margin:0 0 16px;font-size:15px;color:#6B7280;line-height:1.6;">${escHtml(text)}</p>`;
}
__name(planEmailParagraph, "planEmailParagraph");
// The buttons under a plan email: pay a payment now, change the card. A
// link that could not be signed is left out.
function planEmailButtons(payUrl, payLabel, cardUrl) {
  const cells = [];
  if (payUrl) cells.push(`<a href="${escHtml(payUrl)}" style="display:inline-block;background:#004643;color:#fff;text-decoration:none;font-size:14px;font-weight:700;padding:12px 22px;border-radius:10px;margin:0 4px 8px;">${escHtml(payLabel)}</a>`);
  if (cardUrl) cells.push(`<a href="${escHtml(cardUrl)}" style="display:inline-block;background:#F4F7F6;color:#004643;text-decoration:none;font-size:14px;font-weight:700;padding:12px 22px;border-radius:10px;margin:0 4px 8px;">Change card</a>`);
  return cells.length ? `<p style="margin:4px 0 0;text-align:center;">${cells.join("")}</p>` : "";
}
__name(planEmailButtons, "planEmailButtons");
async function sendPlanEmail(env, ctx, subject, html) {
  const to = ctx.plan.parent_email || ctx.athlete.parent_email;
  if (!env.RESEND_API_KEY || !to) return { ok: false, skipped: true };
  if (await isHardSuppressed(env, to)) return { ok: false, skipped: true };
  try {
    return await resendSend(env, {
      method: "POST",
      headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${fromName(ctx.club.name)} via PlayFund <admin@playfundai.com>`,
        to: [to],
        subject,
        html
      })
    });
  } catch (e) {
    console.error(`Plan email failed for plan ${ctx.plan.id}: ${e && e.message}`);
    return { ok: false };
  }
}
__name(sendPlanEmail, "sendPlanEmail");
// The plan is set up: sent once, when the first payment succeeds.
async function sendPlanConfirmedEmail(env, ctx) {
  const { plan, installments, athlete, club } = ctx;
  const next = installments.find((i) => i.status !== "paid");
  const rows = installments.map((i) => `<tr>
            <td style="font-size:13px;color:#6B7280;padding:6px 0;">Payment ${i.number} of ${PLAN_PAYMENTS}, ${escHtml(planDate(i.due_date))}</td>
            <td align="right" style="font-size:13px;font-weight:700;color:#004643;padding:6px 0;">${escHtml(planMoney(i.amount_cents))}${i.status === "paid" ? " paid" : ""}</td>
          </tr>`).join("");
  // The card is named when the processor can be asked for it.
  const card = await planCardLabel(env, plan);
  const body = `${planEmailParagraph(`Thank you. Your first payment is in, and ${club.name} has ${athlete.name}'s registration. The other three payments will be charged automatically to ${card ? "your " + card : "the card you used"}, on the dates below. We'll email you two days before each one.`)}
      <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;border-radius:10px;margin-bottom:16px;">
        <tr><td style="padding:10px 16px;">
          <table cellpadding="0" cellspacing="0" width="100%">${rows}</table>
        </td></tr>
      </table>
      ${planEmailParagraph(`These payments are owed to ${club.name}. PlayFund collects them on the club's behalf.`)}
      ${planEmailParagraph("Your card issuer may update your card details automatically, for example when a card is replaced. The updated details are then used for these payments.")}
      ${planEmailParagraph("If anything about your plan changes, we email you before the next payment.")}
      ${planEmailParagraph("To stop the automatic charges, email admin@playfundai.com at least 3 days before a payment is due. The payments are still owed to your club on their dates.")}
      ${planEmailParagraph("Want to pay the next one early, or use a different card? You can do either here.")}
      ${planEmailButtons(next ? await planPayLink(env, plan, next.number) : null, "Pay the next payment now", await planCardLink(env, plan))}`;
  return sendPlanEmail(env, ctx, `Your payment plan with ${club.name} is set up`,
    planEmailHtml(club, "Payment plan", `${athlete.name}'s payment plan is set up.`, body));
}
__name(sendPlanConfirmedEmail, "sendPlanConfirmedEmail");
// The card a plan charges, as "Visa card ending in 4242", read from the
// processor when the reminder is written and never stored.
async function planCardLabel(env, plan) {
  const BRANDS = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", diners: "Diners Club", jcb: "JCB", unionpay: "UnionPay" };
  try {
    if (!plan.stripe_payment_method) return null;
    const res = await stripe(env, "GET", `/payment_methods/${encodeURIComponent(plan.stripe_payment_method)}`);
    const card = res.ok ? res.data?.card : null;
    if (!card || !/^\d{4}$/.test(String(card.last4))) return null;
    const brand = BRANDS[card.brand];
    return `${brand ? brand + " card" : "card"} ending in ${card.last4}`;
  } catch (e) {
    return null;
  }
}
__name(planCardLabel, "planCardLabel");
// A payment is coming: sent two days before each automatic charge.
// chargeOn is the day it will be charged: the due date, or later when this
// reminder is going out late.
// One line on PlayFund Cash for a plan reminder. Empty when the offer is off.
function planCashbackParagraph() {
  const offer = familyCashbackOffer();
  if (!offer) return "";
  return planEmailParagraph(`PlayFund Cash: this registration earns your family ${offer.percent}% back, up to ${planMoney(offer.cap_cents)} per family. We send it after the season starts.`);
}
__name(planCashbackParagraph, "planCashbackParagraph");
async function sendPlanReminderEmail(env, ctx, inst, chargeOn) {
  const { plan, athlete, club } = ctx;
  const card = await planCardLabel(env, plan);
  const date = planDate(chargeOn || inst.due_date);
  const body = `${planEmailParagraph(`This is payment ${inst.number} of ${PLAN_PAYMENTS} on ${athlete.name}'s payment plan with ${club.name}. It will be charged automatically to ${card ? "your " + card : "the card we have for you"}. There is nothing you need to do.`)}
      ${planCashbackParagraph()}
      ${planEmailParagraph("Want to pay sooner, or use a different card? You can do either here.")}
      ${planEmailButtons(await planPayLink(env, plan, inst.number), "Pay now", await planCardLink(env, plan))}`;
  return sendPlanEmail(env, ctx, `Upcoming payment on your payment plan with ${club.name}`,
    planEmailHtml(club, "Payment reminder", `${planMoney(inst.amount_cents)} will be charged on ${date}.`, body));
}
__name(sendPlanReminderEmail, "sendPlanReminderEmail");
// A payment did not go through. `again` is the second email, a week after
// the due date.
async function sendPlanFailedEmail(env, ctx, inst, again) {
  const { plan, athlete, club } = ctx;
  const which = `Payment ${inst.number} of ${PLAN_PAYMENTS} on ${athlete.name}'s payment plan with ${club.name} was due on ${planDate(inst.due_date)}`;
  const body = `${planEmailParagraph(again
    ? `${which} and still hasn't gone through.`
    : `${which} and didn't go through. This is often a card that has expired or been replaced, and it's easy to fix.`)}
      ${planEmailParagraph("You can pay it now with any card, and that card will be used for the payments still to come. We may also try the card we have again.")}
      ${planEmailParagraph(`If it is still unpaid after ${planDate(lastGraceDay(inst))}, the plan will be paused until it's paid.`)}
      ${planEmailButtons(await planPayLink(env, plan, inst.number), "Pay now", await planCardLink(env, plan))}`;
  return sendPlanEmail(env, ctx, `A payment didn't go through on your payment plan with ${club.name}`,
    planEmailHtml(club, "Payment needed", `We couldn't take the payment of ${planMoney(inst.amount_cents)}.`, body));
}
__name(sendPlanFailedEmail, "sendPlanFailedEmail");
// The plan is paused: sent once, when a payment is missed.
async function sendPlanPausedEmail(env, ctx, inst) {
  const { plan, athlete, club } = ctx;
  const body = `${planEmailParagraph(`Payment ${inst.number} of ${PLAN_PAYMENTS}, ${planMoney(inst.amount_cents)}, was due on ${planDate(inst.due_date)} and hasn't been paid, so we've paused the plan and stopped the automatic charges.`)}
      ${planEmailParagraph(`You can pay it whenever you're ready with the button below. The plan will then pick up again, with the remaining payments two weeks apart from the day you pay. ${club.name} can see that the plan is paused. If something has changed for your family, reply to this email or talk to ${club.name}.`)}
      ${planEmailButtons(await planPayLink(env, plan, inst.number), "Pay now", null)}`;
  return sendPlanEmail(env, ctx, `Your payment plan with ${club.name} is paused`,
    planEmailHtml(club, "Plan paused", `${athlete.name}'s payment plan is paused.`, body));
}
__name(sendPlanPausedEmail, "sendPlanPausedEmail");
// Sends one plan email at most once. The row is stamped first, with an
// update that only matches while the stamp is empty, so two runs at the same
// moment cannot both send. A send that fails takes the stamp off again.
// `row` is the plan or the installment as held in memory, and is stamped
// too, so anything counted later in the same run sees it.
//
// Returns "sent", "taken" (already stamped), "failed", or "skipped" when
// there is nobody to send to: the address bounced or complained, or email
// is not set up. A skipped notice keeps its stamp, because trying again
// every day would change nothing, unless options.keepOnSkip is false.
//
// Not for the reminder before a charge, which must never count as sent
// unless it was (sendPlanReminderOnce).
async function sendPlanNoticeOnce(env, table, row, field, send, options = {}) {
  if (row[field]) return "taken";
  const at = new Date().toISOString();
  const claimed = await supabaseReturning(env, "PATCH", `/${table}?id=eq.${row.id}&${field}=is.null`, { [field]: at });
  if (!claimed || !claimed.length) return "taken";
  row[field] = at;
  const sent = await send();
  if (sent && sent.ok) return "sent";
  const skipped = !!(sent && sent.skipped);
  if (skipped && options.keepOnSkip !== false) return "skipped";
  await supabase(env, "PATCH", `/${table}?id=eq.${row.id}`, { [field]: null });
  row[field] = null;
  return skipped ? "skipped" : "failed";
}
__name(sendPlanNoticeOnce, "sendPlanNoticeOnce");
// Sends the reminder for one payment at most once, and records it as sent
// only when the email service has taken it, because the charge that
// follows depends on it. Two steps:
//
//   claim  reminder_claimed_at is stamped, with an update that matches only
//          while the claim is as this run read it, so two runs cannot both
//          send.
//   sent   reminder_sent_at is stamped once the email is accepted. Only
//          this lets the payment be charged, two days later.
//
// Returns:
//   "sent"        accepted and recorded
//   "taken"       already sent, or another run has it in hand
//   "failed"      the email service did not take it. The claim is taken
//                 off so the next run tries again. If that cannot be
//                 written the claim stands and it is tried again tomorrow.
//   "skipped"     there is nobody to send it to: the address bounced or
//                 complained, or email is not set up. The claim stands, so
//                 it is looked at again tomorrow and not every run.
//   "unrecorded"  accepted, but that could not be written. The payment is
//                 not charged, and the reminder goes again tomorrow.
async function sendPlanReminderOnce(env, ctx, inst, chargeOn) {
  if (inst.reminder_sent_at) return "taken";
  const at = new Date().toISOString();
  const asRead = inst.reminder_claimed_at ? `reminder_claimed_at=eq.${encodeURIComponent(inst.reminder_claimed_at)}` : "reminder_claimed_at=is.null";
  const claimed = await supabaseReturning(env, "PATCH", `/plan_installments?id=eq.${inst.id}&reminder_sent_at=is.null&${asRead}`, { reminder_claimed_at: at });
  if (!claimed || !claimed.length) return "taken";
  inst.reminder_claimed_at = claimed[0].reminder_claimed_at || at;
  const sent = await sendPlanReminderEmail(env, ctx, inst, chargeOn);
  if (sent && sent.ok) {
    const stamp = new Date().toISOString();
    for (let tries = 0; tries < 2; tries++) {
      const kept = await supabaseReturning(env, "PATCH", `/plan_installments?id=eq.${inst.id}`, { reminder_sent_at: stamp });
      if (kept && kept.length) {
        inst.reminder_sent_at = stamp;
        return "sent";
      }
    }
    return "unrecorded";
  }
  if (sent && sent.skipped) return "skipped";
  try {
    const freed = await supabase(env, "PATCH", `/plan_installments?id=eq.${inst.id}&reminder_sent_at=is.null`, { reminder_claimed_at: null });
    if (freed.ok) inst.reminder_claimed_at = null;
  } catch (e) {
  }
  return "failed";
}
__name(sendPlanReminderOnce, "sendPlanReminderOnce");

// --- Starting a plan -----------------------------------------------------------
//
// POST /athlete/:id/plan. Creates the plan as pending, with its four
// payments, and a checkout for the first one. The plan becomes active when
// that payment succeeds (see the webhook).
async function startPlan(request, env, athleteId) {
  const refuse = (error, reason, status = 409) => json({ error, reason }, status);
  const UNAVAILABLE = "The payment plan isn't available for this club. You can still pay in full, or ask your club about other options.";
  const NOT_READY = "This club isn't set up to take payments yet. PlayFund is finalizing their account. Nothing has been charged. Please check back shortly or contact your club.";
  if (!PLAN_ID_RE.test(athleteId || "")) return err("Athlete ID required");
  let body;
  try {
    body = await request.json();
  } catch {
    return err("Invalid JSON");
  }
  // The parent has to have agreed to the terms as they stand today.
  if (!body || body.agree !== true) {
    return refuse("Please read and agree to the plan terms first.", "consent_required", 400);
  }
  if (body.terms_version !== PLAN_TERMS_VERSION) {
    return refuse("The plan terms have changed. Please reload the page and read them again.", "terms_changed");
  }
  const athleteRes = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,name,team_id,club_id,approval_status,payment_status,parent_email,bank_pending_at`);
  const athlete = athleteRes.data?.[0];
  if (!athlete) return err("Athlete not found", 404);
  if (bankClearing(athlete)) return refuse(BANK_PENDING_MESSAGE, "bank_pending");
  if (athlete.approval_status === "pending") {
    return refuse("This athlete is still waiting on the club to confirm they're on the roster before you can pay.", "athlete_pending", 403);
  }
  const teamRes = await supabase(env, "GET", `/teams?id=eq.${athlete.team_id}&select=id,name,dues_cents`);
  const team = teamRes.data?.[0];
  if (!team) return err("Team not found", 404);
  const clubRes = await supabase(env, "GET", `/clubs?id=eq.${athlete.club_id}&select=id,name,code,stripe_account_id,fee_bps,fee_agreed_at`);
  const club = clubRes.data?.[0];
  if (!club) return err("Club not found", 404);
  // Off unless staff have switched it on for this club.
  if (!(await clubPlanEnabled(env, club.id))) return refuse(UNAVAILABLE, "plan_unavailable");
  if (!club.stripe_account_id || !club.fee_agreed_at) return refuse(NOT_READY, "club_not_ready");
  // The same floor as installments, checked where the money moves.
  const feeBps = planFeeBps(club);
  const minFeeBps = parseInt(env.MIN_FEE_BPS, 10);
  if (Number.isInteger(minFeeBps) && feeBps < minFeeBps) {
    console.error(`Blocked plan: club ${club.code} has fee_bps ${feeBps}, below floor ${minFeeBps}`);
    return refuse(NOT_READY, "club_not_ready");
  }
  if (!env.PAY_IN_FULL_PMC_ID) {
    return err("Card payment is not configured for this environment (PAY_IN_FULL_PMC_ID unset).", 500);
  }
  const duesCents = team.dues_cents;
  if (!duesCents) return err("Team has no dues configured", 400);
  if (!planAmountAllowed(duesCents)) {
    return refuse("The payment plan isn't available for this amount. You can still pay in full, or ask your club about other options.", "plan_amount");
  }
  if (athlete.payment_status === PAID_OUTSIDE) return refuse(PAID_OUTSIDE_MESSAGE, "paid_outside");
  if (["paid_full", "bnpl_active", "bnpl_complete"].includes(athlete.payment_status)) {
    return refuse("This registration is already paid, or is being paid in installments.", "already_paid");
  }
  // The plan's emails go to the parent, so there has to be an address: the
  // one on the athlete's record, or one sent with this request when the
  // record has none.
  let parentEmail = typeof athlete.parent_email === "string" ? athlete.parent_email.trim() : "";
  if (!parentEmail && typeof body.parent_email === "string") {
    const typed = body.parent_email.trim();
    if (typed.length <= 254 && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(typed)) parentEmail = typed;
  }
  if (!parentEmail) return refuse("We need a parent's email address to set up the plan.", "email_required", 400);

  // Every plan that is running, anywhere, and every plan still in checkout,
  // with what is unpaid on them.
  const now = new Date();
  let open;
  let unpaid;
  try {
    open = await selectAll(env, "/payment_plans?status=in.(pending,active,paused)&select=id,status,athlete_id,parent_email,total_cents,terms_version,created_at,checkout_started_at");
    if (!open) throw new Error("plans");
    unpaid = await selectIn(env, "plan_installments", "plan_id", open.map((p) => p.id), "id,plan_id,number,amount_cents,status,checkout_session", "&status=neq.paid");
    if (!unpaid) throw new Error("installments");
  } catch (e) {
    console.error(`Plan refused, the plan tables could not be read: ${e && e.message}`);
    return refuse(UNAVAILABLE, "plan_unavailable");
  }
  const running = open.filter((p) => p.status !== "pending");
  if (running.some((p) => p.athlete_id === athlete.id)) {
    return refuse("There is already a payment plan for this athlete.", "plan_exists");
  }
  if (familyBlocked(parentEmail, running)) {
    return refuse("Your family has a payment plan that is paused. Once its missed payment is made, you can start a new plan. You can still pay in full.", "family_plan_paused");
  }
  // What is unpaid on running plans, plus what other families have in a
  // checkout that can still be paid.
  const others = open.filter((p) => p.status === "pending" && p.athlete_id !== athlete.id);
  const committed = totalOutstandingCents(running, unpaid) + pendingHoldCents(others, unpaid, now);
  if (!planFitsUnderCeiling(duesCents, committed)) {
    return refuse("The payment plan isn't available right now. You can still pay in full, or ask your club about other options.", "plan_capacity");
  }

  // An athlete has one unfinished plan at most. If this parent started the
  // same plan a moment ago it is used again, with a new checkout in place
  // of the old one. Otherwise the old one is cancelled.
  const today = todayInUS(now);
  const failed = () => err("We couldn't set up the plan just now. Nothing has been charged. Please try again in a moment.", 502);
  let plan = null;
  let installments = null;
  for (const p of open.filter((x) => x.status === "pending" && x.athlete_id === athlete.id)) {
    const parts = unpaid.filter((i) => i.plan_id === p.id);
    const first = parts.find((i) => i.number === 1);
    const same = !plan && first && parts.length === PLAN_PAYMENTS && p.total_cents === duesCents && p.terms_version === PLAN_TERMS_VERSION &&
      String(p.parent_email || "").trim().toLowerCase() === parentEmail.toLowerCase() &&
      pendingHoldCents([p], parts, now) > 0 && todayInUS(new Date(p.created_at)) === today;
    if (same) {
      const earlier = await closeOpenSession(env, first);
      if (earlier.state === "paid") return refuse("This plan's first payment has just been made. Give it a moment and reload the page.", "already_paid");
      if (earlier.state === "unknown") return failed();
      const full = await loadPlan(env, p.id);
      if (!full) return failed();
      plan = full.plan;
      installments = full.installments;
      continue;
    }
    if (!(await cancelPlan(env, p, parts)).ok) return failed();
  }
  if (!plan) {
    const created = await supabase(env, "POST", "/payment_plans", {
      athlete_id: athlete.id,
      club_id: club.id,
      parent_email: parentEmail,
      total_cents: duesCents,
      // The club's rate today, for every payment of this plan.
      fee_bps: feeBps,
      // Kept on the plan: it is what the parent agreed to.
      ...((await clubPaidUpfront(env, club.id)) ? { club_paid_upfront: true } : {}),
      status: "pending",
      terms_version: PLAN_TERMS_VERSION,
      consented_at: now.toISOString(),
      checkout_started_at: now.toISOString()
    });
    plan = created.ok && Array.isArray(created.data) ? created.data[0] : null;
    if (!plan || !plan.id) {
      console.error(`Plan could not be stored: athlete=${athlete.id} http=${created.status}`);
      return failed();
    }
    const stored = await supabase(env, "POST", "/plan_installments", planSchedule(duesCents, today).map((i) => ({
      plan_id: plan.id,
      number: i.number,
      amount_cents: i.amount_cents,
      due_date: i.due_date,
      status: "due"
    })));
    installments = stored.ok && Array.isArray(stored.data) ? stored.data.slice().sort(byNumber) : null;
    if (!installments || installments.length !== PLAN_PAYMENTS) {
      console.error(`Plan payments could not be stored: plan=${plan.id} http=${stored.status}`);
      await supabase(env, "PATCH", `/payment_plans?id=eq.${plan.id}`, { status: "cancelled" });
      return failed();
    }
    // The ceiling again, now that this plan is on record. Two plans started
    // at the same moment can each pass the first check without seeing the
    // other. Each sees the other here, because each looks after its own
    // plan is written. A plan that no longer fits is cancelled before any
    // checkout is opened for it, so nothing has been charged. When both
    // are over, both are turned away, and either can be started again.
    let fits = null;
    try {
      const openNow = await selectAll(env, "/payment_plans?status=in.(pending,active,paused)&select=id,status,athlete_id,total_cents,created_at,checkout_started_at");
      const unpaidNow = openNow ? await selectIn(env, "plan_installments", "plan_id", openNow.map((p) => p.id), "id,plan_id,number,amount_cents,status", "&status=neq.paid") : null;
      if (openNow && unpaidNow) {
        const committedNow = totalOutstandingCents(openNow.filter((p) => p.status !== "pending"), unpaidNow) +
          pendingHoldCents(openNow.filter((p) => p.status === "pending" && p.id !== plan.id), unpaidNow, new Date());
        fits = planFitsUnderCeiling(duesCents, committedNow);
      }
    } catch (e) {
      console.error(`Plan ${plan.id}: the ceiling could not be checked again: ${e && e.message}`);
    }
    if (!fits) {
      const backedOut = await cancelPlan(env, plan, installments, { pages: false });
      if (!backedOut.ok) console.error(`Plan ${plan.id} could not be cancelled after the ceiling was checked again. No checkout was opened for it.`);
      // The plans could not be read again: not a refusal, try again.
      if (fits === null) return failed();
      return refuse("The payment plan isn't available right now. You can still pay in full, or ask your club about other options.", "plan_capacity");
    }
  } else {
    const restarted = await supabase(env, "PATCH", `/payment_plans?id=eq.${plan.id}&status=eq.pending`, { checkout_started_at: now.toISOString() });
    if (!restarted.ok) return failed();
  }

  // The first payment: the same card checkout as paying in full, for the
  // first payment's amount, saving the card for the three that follow.
  const first = installments[0];
  const later = installments.slice(1);
  const firstFee = installmentFeeCents(first.amount_cents, planRate(plan, club));
  const metadata = planPaymentMetadata(plan, athlete.id, first.number);
  const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
  const sessionParams = {
    mode: "payment",
    ui_mode: "embedded_page",
    line_items: [{
      price_data: {
        currency: "usd",
        product_data: { name: `${athlete.name}, ${team.name} season dues, payment 1 of ${PLAN_PAYMENTS}` },
        unit_amount: first.amount_cents
      },
      quantity: 1
    }],
    customer_creation: "always",
    payment_intent_data: {
      setup_future_usage: "off_session",
      application_fee_amount: firstFee,
      transfer_data: { destination: club.stripe_account_id },
      metadata: {
        ...metadata,
        application_fee_cents: firstFee,
        cashback_offer: CASHBACK_OFFER_VERSION
      }
    },
    metadata,
    payment_method_configuration: env.PAY_IN_FULL_PMC_ID,
    excluded_payment_method_types: [STRIPE_METHOD_FOR_CHOICE.bank],
    custom_text: {
      submit: {
        message: `This is payment 1 of ${PLAN_PAYMENTS}. The other three payments of ${planMoney(later[0].amount_cents)} each will be charged to this card automatically on ${planListOf(later.map((i) => planDate(i.due_date)))}.`
      }
    },
    // The page closes by itself after about half an hour.
    expires_at: planCheckoutExpiry(),
    return_url: `${APP_URL}?checkout=return&athlete=${athlete.id}&session_id={CHECKOUT_SESSION_ID}`
  };
  const sessionRes = await stripe(env, "POST", "/checkout/sessions", sessionParams);
  if (!sessionRes.ok || !sessionRes.data?.id) {
    const se = sessionRes.data && sessionRes.data.error || {};
    console.error(
      `Plan checkout session failed: athlete=${athlete.id} club=${club.code} plan=${plan.id} ` +
      `amount_cents=${first.amount_cents} fee_cents=${firstFee} http=${sessionRes.status} ` +
      `stripe_type=${se.type} stripe_code=${se.code} param=${se.param} msg=${se.message}`
    );
    return err("We couldn't start checkout just now. Nothing has been charged. Please try again in a moment.", 502);
  }
  if (!(await keepSession(env, first, sessionRes.data.id))) return failed();
  return json({ client_secret: sessionRes.data.client_secret, checkout_session: sessionRes.data.id, plan: planForPage(plan, installments) });
}
__name(startPlan, "startPlan");

// --- One payment for several athletes ------------------------------------------
//
// Off until the COMBINED_CHECKOUT setting is "on". It is switched on by a
// person once migrations/2026-12-19-payments-one-row-per-athlete.sql has
// been applied: before that the database takes only one succeeded row per
// processor payment, and a combined payment needs one per athlete.
function combinedCheckoutOn(env) {
  return env.COMBINED_CHECKOUT === "on";
}
__name(combinedCheckoutOn, "combinedCheckoutOn");

// POST /checkout/combined  { athlete_ids: [...], payment_choice }
//
// One checkout page with a line for each athlete, at that athlete's own
// team's dues, and one payment to the club. The fee is worked out once, on
// the total. Every athlete has to be unpaid and at the same club, or
// nothing is started. The four-payment plan is not offered here: a plan is
// for one athlete.
async function startCombinedCheckout(request, env) {
  const turnAway = (error, reason, extra = {}, status = 409) => json({ error, reason, ...extra }, status);
  const NOT_READY = "This club isn't set up to take payments yet. PlayFund is finalizing their account. Nothing has been charged. Please check back shortly or contact your club.";
  if (!combinedCheckoutOn(env)) {
    return turnAway("Paying for several athletes together isn't available yet. You can pay for each athlete on their own.", "combined_unavailable");
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return err("Invalid JSON");
  }
  const paymentChoice = body && body.payment_choice;
  if (!PAYMENT_CHOICES.includes(paymentChoice)) return err("payment_choice must be 'bank', 'card' or 'klarna'");
  const ids = combinedAthleteIds(body.athlete_ids);
  if (!ids) return err(`athlete_ids must list ${COMBINED_MIN_ATHLETES} to ${COMBINED_MAX_ATHLETES} different athletes`);

  const athleteRes = await supabase(env, "GET", `/athletes?id=in.(${ids.join(",")})&select=id,name,team_id,club_id,approval_status,payment_status,bank_pending_at`);
  const found = athleteRes.ok && Array.isArray(athleteRes.data) ? athleteRes.data : [];
  const athletes = ids.map((id) => found.find((a) => String(a.id).toLowerCase() === id));
  if (athletes.some((a) => !a)) return err("Athlete not found", 404);
  const clubId = athletes[0].club_id;
  if (!clubId || athletes.some((a) => a.club_id !== clubId)) {
    return turnAway("These athletes are at different clubs, so they can't be paid for together. You can pay for each athlete on their own.", "different_clubs", {}, 400);
  }
  const pending = athletes.filter((a) => a.approval_status === "pending");
  if (pending.length) {
    return turnAway(`${nameList(pending.map((a) => a.name))} ${pending.length === 1 ? "is" : "are"} still waiting on the club to confirm they're on the roster. You can pay for the other athletes now.`, "athlete_pending", { athlete_ids: pending.map((a) => a.id) }, 403);
  }
  // Only athletes with nothing paid and no plan. Anything else is paid for
  // on the athlete's own page, which knows what is left.
  const started = athletes.filter((a) => !isUnpaidStatus(a.payment_status));
  if (started.length) {
    return turnAway(`${nameList(started.map((a) => a.name))} ${started.length === 1 ? "is" : "are"} already paid or being paid. You can pay for the other athletes now.`, "not_unpaid", { athlete_ids: started.map((a) => a.id) });
  }
  // A bank payment already on its way for one of them: paying again would
  // charge the family twice.
  const clearing = athletes.filter((a) => bankClearing(a));
  if (clearing.length) {
    return turnAway(`A bank payment for ${nameList(clearing.map((a) => a.name))} is on its way and takes a few business days to clear, so there is nothing to pay for ${clearing.length === 1 ? "that registration" : "those registrations"} right now. You can pay for the other athletes now.`, "bank_pending", { athlete_ids: clearing.map((a) => a.id) });
  }
  const teamIds = [...new Set(athletes.map((a) => a.team_id))];
  const teamRes = await supabase(env, "GET", `/teams?id=in.(${teamIds.join(",")})&select=id,name,dues_cents`);
  const teams = teamRes.ok && Array.isArray(teamRes.data) ? teamRes.data : [];
  const teamOf = (a) => teams.find((t) => t.id === a.team_id);
  if (athletes.some((a) => !teamOf(a))) return err("Team not found", 404);
  // A team with no dues set is left to the athlete's own page.
  const noDues = athletes.filter((a) => !(Number.isInteger(teamOf(a).dues_cents) && teamOf(a).dues_cents > 0));
  if (noDues.length) {
    return turnAway(`${nameList(noDues.map((a) => a.name))} can't be paid for together with the others. You can pay for the other athletes now.`, "no_dues", { athlete_ids: noDues.map((a) => a.id) }, 400);
  }
  const clubRes = await supabase(env, "GET", `/clubs?id=eq.${clubId}&select=id,name,code,stripe_account_id,fee_bps,fee_agreed_at`);
  const club = clubRes.data?.[0];
  if (!club) return err("Club not found", 404);
  if (!club.stripe_account_id) return err("This club hasn't connected Stripe yet", 400);
  // The same gates as paying for one athlete, checked where the money moves.
  if (!club.fee_agreed_at) return err(NOT_READY, 409);

  const entries = athletes.map((a) => ({ athlete_id: String(a.id).toLowerCase(), amount_cents: teamOf(a).dues_cents }));
  const totalCents = entries.reduce((sum, e) => sum + e.amount_cents, 0);
  const klarnaBps = club.fee_bps != null ? club.fee_bps : Math.round(KLARNA_PERCENT * 1e4);
  if (paymentChoice === "klarna") {
    // The limit is on the amount of the payment, so on the total here.
    if (totalCents > KLARNA_MAX_AMOUNT_CENTS) {
      return turnAway("Installments aren't available for this total. You can pay the total in full, or pay for each athlete on their own.", "bnpl_unavailable");
    }
    const minFeeBpsAtCharge = parseInt(env.MIN_FEE_BPS, 10);
    if (Number.isInteger(minFeeBpsAtCharge) && klarnaBps < minFeeBpsAtCharge) {
      console.error(`Blocked combined checkout: club ${club.code} has fee_bps ${klarnaBps}, below floor ${minFeeBpsAtCharge}`);
      return err(NOT_READY, 409);
    }
  }
  // One fee, on the total: it is one payment.
  const applicationFeeAmount = applicationFeeCents(totalCents, paymentChoice, { klarnaPercent: klarnaBps / 1e4 });
  const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
  const metadata = combinedMetadata(entries);
  const sessionParams = {
    mode: "payment",
    ui_mode: "embedded_page",
    line_items: athletes.map((a, i) => ({
      price_data: {
        currency: "usd",
        product_data: { name: `${a.name}, ${teamOf(a).name} season dues` },
        unit_amount: entries[i].amount_cents
      },
      quantity: 1
    })),
    payment_intent_data: {
      application_fee_amount: applicationFeeAmount,
      transfer_data: { destination: club.stripe_account_id },
      metadata: {
        ...metadata,
        payment_choice: paymentChoice,
        application_fee_cents: applicationFeeAmount,
        cashback_offer: CASHBACK_OFFER_VERSION
      }
    },
    metadata: { ...metadata, payment_choice: paymentChoice },
    return_url: `${APP_URL}?checkout=return&athlete=${entries[0].athlete_id}&combined=${entries.length}&session_id={CHECKOUT_SESSION_ID}`
  };
  // One payment method per page, as for one athlete. See the notes there.
  if (paymentChoice === "card") {
    if (!env.PAY_IN_FULL_PMC_ID) {
      return err("Card payment is not configured for this environment (PAY_IN_FULL_PMC_ID unset).", 500);
    }
    sessionParams.payment_method_configuration = env.PAY_IN_FULL_PMC_ID;
    sessionParams.excluded_payment_method_types = [STRIPE_METHOD_FOR_CHOICE.bank];
  } else {
    sessionParams.payment_method_types = [STRIPE_METHOD_FOR_CHOICE[paymentChoice]];
  }
  const sessionRes = await stripe(env, "POST", "/checkout/sessions", sessionParams);
  if (!sessionRes.ok) {
    const se = sessionRes.data && sessionRes.data.error || {};
    console.error(
      `Combined checkout session failed: athletes=${ids.join(",")} club=${club.code} ` +
      `choice=${paymentChoice} amount_cents=${totalCents} fee_cents=${applicationFeeAmount} http=${sessionRes.status} ` +
      `stripe_type=${se.type} stripe_code=${se.code} param=${se.param} msg=${se.message}`
    );
    if (paymentChoice === "klarna" && se.type === "invalid_request_error") {
      return turnAway("Installments aren't available for this total. You can pay the total in full, or pay for each athlete on their own.", "bnpl_unavailable");
    }
    if (paymentChoice === "bank" && se.type === "invalid_request_error") {
      return turnAway("Paying by bank isn't available right now. Nothing has been charged. You can still pay by card.", "bank_unavailable");
    }
    return err("We couldn't start checkout just now. Nothing has been charged. Please try again in a moment.", 502);
  }
  return json({ client_secret: sessionRes.data.client_secret, checkout_session: sessionRes.data.id, total_cents: totalCents });
}
__name(startCombinedCheckout, "startCombinedCheckout");

// A combined payment succeeded: one payments row per athlete, each for the
// share fixed at checkout, then each athlete's status and one receipt.
//
// The rows are written together, so either every athlete is on record or
// none is. Anything that leaves the payment unrecorded is answered with an
// error, so the processor reports it again.
async function combinedPaymentSucceeded(env, pi, metadata, eventId) {
  const again = (why) => {
    console.error(`Combined payment ${pi.id} could not be recorded: ${why}`);
    return err("The payment could not be recorded. Send it again.", 500);
  };
  const entries = combinedEntries(metadata);
  const total = entries.reduce((sum, e) => sum + e.amount_cents, 0);
  if (!entries.length || total !== pi.amount_received) {
    // Not something a second report can put right. A person looks.
    await alertPlanStaff(env, "a combined payment's athletes and amounts could not be read, so it is not on record", [
      `Payment: ${pi.id}`,
      `Amount received: ${pi.amount_received}`,
      `Athletes: ${metadata.athlete_ids || "none"}`,
      `Amounts: ${metadata.athlete_amounts || "none"}`
    ]);
    return json({ received: true, recorded: false });
  }
  const paymentMethod = pi.payment_method_types?.[0] || "card";
  const ids = entries.map((e) => e.athlete_id);
  const rowsPath = `/payments?stripe_payment_intent=eq.${encodeURIComponent(pi.id)}&status=eq.succeeded&select=athlete_id`;
  const recordedIds = (res) => new Set((res.data || []).map((p) => String(p.athlete_id).toLowerCase()));
  const seen = await supabase(env, "GET", rowsPath);
  if (!seen.ok || !Array.isArray(seen.data)) return again(`payments could not be read, http=${seen.status}`);
  const missing = entries.filter((e) => !recordedIds(seen).has(e.athlete_id));
  if (missing.length) {
    const added = await supabase(env, "POST", "/payments", missing.map((e) => ({
      athlete_id: e.athlete_id,
      stripe_payment_intent: pi.id,
      // The report's id goes on one row only, the first athlete's.
      stripe_event_id: e.athlete_id === ids[0] ? eventId : null,
      amount_cents: e.amount_cents,
      status: "succeeded",
      payment_method: paymentMethod,
      notes: `Stripe event ${eventId}. Combined payment for ${entries.length} athletes.`
    })));
    if (uniqueRefusal(added)) {
      // Another report of this payment may be writing the same rows this
      // moment. If they are all there now, that report does the rest. If
      // not, the database is refusing a second row for one payment: the
      // migration has not been applied.
      const now = await supabase(env, "GET", rowsPath);
      if (now.ok && Array.isArray(now.data) && entries.every((e) => recordedIds(now).has(e.athlete_id))) {
        return json({ received: true, duplicate: true });
      }
      return again("the database refused one row per athlete. Has migrations/2026-12-19-payments-one-row-per-athlete.sql been applied?");
    }
    if (!added.ok) return again(`payment rows could not be written, http=${added.status}`);
  }
  const athleteRes = await supabase(env, "GET", `/athletes?id=in.(${ids.join(",")})&select=id,name,team_id,club_id,payment_status,parent_email`);
  const athletes = entries.map((e) => (athleteRes.data || []).find((a) => String(a.id).toLowerCase() === e.athlete_id)).filter(Boolean);
  if (!athletes.length) return json({ received: true });
  // The address typed at checkout, for any athlete with none on record.
  const checkoutEmail = pi.receipt_email || pi.charges?.data?.[0]?.billing_details?.email || null;
  const noEmail = athletes.filter((a) => !a.parent_email);
  if (checkoutEmail && noEmail.length) {
    await supabase(env, "PATCH", `/athletes?id=in.(${noEmail.map((a) => a.id).join(",")})&parent_email=is.null`, { parent_email: checkoutEmail });
    for (const a of noEmail) a.parent_email = checkoutEmail;
  }
  const teamIds = [...new Set(athletes.map((a) => a.team_id))];
  const teamRes = await supabase(env, "GET", `/teams?id=in.(${teamIds.join(",")})&select=id,name,dues_cents`);
  const teams = teamRes.data || [];
  const paidRes = await supabase(env, "GET", `/payments?athlete_id=in.(${ids.join(",")})&status=eq.succeeded&select=athlete_id,amount_cents`);
  // Each athlete's status, by the same rule as a payment for one athlete.
  const byStatus = {};
  for (const a of athletes) {
    const dues = teams.find((t) => t.id === a.team_id)?.dues_cents || 0;
    const paid = (paidRes.data || []).filter((p) => p.athlete_id === a.id).reduce((sum, p) => sum + p.amount_cents, 0);
    const onPlan = a.payment_status === "plan_active" || a.payment_status === "plan_paused";
    let status;
    if (paymentMethod === "klarna") status = paid >= dues ? "bnpl_complete" : "bnpl_active";
    else status = paid >= dues ? "paid_full" : onPlan ? a.payment_status : "bnpl_active";
    if (a.payment_status === "paid_full") status = "paid_full";
    a.new_status = status;
    (byStatus[status] || (byStatus[status] = [])).push(a.id);
  }
  for (const [status, list] of Object.entries(byStatus)) {
    const saved = await supabase(env, "PATCH", `/athletes?id=in.(${list.join(",")})`, { payment_status: status, payment_method: paymentMethod, bank_pending_at: null });
    if (!saved.ok) return again(`athlete statuses could not be written, http=${saved.status}`);
  }
  // A four-payment plan one of them had stops here, as for one athlete.
  const settled = athletes.filter((a) => a.new_status !== "plan_active" && a.new_status !== "plan_paused");
  if (settled.length) {
    const plans = await supabase(env, "GET", `/payment_plans?athlete_id=in.(${settled.map((a) => a.id).join(",")})&status=in.(pending,active,paused)&select=athlete_id`);
    const withPlans = plans.ok && Array.isArray(plans.data) ? [...new Set(plans.data.map((p) => p.athlete_id))] : settled.map((a) => a.id);
    for (const athleteId of withPlans) await cancelAthletePlans(env, athleteId);
  }
  // One receipt for the whole payment, to each parent address on record.
  // Only the report that wrote the rows sends it.
  if (missing.length) {
    const clubRes = await supabase(env, "GET", `/clubs?id=eq.${athletes[0].club_id}&select=id,name`);
    const club = clubRes.data?.[0];
    if (club) {
      const combined = {
        names: athletes.map((a) => a.name),
        lines: athletes.map((a) => ({
          name: a.name,
          team: teams.find((t) => t.id === a.team_id)?.name || "",
          amount_cents: entries.find((e) => e.athlete_id === String(a.id).toLowerCase()).amount_cents
        }))
      };
      const everyStatus = athletes.every((a) => a.new_status === "bnpl_complete") ? "bnpl_complete" : athletes[0].new_status;
      const sentTo = new Set();
      for (const a of athletes) {
        const address = String(a.parent_email || "").trim().toLowerCase();
        if (!address || sentTo.has(address)) continue;
        sentTo.add(address);
        await sendReceiptEmail(env, club, a, total, paymentMethod, everyStatus, pi.id, new Date(pi.created * 1e3), null, null, combined);
      }
    }
  }
  return json({ received: true, combined: entries.length });
}
__name(combinedPaymentSucceeded, "combinedPaymentSucceeded");

// --- Payments arriving ---------------------------------------------------------

// The number of the plan payment a processor payment is for, or null when
// it is not a plan payment.
function planInstallmentNumber(metadata) {
  if (!metadata || !metadata.plan_id || !PLAN_ID_RE.test(String(metadata.plan_id))) return null;
  const number = parseInt(metadata.installment, 10);
  return number >= 1 && number <= PLAN_PAYMENTS ? number : null;
}
__name(planInstallmentNumber, "planInstallmentNumber");
// Writes a payment into its plan, and everything that follows from it:
// the installment is paid, the card is kept, the plan moves on, and the
// athlete's status follows the plan.
//
//   the first payment           the plan becomes active
//   the last payment            the plan is complete, the athlete paid in full
//   the last missed payment     a paused plan picks up again, and what is
//                               left is re-dated from today
//   a payment being retried     later payments due within a few days, or
//                               already past, are re-dated from today
//
// Safe to run again for the same payment: each step looks at what is
// already on record and only writes what is missing. Throws PlanWriteError
// if any write does not happen, leaving the rest for the next run.
//
// The plan's own row is written only while its status is still what was
// read. If the plan was cancelled in the meantime the payment stays
// recorded on its installment, nothing else is written, and
// { cancelled: true } comes back: a cancelled plan is never made active or
// complete.
//
// If another payment marked the installment paid while this one was being
// recorded, nothing is written and { duplicate: true } comes back: this
// payment is not the plan's, and a person refunds it.
//
// ctx: { plan, installments, athlete }. card: { customer, payment_method }
// when this payment's card is to become the one the plan charges, else
// null. options.pagePaid: the payment was found on the installment's own
// checkout page, so that page needs no closing.
async function settlePlanPayment(env, ctx, inst, paymentIntent, card, options = {}) {
  const { plan, installments, athlete } = ctx;
  let changed = false;
  let redated = [];
  const redate = async (list) => {
    for (const r of list) {
      const fresh = {
        due_date: r.due_date, status: "due", attempt_state: null, last_error: null, first_attempt_at: null,
        stuck_runs: 0, reminder_sent_at: null, reminder_claimed_at: null, failed_email_sent_at: null, retry_email_sent_at: null
      };
      planMust(await supabase(env, "PATCH", `/plan_installments?id=eq.${r.id}&status=neq.paid`, fresh), `plan ${plan.id} payment ${r.number} new date`);
      Object.assign(installments.find((i) => i.id === r.id), fresh);
    }
    return list;
  };
  if (inst.status !== "paid") {
    // A checkout page still open for this payment is closed first, so it
    // cannot be paid on top of this.
    if (inst.checkout_session && !options.pagePaid) {
      const page = await closeOpenSession(env, inst);
      if (page.state === "unknown") throw new PlanWriteError(`plan ${plan.id} payment ${inst.number}: its open checkout page could not be closed`);
    }
    // Paid while it was being retried: the payments after it were waiting.
    // Any that would now land within a few days move on, before this one
    // is marked, so a run that stops here does it again.
    if (inst.status === "failed_retrying") {
      redated = await redate(laterToRedate(plan, installments, inst, todayInUS()));
    }
    const marked = await supabaseReturning(env, "PATCH", `/plan_installments?id=eq.${inst.id}&status=neq.paid`, {
      status: "paid",
      paid_at: new Date().toISOString(),
      stripe_payment_intent: paymentIntent,
      checkout_session: null,
      attempt_state: null,
      last_error: null,
      stuck_runs: 0
    });
    if (!marked) throw new PlanWriteError(`plan ${plan.id} payment ${inst.number} could not be marked paid`);
    if (marked.length) {
      Object.assign(inst, { status: "paid", stripe_payment_intent: paymentIntent, checkout_session: null, attempt_state: null, stuck_runs: 0 });
      changed = true;
    } else {
      // Nothing matched, so something else marked it paid a moment ago.
      // Go by what is stored: this same payment, and the rest carries on,
      // or another payment, and this one is not the plan's.
      const stored = planMust(await supabase(env, "GET", `/plan_installments?id=eq.${inst.id}&select=*`), `plan ${plan.id} payment ${inst.number}`).data?.[0];
      if (!stored || stored.status !== "paid") throw new PlanWriteError(`plan ${plan.id} payment ${inst.number} could not be marked paid`);
      if (stored.stripe_payment_intent && paymentIntent && stored.stripe_payment_intent !== paymentIntent) {
        Object.assign(inst, stored);
        return { duplicate: true, before: plan.status, after: plan.status, redated, changed: false, athleteStatus: athlete ? athlete.payment_status : null };
      }
      if (!stored.stripe_payment_intent && paymentIntent) {
        planMust(await supabase(env, "PATCH", `/plan_installments?id=eq.${inst.id}`, { stripe_payment_intent: paymentIntent }), `plan ${plan.id} payment ${inst.number} reference`);
        stored.stripe_payment_intent = paymentIntent;
      }
      Object.assign(inst, stored);
    }
  } else if (!inst.stripe_payment_intent && paymentIntent) {
    planMust(await supabase(env, "PATCH", `/plan_installments?id=eq.${inst.id}`, { stripe_payment_intent: paymentIntent }), `plan ${plan.id} payment ${inst.number} reference`);
    inst.stripe_payment_intent = paymentIntent;
  }
  const before = plan.status;
  const after = planStatusAfterPayment(plan, installments);
  const update = { status: after };
  if (card && card.customer && card.payment_method &&
      (plan.stripe_customer !== card.customer || plan.stripe_payment_method !== card.payment_method)) {
    update.stripe_customer = card.customer;
    update.stripe_payment_method = card.payment_method;
  }
  // Picking up after a pause: the payments still to come are two weeks
  // apart again, counted from today, and are reminded afresh. The time
  // the paused email went stays on the plan, because it still counts
  // toward the limit on emails to the family. It is cleared if the plan
  // is ever paused again, which is weeks later at the soonest.
  if (before === "paused" && after === "active") {
    redated = await redate(redatedInstallments(plan, installments, todayInUS()));
  }
  const written = await supabaseReturning(env, "PATCH", `/payment_plans?id=eq.${plan.id}&status=eq.${before}`, update);
  if (!written) throw new PlanWriteError(`plan ${plan.id} status could not be written`);
  if (!written.length) {
    const live = planMust(await supabase(env, "GET", `/payment_plans?id=eq.${plan.id}&select=status`), `plan ${plan.id} status`);
    if (live.data?.[0]?.status !== "cancelled") throw new PlanWriteError(`plan ${plan.id} changed while a payment was being recorded`);
    plan.status = "cancelled";
    return { cancelled: true, before, after: "cancelled", redated, changed: true, athleteStatus: athlete ? athlete.payment_status : null };
  }
  if (after !== before || Object.keys(update).length > 1) changed = true;
  Object.assign(plan, update);
  // The athlete follows the plan, and never goes back from paid in full.
  const target = after === "complete" ? "paid_full" : after === "paused" ? "plan_paused" : "plan_active";
  if (athlete && athlete.payment_status !== target && athlete.payment_status !== "paid_full") {
    planMust(await supabase(env, "PATCH", `/athletes?id=eq.${plan.athlete_id}`, { payment_status: target, payment_method: "card" }), `plan ${plan.id} athlete status`);
    athlete.payment_status = target;
    changed = true;
  }
  return { before, after, redated, changed, athleteStatus: athlete && athlete.payment_status === "paid_full" ? "paid_full" : target };
}
__name(settlePlanPayment, "settlePlanPayment");
// Records a succeeded payment that names a plan.
//
// writeRow(note) puts the payment on record in the payments table. It is
// called once the plan has been read and before anything else is written.
// It returns true the first time this payment is recorded, and staff are
// told about a problem only then, so a payment delivered again does not
// tell them again.
//
// Returns { kind }:
//   "recorded"   written into the plan (see settlePlanPayment)
//   "duplicate"  the payment it is for was already paid by another payment
//   "cancelled"  the plan was cancelled before this arrived, or the
//                registration was paid another way before the plan began
//   "mismatch"   it names a plan that does not exist, another athlete's
//                plan, or an amount that is not the payment's amount
// For the last three the money is on record as a payment and nothing else
// changes. A person refunds it.
//
// Throws PlanWriteError when the plan cannot be read or written, so the
// caller can ask the processor to deliver the payment again.
async function recordPlanPayment(env, pi, metadata, athlete, writeRow) {
  const number = planInstallmentNumber(metadata);
  const loaded = await readPlan(env, metadata.plan_id);
  const details = [
    `Payment at the processor: ${pi.id}`,
    `Amount: ${planMoney(pi.amount_received || 0)}`,
    `Plan: ${metadata.plan_id}, payment ${number} of ${PLAN_PAYMENTS}`,
    `Athlete id: ${metadata.athlete_id}`,
    "It is recorded as a payment. It has not been counted toward the plan and no receipt was sent."
  ];
  const aside = async (what, kind) => {
    const fresh = await writeRow(`Not counted toward the plan: ${what}`);
    if (fresh) await alertPlanStaff(env, what, details);
    return { kind, fresh };
  };
  if (!loaded) return aside("a payment names a plan that does not exist", "mismatch");
  const { plan, installments } = loaded;
  const inst = installments.find((i) => i.number === number);
  if (!inst || String(metadata.athlete_id) !== String(plan.athlete_id)) {
    return aside("a plan payment does not match its plan", "mismatch");
  }
  if (pi.amount_received !== inst.amount_cents) {
    return aside("a plan payment is for the wrong amount", "mismatch");
  }
  if (inst.status === "paid" && inst.stripe_payment_intent && inst.stripe_payment_intent !== pi.id) {
    return aside("a plan payment was taken twice and needs a refund", "duplicate");
  }
  // A payment already written on its installment is this plan's payment,
  // even when the plan is complete: the run that took the last payment
  // marks the plan complete before the processor's report of that payment
  // arrives here, and a report delivered again finishes whatever an earlier
  // delivery left undone. It is recorded and receipted like any other.
  const own = inst.status === "paid" && !!inst.stripe_payment_intent && inst.stripe_payment_intent === pi.id;
  if (plan.status === "cancelled" || (plan.status === "complete" && !own)) {
    return aside("a payment arrived for a cancelled plan and needs a refund", "cancelled");
  }
  if (plan.status === "pending" && ["paid_full", "bnpl_active", "bnpl_complete"].includes(athlete.payment_status)) {
    // The registration was paid another way while this checkout was open.
    // Its only page is the one this payment was made on, so there is no
    // page to close.
    const done = await cancelPlan(env, plan, installments, { pages: false });
    if (!done.ok) throw new PlanWriteError(`plan ${plan.id} could not be cancelled`);
    return aside("a payment arrived for a cancelled plan and needs a refund", "cancelled");
  }
  const fresh = await writeRow(null);
  // The card this payment used becomes the plan's card only when the parent
  // chose it: in the first checkout, or on a pay link. An automatic charge
  // used the card already on the plan, and the plan's card may have been
  // changed since, so its report never writes the card back.
  const chosen = number === 1 || metadata.plan_source === "link";
  const settled = await settlePlanPayment(env, { plan, installments, athlete }, inst, pi.id, chosen ? {
    customer: processorId(pi.customer),
    payment_method: processorId(pi.payment_method)
  } : null);
  if (settled.duplicate) {
    // Paid by another payment while this one was being recorded.
    await alertPlanStaff(env, "a plan payment was taken twice and needs a refund", details);
    return { kind: "duplicate", fresh };
  }
  if (settled.cancelled) {
    // Cancelled while this payment was being recorded.
    await alertPlanStaff(env, "a payment arrived for a cancelled plan and needs a refund", details);
    return { kind: "cancelled", fresh };
  }
  const next = installments.filter((i) => i.status !== "paid").sort(byNumber)[0];
  let note;
  if (settled.after === "complete") {
    note = `This was the last of your ${PLAN_PAYMENTS} payments. Nothing else is due.`;
  } else if (settled.redated.length) {
    note = `This is payment ${number} of ${PLAN_PAYMENTS} on your payment plan. ` +
      (settled.before === "paused" ? "Your plan is running again. " : "") +
      `The remaining ${settled.redated.length === 1 ? "payment is" : "payments are"} now due on ${planListOf(settled.redated.map((r) => planDate(r.due_date)))}.`;
  } else {
    note = `This is payment ${number} of ${PLAN_PAYMENTS} on your payment plan.${next ? ` The next payment, ${planMoney(next.amount_cents)}, is due on ${planDate(next.due_date)}.` : ""}`;
  }
  return {
    kind: "recorded",
    fresh,
    plan,
    installments,
    changed: settled.changed,
    athleteStatus: settled.athleteStatus,
    note
  };
}
__name(recordPlanPayment, "recordPlanPayment");
// The webhook's answer to a succeeded payment on a plan. The payment is put
// on record, written into its plan, and the parent gets a receipt. If any
// of that cannot be written the answer is an error, so the processor
// delivers the payment again, and everything here is safe to run again.
//
// A payment whose athlete is no longer on record cannot be recorded at all.
// Asking for it again would never help, so staff are told and the answer is
// an ordinary one.
// Pays a club in full at the start. Called when the first payment of a plan
// is on record, for a plan made while its club had that switched on. The
// club's share of the payments still to come is sent in one transfer from
// PlayFund's balance at the processor. Each payment is first set aside
// (advance_cents), which is what keeps it with PlayFund when the parent
// makes it, then the transfer is made, then its reference is written.
//
// If the transfer cannot be made, for example because the balance is too
// low, what was set aside is released, staff are told, and the club is paid
// for each payment as the parent makes it, as on any other plan. Safe to
// call again: a payment already sent is left alone, and the processor
// answers a repeat of the same transfer with the first one.
async function advanceClubShare(env, plan, installments) {
  if (!advanceShares(plan, installments, 0).length) return;
  const told = (what, lines) => alertPlanStaff(env, what, [`Plan: ${plan.id}`, ...lines]);
  const asUsual = "The club is paid for each of this plan's payments as the parent makes it.";
  let claimedNow = [];
  try {
    const clubRes = await supabase(env, "GET", `/clubs?id=eq.${plan.club_id}&select=id,name,stripe_account_id,fee_bps`);
    const club = clubRes.data?.[0];
    if (!club || !club.stripe_account_id) {
      await told("a club that is paid in full at the start could not be paid, because its account at the processor could not be read", [asUsual]);
      return;
    }
    const rows = advanceShares(plan, installments, planRate(plan, club));
    const groups = new Map();
    for (const r of rows) {
      if (r.claimed || r.cents <= 0) continue;
      groups.set(r.cents, [...(groups.get(r.cents) || []), r.id]);
    }
    for (const [cents, ids] of groups) {
      const got = await supabaseReturning(env, "PATCH", `/plan_installments?id=in.(${ids.join(",")})&advance_cents=eq.0&status=neq.paid&shortfall_sent_cents=eq.0`, { advance_cents: cents });
      for (const g of got || []) claimedNow.push(g.id);
    }
    const covered = rows.filter((r) => r.cents > 0 && (r.claimed || claimedNow.includes(r.id)));
    const total = covered.reduce((sum, r) => sum + r.cents, 0);
    if (!covered.length || total <= 0) return;
    const sent = await stripe(env, "POST", "/transfers", {
      amount: total,
      currency: "usd",
      destination: club.stripe_account_id,
      transfer_group: `plan_${plan.id}`,
      description: "Payment plan: the club's share of the payments still to come",
      metadata: { [PLAN_ADVANCE_LABEL]: plan.id, athlete_id: plan.athlete_id }
    }, { idempotencyKey: `plan-advance-${plan.id}` });
    if (!sent.ok || !sent.data || !sent.data.id) {
      const reason = sent.data && sent.data.error ? (sent.data.error.code || sent.data.error.type || "") : "";
      let released = !claimedNow.length;
      if (claimedNow.length) {
        const back = await supabaseReturning(env, "PATCH", `/plan_installments?id=in.(${claimedNow.join(",")})&advance_transfer_id=is.null`, { advance_cents: 0 });
        released = !!back && back.length === claimedNow.length;
      }
      claimedNow = [];
      await told("a club that is paid in full at the start was not sent its share of a plan's later payments", [
        `Club: ${club.name}`,
        `Amount that was to be sent: ${planMoney(total)}`,
        `The processor's answer: ${reason || "none"}`,
        released && covered.every((r) => !r.claimed)
          ? asUsual
          : "Some of this plan's payments are still set aside as if the club had been sent them. Look at the plan in the staff screen before its next payment is due."
      ]);
      return;
    }
    const ids = covered.map((r) => r.id);
    const written = await supabaseReturning(env, "PATCH", `/plan_installments?id=in.(${ids.join(",")})`, { advance_transfer_id: sent.data.id });
    for (const i of installments) {
      const row = covered.find((r) => r.id === i.id);
      if (row) Object.assign(i, { advance_cents: row.cents, advance_transfer_id: sent.data.id });
    }
    if (!written || written.length !== ids.length) {
      await told("a club was sent its share of a plan's later payments, and the transfer's reference could not be written on the plan", [
        `Club: ${club.name}`,
        `Transfer at the processor: ${sent.data.id}`,
        `Amount: ${planMoney(total)}`,
        "The payments stay with PlayFund as the parent makes them. Nothing needs sending again."
      ]);
    }
  } catch (e) {
    console.error(`Advance for plan ${plan.id} did not finish: ${e && e.message}`);
    await told("paying a club in full at the start did not finish, and it is not known whether the club was sent the money", [
      "Look for a transfer for this plan at the processor, and at the plan in the staff screen, before its next payment is due."
    ]);
  }
}
__name(advanceClubShare, "advanceClubShare");
async function planPaymentSucceeded(env, pi, metadata, eventId) {
  const athleteId = metadata.athlete_id;
  const number = planInstallmentNumber(metadata);
  try {
    // On record already? Looked up by the payment, not the delivery, so the
    // same payment is never recorded twice. A row the daily run added has
    // no delivery on it yet.
    const seen = planMust(await supabase(env, "GET", `/payments?stripe_payment_intent=eq.${encodeURIComponent(pi.id)}&status=eq.succeeded&select=id,stripe_event_id`), "payments");
    const rows = Array.isArray(seen.data) ? seen.data : [];
    const delivered = rows.some((r) => r.stripe_event_id);
    const athleteRes = planMust(await supabase(env, "GET", `/athletes?id=eq.${encodeURIComponent(athleteId)}&select=id,name,team_id,club_id,payment_status,parent_email`), "athlete");
    const athlete = athleteRes.data?.[0];
    if (!athlete) {
      await alertPlanStaff(env, "a plan payment arrived for an athlete who is no longer on record and needs a refund", [
        `Payment at the processor: ${pi.id}`,
        `Amount: ${planMoney(pi.amount_received || 0)}`,
        `Plan: ${metadata.plan_id}, payment ${number} of ${PLAN_PAYMENTS}`,
        `Athlete id: ${athleteId}`,
        "It could not be recorded, because there is no athlete to record it against. No receipt was sent."
      ]);
      return json({ received: true, plan: "no_athlete" });
    }
    const writeRow = async (note) => {
      if (delivered) return false;
      if (rows.length) {
        planMust(await supabase(env, "PATCH", `/payments?id=eq.${rows[0].id}`, { stripe_event_id: eventId }), "payment row");
        return true;
      }
      const added = await supabase(env, "POST", "/payments", {
        athlete_id: athleteId,
        stripe_payment_intent: pi.id,
        stripe_event_id: eventId,
        amount_cents: pi.amount_received,
        status: "succeeded",
        // A plan payment is always a card. The processor lists every
        // method an automatic charge could have used, so the first is
        // not to be relied on.
        payment_method: "card",
        installment_number: number,
        notes: note || `Stripe event ${eventId}`
      });
      if (!uniqueRefusal(added)) {
        planMust(added, "payment row");
        return true;
      }
      // A row for this payment appeared since it was looked for. If
      // another report of the payment wrote it, that report does the rest.
      // If the daily run wrote it, it has no report on it yet, and this
      // one takes it, with an update that only one report can make.
      const now = planMust(await supabase(env, "GET", `/payments?stripe_payment_intent=eq.${encodeURIComponent(pi.id)}&status=eq.succeeded&select=id,stripe_event_id`), "payments");
      const row = Array.isArray(now.data) ? now.data[0] : null;
      if (!row) throw new PlanWriteError("payment row");
      if (row.stripe_event_id) throw new PlanAlreadyRecorded();
      const taken = await supabaseReturning(env, "PATCH", `/payments?id=eq.${row.id}&stripe_event_id=is.null`, { stripe_event_id: eventId });
      if (!taken) throw new PlanWriteError("payment row");
      if (!taken.length) throw new PlanAlreadyRecorded();
      return true;
    };
    const paid = await recordPlanPayment(env, pi, metadata, athlete, writeRow);
    if (paid.kind !== "recorded") return json({ received: true, plan: paid.kind });
    // A club that is paid in full at the start is sent its share of the
    // later payments now. Before the check below, so a delivery that was
    // cut short is finished by the next one.
    if (number === 1 && paid.plan && paid.plan.club_paid_upfront === true && paid.plan.status === "active") {
      await advanceClubShare(env, paid.plan, paid.installments || []);
    }
    // Delivered before, and nothing was left to write: the emails went out
    // then.
    if (!paid.fresh && !paid.changed) return json({ received: true, duplicate: true });
    const checkoutEmail = pi.receipt_email || pi.charges?.data?.[0]?.billing_details?.email || null;
    if (checkoutEmail && !athlete.parent_email) {
      await supabase(env, "PATCH", `/athletes?id=eq.${athleteId}`, { parent_email: checkoutEmail });
      athlete.parent_email = checkoutEmail;
    }
    const clubRes = await supabase(env, "GET", `/clubs?id=eq.${athlete.club_id}&select=id,name,code`);
    const club = clubRes.data?.[0];
    if (club) {
      // A plan's emails never name the child in the subject. The receipt's
      // subject starts with PlayFund's name and says it is a receipt.
      await sendReceiptEmail(env, club, athlete, pi.amount_received, "card", paid.athleteStatus, pi.id, new Date(pi.created * 1e3), paid.note,
        `PlayFund receipt: ${planMoney(pi.amount_received)} for your payment plan with ${club.name}`);
      // The first payment of a plan: the parent also gets the schedule,
      // once, however many times this payment is delivered. Like the
      // receipt, it answers a payment the parent has just made, so it goes
      // at once: the contact hours and the weekly limit are for the emails
      // the daily run starts, not for this.
      if (number === 1 && paid.plan.status !== "pending") {
        const ctx = { plan: paid.plan, installments: paid.installments, athlete, club };
        await sendPlanNoticeOnce(env, "payment_plans", paid.plan, "confirmed_email_sent_at", () => sendPlanConfirmedEmail(env, ctx));
      }
    }
    return json({ received: true });
  } catch (e) {
    if (e instanceof PlanAlreadyRecorded) return json({ received: true, duplicate: true });
    console.error(`Plan payment could not be recorded in full: payment=${pi.id} plan=${metadata.plan_id} installment=${number} ${e && e.message}`);
    return err("The payment could not be recorded in full. Send it again.", 500);
  }
}
__name(planPaymentSucceeded, "planPaymentSucceeded");
// Records an automatic charge the processor says was declined. The daily
// run usually has this on record already, from the answer to the charge
// itself. It is the run that writes to the parent, not this. A card
// declined while the parent is paying in checkout changes nothing here: the
// page tells them.
async function recordPlanChargeFailed(env, pi, metadata) {
  const number = planInstallmentNumber(metadata);
  const attempt = parseInt(metadata.plan_attempt, 10);
  if (!number || !(attempt >= 1)) return;
  const loaded = await loadPlan(env, metadata.plan_id);
  const inst = loaded && loaded.installments.find((i) => i.number === number);
  if (!inst || inst.status === "paid" || inst.status === "missed") return;
  // The card is not tried again when the processor says it must not be.
  const error = pi.last_payment_error;
  const card = processorId(error && error.payment_method) || loaded.plan.stripe_payment_method;
  await supabase(env, "PATCH", `/plan_installments?id=eq.${inst.id}&attempts=eq.${attempt}&status=in.(due,failed_retrying)`, {
    status: "failed_retrying",
    attempt_state: "declined",
    stripe_payment_intent: pi.id,
    last_error: neverRetryDecline(error) ? cardNotRetriedNote(card) : null,
    stuck_runs: 0
  });
}
__name(recordPlanChargeFailed, "recordPlanChargeFailed");
// A payment on a plan is under dispute at the processor, or a dispute on
// one is over (charge.dispute.created and charge.dispute.closed).
//
// The plan is found from the dispute's payment, which is on record on the
// installment it paid. That installment is given a note (see plan.js), and
// while any payment of a plan carries one the daily run sends no reminder
// and makes no charge or retry on that plan. The note stays when the
// dispute is over: only staff take it off, with
// POST /admin/plans/:id/resume-after-dispute.
//
// Staff are told each time. The parent is not written to, and nothing the
// parent or the club sees changes. No money is moved and nothing is
// refunded here.
//
// The processor sends these two events only to an endpoint that asks for
// them. A person has to add charge.dispute.created and
// charge.dispute.closed to the live webhook endpoint for platform events.
//
// Returns what was done: "held", "closed", "duplicate" when the same
// report was already recorded, or "none" when the payment is not a plan
// payment. Throws PlanWriteError when it could not be read or written, so
// the processor is asked to send it again.
async function recordPlanDispute(env, eventType, dispute) {
  const payment = processorId(dispute && dispute.payment_intent);
  const id = dispute && typeof dispute.id === "string" && /^[A-Za-z0-9_]{1,80}$/.test(dispute.id) ? dispute.id : null;
  if (!payment || !id) return "none";
  const found = planMust(await supabase(env, "GET", `/plan_installments?stripe_payment_intent=eq.${encodeURIComponent(payment)}&status=eq.paid&select=id,plan_id,number,amount_cents,last_error`), "disputed payment");
  const inst = Array.isArray(found.data) ? found.data[0] : null;
  if (!inst) return "none";
  // A dispute can be reported as new when it is already over.
  const over = eventType === "charge.dispute.closed" || PLAN_DISPUTE_CLOSED_STATUSES.includes(dispute.status);
  const note = over ? disputeClosedNote(id, dispute.status) : disputeOpenNote(id);
  const before = disputeNote(inst);
  if (inst.last_error === note) return "duplicate";
  // The report that it is over can arrive before the report that it began.
  if (!over && before && before.id === id && !before.open) return "duplicate";
  const asRead = inst.last_error == null ? "last_error=is.null" : `last_error=eq.${encodeURIComponent(inst.last_error)}`;
  const kept = await supabaseReturning(env, "PATCH", `/plan_installments?id=eq.${inst.id}&status=eq.paid&${asRead}`, { last_error: note });
  if (!kept || !kept.length) throw new PlanWriteError(`plan ${inst.plan_id} payment ${inst.number}: the dispute could not be noted`);
  const lines = [
    `Plan: ${inst.plan_id}, payment ${inst.number} of ${PLAN_PAYMENTS}`,
    `Amount disputed: ${planMoney(Number.isInteger(dispute.amount) ? dispute.amount : inst.amount_cents)}`,
    `Dispute at the processor: ${id}`
  ];
  if (over) {
    await alertPlanStaff(env, "a dispute on a plan payment is over, and the plan's automatic charges are still on hold", [
      ...lines,
      `How it ended, in the processor's words: ${disputeNote({ last_error: note }).status}`,
      "No reminder, charge or retry is made on this plan until staff resume it.",
      `To resume: POST /admin/plans/${inst.plan_id}/resume-after-dispute`
    ]);
    return "closed";
  }
  await alertPlanStaff(env, "a payment on a plan is under dispute, and the plan's automatic charges are on hold", [
    ...lines,
    "No reminder, charge or retry is made on this plan while the dispute is open, or afterwards until staff resume it.",
    "The parent has not been written to and can still pay through the links already sent.",
    "The dispute itself is answered by a person at the processor."
  ]);
  return "held";
}
__name(recordPlanDispute, "recordPlanDispute");
// A payments row for a plan payment the daily run found at the processor,
// in case the processor's own message about it never arrived.
async function ensurePlanPaymentRow(env, plan, inst, paymentIntent) {
  if (!paymentIntent) return;
  const seen = await supabase(env, "GET", `/payments?stripe_payment_intent=eq.${encodeURIComponent(paymentIntent)}&status=eq.succeeded&select=id`);
  if (!seen.ok || !Array.isArray(seen.data) || seen.data.length) return;
  const added = await supabase(env, "POST", "/payments", {
    athlete_id: plan.athlete_id,
    stripe_payment_intent: paymentIntent,
    amount_cents: inst.amount_cents,
    status: "succeeded",
    payment_method: "card",
    installment_number: inst.number,
    notes: "Found at the processor by the plan's daily run"
  });
  // Refused as a second row: the processor's report put it on record first.
  if (uniqueRefusal(added)) return;
  if (!added.ok) console.error(`Plan ${plan.id} payment ${inst.number} (${paymentIntent}) is paid but has no payments row: http=${added.status}`);
}
__name(ensurePlanPaymentRow, "ensurePlanPaymentRow");

// --- The daily run -------------------------------------------------------------

// How far back to look for a charge, before the time it was first made.
const PLAN_LOOKUP_MARGIN_SECONDS = 24 * 60 * 60;
const PLAN_LOOKUP_PAGES = 10;
// Looks at the processor for a payment made for one installment when the
// reference of its last automatic charge never came back. Two lookups,
// because neither is enough alone: the processor's search, which finds a
// payment by the plan and the payment number written on it but can lag
// behind, and its list of the parent's payments since the charge was first
// made, which is up to date. Returns { state }:
//   "none"     neither shows a payment
//   "paid"     one of them shows a payment that went through
//   "unknown"  either could not be read, or shows a payment still under way
async function findPlanPayment(env, plan, inst) {
  const mine = (pi) => pi && pi.metadata && String(pi.metadata.plan_id) === String(plan.id) && String(pi.metadata.installment) === String(inst.number);
  const query = `metadata['plan_id']:'${plan.id}' AND metadata['installment']:'${inst.number}' AND status:'succeeded'`;
  const searched = await stripe(env, "GET", `/payment_intents/search?limit=1&query=${encodeURIComponent(query)}`);
  if (!searched.ok || !Array.isArray(searched.data?.data)) return { state: "unknown" };
  if (searched.data.data[0]) return { state: "paid", payment_intent: processorId(searched.data.data[0]) };
  // The parent the charge was made against. With none on record no charge
  // was ever sent.
  const customer = inst.attempt_customer || plan.stripe_customer;
  if (!customer) return { state: "none" };
  const first = Date.parse(inst.first_attempt_at || inst.last_attempt_at || `${inst.due_date}T00:00:00Z`);
  const since = Math.floor((Number.isFinite(first) ? first : Date.now()) / 1000) - PLAN_LOOKUP_MARGIN_SECONDS;
  let after = "";
  for (let page = 0; page < PLAN_LOOKUP_PAGES; page++) {
    const listed = await stripe(env, "GET", `/payment_intents?customer=${encodeURIComponent(customer)}&created%5Bgte%5D=${since}&limit=100${after}`);
    if (!listed.ok || !Array.isArray(listed.data?.data)) return { state: "unknown" };
    for (const pi of listed.data.data) {
      if (!mine(pi)) continue;
      if (pi.status === "succeeded") return { state: "paid", payment_intent: processorId(pi) };
      if (pi.status === "processing") return { state: "unknown" };
    }
    if (!listed.data.has_more || !listed.data.data.length) return { state: "none" };
    after = `&starting_after=${encodeURIComponent(processorId(listed.data.data[listed.data.data.length - 1]))}`;
  }
  return { state: "unknown" };
}
__name(findPlanPayment, "findPlanPayment");
// Makes sure a payment has not already been taken before it is charged or
// marked missed. Closes any checkout page open for it, and looks up the
// last automatic charge if there was one. Returns:
//   "clear"    nothing shows it paid, and no page is open for it
//   "paid"     it was paid, and that is now on record
//   "unknown"  the processor could not say. Nothing may be done to the
//              payment until it can.
async function reconcilePlanInstallment(env, ctx, inst) {
  const { plan } = ctx;
  let paidBy = null;
  let pagePaid = false;
  try {
    const page = await closeOpenSession(env, inst);
    if (page.state === "unknown") return "unknown";
    let paid = page.state === "paid";
    if (paid) {
      paidBy = page.payment_intent;
      pagePaid = true;
    }
    if (!paid && inst.attempts > 0) {
      if (inst.stripe_payment_intent) {
        const found = await stripe(env, "GET", `/payment_intents/${encodeURIComponent(inst.stripe_payment_intent)}`);
        if (!found.ok) return "unknown";
        if (found.data.status === "processing") return "unknown";
        if (found.data.status === "succeeded") {
          paid = true;
          paidBy = inst.stripe_payment_intent;
        }
      } else {
        const found = await findPlanPayment(env, plan, inst);
        if (found.state === "unknown") return "unknown";
        if (found.state === "paid") {
          paid = true;
          paidBy = found.payment_intent;
        }
      }
    }
    if (!paid) return "clear";
  } catch (e) {
    return "unknown";
  }
  await settlePlanPayment(env, ctx, inst, paidBy, null, { pagePaid });
  await ensurePlanPaymentRow(env, plan, inst, paidBy);
  return "paid";
}
__name(reconcilePlanInstallment, "reconcilePlanInstallment");
// Charges one payment to the card on the plan. The caller has already
// counted the attempt on the installment and looked for an earlier payment
// (reconcilePlanInstallment). The attempt's number is the idempotency key.
// The processor keeps a key for a day or so, so the key protects against
// the same attempt being sent twice close together, and the lookup before
// each charge is what protects against one made on an earlier day.
// Returns { result }:
//   "paid"      it went through, and is on record
//   "pending"   the processor has it and has not finished
//   "declined"  the card was declined, or there is no card to charge. This
//               is the only outcome the family is written to about.
//   "error"     it could not be made for a reason that is not the family's.
//               The same attempt is made again another day.
//
// A decline the processor says must not be tried again on the same card
// (PLAN_NEVER_RETRY_ADVICE_CODES and PLAN_NEVER_RETRY_DECLINE_CODES, read
// from advice_code and decline_code on its error) is recorded with a note
// naming that card. The retry days then pass without a charge while the
// plan holds that card. The family is written to in the same words either
// way, and the reason for a decline is never put in an email.
async function chargePlanInstallment(env, ctx, inst, attempt) {
  const { plan, athlete, club } = ctx;
  const save = async (fields) => {
    const res = await supabase(env, "PATCH", `/plan_installments?id=eq.${inst.id}&attempts=eq.${attempt}&status=in.(due,failed_retrying)`, fields);
    if (!res.ok) console.error(`Plan ${plan.id} payment ${inst.number}: the outcome of attempt ${attempt} could not be stored: http=${res.status}`);
    Object.assign(inst, fields);
  };
  const charged = plan.stripe_payment_method;
  const declined = async (paymentIntent, why, error) => {
    const never = neverRetryDecline(error);
    console.error(`Plan charge declined: plan=${plan.id} installment=${inst.number} attempt=${attempt} ${why}${never ? " not to be tried again on this card" : ""}`);
    await save({ status: "failed_retrying", attempt_state: "declined", stripe_payment_intent: paymentIntent || null, last_error: never ? cardNotRetriedNote(charged) : null, stuck_runs: 0 });
    return { result: "declined" };
  };
  const failed = async (why, code) => {
    console.error(`Plan charge could not be made: plan=${plan.id} installment=${inst.number} attempt=${attempt} ${why}`);
    await save({ attempt_state: "error", last_error: String(why).slice(0, 200) });
    return { result: "error", code };
  };
  if (!plan.stripe_customer || !plan.stripe_payment_method) return declined(null, "no card on the plan");
  if (!club || !club.stripe_account_id) return failed("the club has no account at the processor");
  let res;
  try {
    const destination = planDestination(plan, club, inst);
    res = await stripe(env, "POST", "/payment_intents", {
      amount: inst.amount_cents,
      currency: "usd",
      customer: plan.stripe_customer,
      payment_method: plan.stripe_payment_method,
      off_session: true,
      confirm: true,
      automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      ...destination,
      metadata: {
        ...planPaymentMetadata(plan, athlete.id, inst.number, { plan_attempt: attempt }),
        ...(destination.application_fee_amount != null ? { application_fee_cents: destination.application_fee_amount } : {}),
        cashback_offer: CASHBACK_OFFER_VERSION
      }
    }, { idempotencyKey: `plan-${plan.id}-${inst.number}-${attempt}` });
  } catch (e) {
    return failed(`the processor could not be reached: ${e && e.message}`);
  }
  if (res.ok && res.data?.status === "succeeded") {
    // On record at once, so the plan does not depend on the webhook to
    // know this payment was made. The webhook still records the payment
    // itself and sends the receipt.
    await settlePlanPayment(env, ctx, inst, processorId(res.data), null);
    return { result: "paid" };
  }
  if (res.ok && res.data?.status === "processing") {
    await save({ stripe_payment_intent: processorId(res.data) });
    return { result: "pending" };
  }
  const se = res.data && res.data.error || {};
  if (res.ok) return declined(processorId(res.data), `status ${res.data?.status}`, res.data?.last_payment_error);
  if (se.type === "card_error") {
    return declined(processorId(se.payment_intent), `http=${res.status} stripe_code=${se.code} decline_code=${se.decline_code} advice_code=${se.advice_code}`, se);
  }
  return failed(`http=${res.status} stripe_type=${se.type} stripe_code=${se.code}`, se.type);
}
__name(chargePlanInstallment, "chargePlanInstallment");
const PLAN_ALERT_LINES = 40;
// After the scheduled run: one email to staff when anything needs a person.
// It goes when the run could not read the plans, when it had errors, when
// a payment has been stuck for several runs in a row (listed until it
// clears), and, after the last run of the day (options.lastRun), when
// plans with something to do were not reached. Plan ids, payment numbers
// and counts only. Nobody is named.
//
// A run that cannot read the plan tables says nothing while the plan is
// switched on for no club, which is how things stand before the plan's
// migration is applied.
async function sendPlanRunAlert(env, result, options = {}) {
  const errors = result.errors || [];
  const stuck = result.stuck || [];
  // Plans the run did not reach matter only once the day has no run left.
  const left = options.lastRun && result.left_over ? result.left_over.plan_ids || [] : [];
  if (result.ok === false) {
    try {
      const on = await supabase(env, "GET", "/clubs?playfund_plan_enabled=eq.true&select=id&limit=1");
      if (!on.ok || !Array.isArray(on.data) || !on.data.length) return false;
    } catch (e) {
      return false;
    }
  } else if (!errors.length && !stuck.length && !left.length) {
    return false;
  }
  const lines = [];
  if (result.ok === false) lines.push(result.skipped || "The run did not finish. Nothing was charged.");
  if (errors.length) {
    lines.push(`${errors.length} ${errors.length === 1 ? "problem" : "problems"} on ${new Set(errors.map((e) => e.plan_id)).size} of ${result.plans} plans:`);
    for (const e of errors.slice(0, PLAN_ALERT_LINES)) {
      lines.push(`Plan ${e.plan_id}${e.installment ? `, payment ${e.installment}` : ""}: ${e.error}`);
    }
    if (errors.length > PLAN_ALERT_LINES) lines.push(`And ${errors.length - PLAN_ALERT_LINES} more.`);
  }
  if (stuck.length) {
    lines.push(`${stuck.length} ${stuck.length === 1 ? "payment has" : "payments have"} not been charged or checked for ${PLAN_STUCK_RUNS} runs or more in a row. None is marked missed. Each needs looking at:`);
    for (const s of stuck.slice(0, PLAN_ALERT_LINES)) lines.push(`Plan ${s.plan_id}, payment ${s.installment}: ${s.runs} runs`);
  }
  if (left.length) {
    lines.push(`${left.length} ${left.length === 1 ? "plan" : "plans"} with something to do today ${left.length === 1 ? "was" : "were"} not reached by the last run of the day. The next run starts with ${left.length === 1 ? "it" : "them"}. If this keeps happening the run's request budget is too low for the number of plans.`);
    lines.push(`Not reached: ${left.slice(0, PLAN_ALERT_LINES).join(", ")}${left.length > PLAN_ALERT_LINES ? `, and ${left.length - PLAN_ALERT_LINES} more` : ""}`);
  }
  await alertPlanStaff(env, "the payment plan run needs a look", lines);
  return true;
}
__name(sendPlanRunAlert, "sendPlanRunAlert");
// The run over every plan that is active or paused. It is started several
// times a day and each run takes up what the one before left. For each
// plan, in order: stop if the registration has been paid another way, mark
// declined payments past the grace period as missed and pause the plan, say
// so to the parent, send reminders, charge what is due, try declined
// charges again, repeat any attempt whose outcome is not known, and write
// to the parent about a charge that was declined.
//
// Nothing is charged without a reminder two days ahead, and nothing is
// charged, reminded or marked missed while an earlier payment of the same
// plan is in trouble (see plan.js).
//
// Safe to run again. Each step first stamps the row it is about to act on,
// with an update that matches only if nobody has acted yet, so a second
// run finds nothing to do for a plan the first one handled.
//
// The platform limits the requests one run may make, so the run counts its
// own against a budget (PLAN_RUN_REQUEST_BUDGET). Plans are taken in order
// of what cannot wait: charges first, then missed payments and pauses,
// then emails. A plan with something to do is started only while enough of
// the budget is left for the most a plan needs, and the rest are left for
// the next run. A plan with nothing to do costs no requests.
//
// The result lists what was done (actions), what could not be done
// (errors), the payments that have been stuck for several runs in a row
// (stuck), the plans not reached (left_over) and the requests made
// (requests). The scheduled run sends what needs a person to staff
// (sendPlanRunAlert).
//
// A plan on hold for a dispute (see recordPlanDispute) is not reminded,
// charged, retried or repeated. Every such plan is listed in the result
// (held_for_dispute), on a dry run too, with the payments the dispute is
// about.
//
// options.dry: work out what would be done and do none of it. A dry run
// asks the processor nothing, is not held to the budget, and says roughly
// how many requests a real run would need (requests.would_need).
const PLAN_ACTION_REQUESTS = {
  cancel_plan: 2, mark_missed: 3, pause_plan: 2, email_paused: 3, email_reminder: 5,
  charge: 6, retry: 7, repeat: 8, email_failed: 3, email_failed_again: 3
};
function planRunBudget(env) {
  const set = parseInt(env.PLAN_RUN_REQUEST_BUDGET, 10);
  return set >= 1 ? set : PLAN_RUN_REQUEST_BUDGET_DEFAULT;
}
__name(planRunBudget, "planRunBudget");
async function runPlanSweep(outerEnv, options = {}) {
  const dry = options.dry === true;
  const budget = planRunBudget(outerEnv);
  // Every request below goes through this copy of env and is counted. The
  // count stops short of the budget by what the email to staff needs.
  const meter = { used: 0, limit: dry ? Infinity : Math.max(0, budget - PLAN_RUN_ALERT_RESERVE) };
  const env = Object.create(outerEnv);
  env.planRequests = meter;
  const now = new Date();
  const today = todayInUS(now);
  const result = { ok: true, dry, today, plans: 0, actions: [], errors: [], stuck: [], held_for_dispute: [], left_over: { count: 0, plan_ids: [] }, requests: { budget, used: 0 } };
  const unread = (skipped) => ({ ...result, ok: false, skipped, requests: { budget, used: meter.used } });
  let plans = [];
  let installments = [];
  const athletes = {};
  const clubs = {};
  try {
    plans = await selectAll(env, "/payment_plans?status=in.(active,paused)&select=*");
    if (!plans) return unread("The plan tables could not be read. Nothing was done.");
    result.plans = plans.length;
    if (!plans.length) {
      result.requests.used = meter.used;
      return result;
    }
    installments = await selectIn(env, "plan_installments", "plan_id", plans.map((p) => p.id), "*");
    if (!installments) return unread("The plan payments could not be read. Nothing was done.");
    installments.sort(byNumber);
    const athleteRows = await selectIn(env, "athletes", "id", plans.map((p) => p.athlete_id), "id,name,team_id,club_id,parent_email,payment_status");
    const clubRows = await selectIn(env, "clubs", "id", plans.map((p) => p.club_id), "id,name,code,stripe_account_id,fee_bps");
    for (const a of athleteRows || []) athletes[a.id] = a;
    for (const c of clubRows || []) clubs[c.id] = c;
  } catch (e) {
    console.error(`Plan run: could not read the plans: ${e && e.message}`);
    return unread(e instanceof PlanBudgetError
      ? "The plans could not be read within this run's request budget. Nothing was done."
      : "The plans could not be read. Nothing was done.");
  }
  for (const plan of plans) {
    const disputed = disputedInstallments(plan, installments);
    if (disputed.length) result.held_for_dispute.push({ plan_id: plan.id, status: plan.status, installments: disputed.map((i) => i.number) });
  }
  const PAID_ANOTHER_WAY = ["paid_full", "bnpl_active", "bnpl_complete"];
  const paidAnotherWay = (plan) => !!athletes[plan.athlete_id] && PAID_ANOTHER_WAY.includes(athletes[plan.athlete_id].payment_status);

  // The limit on emails is per family, across every plan it has or had,
  // and counts what this run has already sent: each check reads the clock
  // again. The emails of the last few days on plans this run did not load
  // (finished or cancelled ones) are read once, the first time an email is
  // about to go. If they cannot be read, no email goes on this run.
  let history = null;
  const readHistory = async () => {
    const since = new Date(now.getTime() - (PLAN_CONTACT_PERIOD_DAYS + 1) * 864e5).toISOString().slice(0, 10);
    const loaded = new Set(plans.map((p) => p.id));
    const stamps = await supabase(env, "GET", `/plan_installments?or=(reminder_sent_at.gte.${since},failed_email_sent_at.gte.${since},retry_email_sent_at.gte.${since})&select=id,plan_id,reminder_sent_at,failed_email_sent_at,retry_email_sent_at`);
    if (!stamps.ok || !Array.isArray(stamps.data)) return false;
    const otherInstallments = stamps.data.filter((i) => !loaded.has(i.plan_id));
    const paused = await supabase(env, "GET", `/payment_plans?status=in.(pending,complete,cancelled)&paused_email_sent_at=gte.${since}&select=id,parent_email,paused_email_sent_at`);
    if (!paused.ok || !Array.isArray(paused.data)) return false;
    const otherPlans = paused.data.slice();
    const missing = [...new Set(otherInstallments.map((i) => i.plan_id))].filter((id) => !otherPlans.some((p) => p.id === id));
    if (missing.length) {
      const rows = await selectIn(env, "payment_plans", "id", missing, "id,parent_email,paused_email_sent_at");
      if (!rows) return false;
      otherPlans.push(...rows);
    }
    return { plans: otherPlans, installments: otherInstallments };
  };
  let historyReported = false;
  const mayWrite = async (plan, problem) => {
    if (history === null) {
      history = false;
      history = await readHistory();
    }
    if (!history) {
      if (!historyReported) problem(null, "Earlier emails to families could not be read, so no email was sent on this run.");
      historyReported = true;
      return false;
    }
    return contactAllowed(familyContactTimes(plan, [...plans, ...history.plans], [...installments, ...history.installments]), new Date());
  };

  // Charges first, then missed payments and pauses, then emails, then the
  // plans with nothing to do.
  const order = plans
    .map((plan) => ({ plan, priority: planRunPriority(plan, installments, today, paidAnotherWay(plan)) }))
    .sort((a, b) => (a.priority || 9) - (b.priority || 9));
  let out = false;
  const leave = (plan) => {
    out = true;
    result.left_over.plan_ids.push(plan.id);
    result.left_over.count = result.left_over.plan_ids.length;
  };

  for (const { plan, priority } of order) {
    if (priority && !dry) {
      const needed = PLAN_RUN_PLAN_RESERVE + PLAN_RUN_ALERT_RESERVE + (history === null ? PLAN_RUN_HISTORY_RESERVE : 0);
      if (out || budget - meter.used < needed) {
        leave(plan);
        continue;
      }
    }
    const ctx = { plan, installments, athlete: athletes[plan.athlete_id], club: clubs[plan.club_id] };
    const own = () => installments.filter((i) => i.plan_id === plan.id);
    const act = (type, inst, extra) => result.actions.push({
      type, plan_id: plan.id, installment: inst ? inst.number : null, amount_cents: inst ? inst.amount_cents : null, ...extra
    });
    const problem = (inst, error) => result.errors.push({ plan_id: plan.id, installment: inst ? inst.number : null, error });
    // One more run on which this payment could not be charged or checked.
    const stuck = async (inst, error) => {
      const runs = (inst.stuck_runs || 0) + 1;
      await supabase(env, "PATCH", `/plan_installments?id=eq.${inst.id}`, { stuck_runs: runs });
      problem(inst, error);
      inst.stuck_runs = runs;
      if (runs >= PLAN_STUCK_RUNS) result.stuck.push({ plan_id: plan.id, installment: inst.number, runs });
    };
    if (!ctx.athlete || !ctx.club) {
      problem(null, "The plan's athlete or club could not be read.");
      continue;
    }
    try {
      // 0. The registration was paid some other way. Nothing more is taken.
      if (paidAnotherWay(plan)) {
        act("cancel_plan", null, { reason: "paid_another_way" });
        if (!dry) {
          const done = await cancelPlan(env, plan, installments);
          if (!done.ok) {
            problem(null, done.reason === "paid"
              ? "Could not be cancelled: a payment was just made on one of its checkout pages."
              : "Could not be cancelled. Nothing is charged on it meanwhile.");
            continue;
          }
          await alertIfPaidPlanCancelled(env, plan, installments);
        }
        plan.status = "cancelled";
        continue;
      }
      // 1. Declined and past the grace period: missed, unless it turns out
      // to have been paid.
      for (const inst of installmentsToMarkMissed(plan, installments, today)) {
        if (dry) {
          act("mark_missed", inst);
          inst.status = "missed";
          continue;
        }
        const state = await reconcilePlanInstallment(env, ctx, inst);
        if (state === "paid") {
          act("found_paid", inst);
          continue;
        }
        if (state === "unknown") {
          await stuck(inst, "Could not be checked at the processor, so it was left as it is.");
          continue;
        }
        const changed = await supabaseReturning(env, "PATCH", `/plan_installments?id=eq.${inst.id}&status=eq.failed_retrying`, { status: "missed" });
        if (!changed || !changed.length) {
          problem(inst, "Could not be marked missed.");
          continue;
        }
        act("mark_missed", inst);
        inst.status = "missed";
      }
      if (plan.status === "active" && own().some((i) => i.status === "missed")) {
        act("pause_plan", null);
        if (!dry) {
          // A plan paused once before has that pause's email on it still.
          // It is taken off here so this pause gets its own.
          const paused = await supabaseReturning(env, "PATCH", `/payment_plans?id=eq.${plan.id}&status=eq.active`, { status: "paused", paused_email_sent_at: null });
          if (!paused || !paused.length) {
            problem(null, "Could not be paused.");
            continue;
          }
          const moved = await supabase(env, "PATCH", `/athletes?id=eq.${plan.athlete_id}&payment_status=in.(plan_active,plan_paused)`, { payment_status: "plan_paused" });
          if (!moved.ok) problem(null, "The athlete's status could not be updated.");
        }
        plan.status = "paused";
        plan.paused_email_sent_at = null;
      }
      // 2. Tell the parent the plan is paused, once, when the rules allow.
      if (plan.status === "paused" && !plan.paused_email_sent_at) {
        const firstMissed = own().find((i) => i.status === "missed");
        if (firstMissed) {
          if (!(await mayWrite(plan, problem))) {
            act("email_held", firstMissed, { email: "paused" });
          } else {
            act("email_paused", firstMissed);
            if (dry) plan.paused_email_sent_at = new Date().toISOString();
            else await sendPlanNoticeOnce(env, "payment_plans", plan, "paused_email_sent_at", () => sendPlanPausedEmail(env, ctx, firstMissed));
          }
        }
      }
      // A paused plan is not reminded, charged or retried. Neither is one
      // on hold for a dispute: the lists below come back empty for it.
      if (plan.status !== "active") continue;
      // 3. Reminders, two days before a charge. One that could not go on
      // its day goes on the first day it can, and the charge waits for it.
      // With nobody to send it to, the payment is not charged at all and
      // staff are told.
      for (const inst of installmentsToRemind(plan, installments, today)) {
        if (!(await mayWrite(plan, problem))) {
          act("email_held", inst, { email: "reminder" });
          continue;
        }
        const chargeOn = chargeDay(inst, today);
        act("email_reminder", inst, { charge_on: chargeOn });
        if (dry) {
          inst.reminder_sent_at = new Date().toISOString();
          continue;
        }
        const sent = await sendPlanReminderOnce(env, ctx, inst, chargeOn);
        if (sent === "skipped") {
          problem(inst, "No reminder can be sent to the address on this plan, so this payment is not being charged.");
        } else if (sent === "unrecorded") {
          problem(inst, "The reminder was sent but that could not be recorded, so this payment is not being charged. The reminder goes again tomorrow.");
        }
      }
      // 4. Charges due today, declined charges due another try, and
      // attempts to make again because their outcome is not known. The
      // last kind keeps its attempt number, and with it its idempotency
      // key.
      const charges = [
        ...installmentsToCharge(plan, installments, today).map((inst) => ["charge", inst]),
        ...installmentsToRetry(plan, installments, today).map((inst) => ["retry", inst]),
        ...installmentsToReplay(plan, installments, today).map((inst) => ["repeat", inst])
      ];
      for (const [type, inst] of charges) {
        // The list was made before anything was charged. A payment waits
        // if an earlier one of this plan ran into trouble since, on this
        // run included.
        if (heldBack(inst, installments)) continue;
        if (dry) {
          act(type, inst, { attempt: type === "repeat" ? inst.attempts || 0 : (inst.attempts || 0) + 1 });
          continue;
        }
        // Nothing is charged until nothing shows it paid and no checkout
        // page is open for it. If the processor cannot say, it waits.
        let state = await reconcilePlanInstallment(env, ctx, inst);
        if (state === "paid") {
          act("found_paid", inst);
          continue;
        }
        if (state === "unknown") {
          await stuck(inst, "Could not be checked at the processor, so it was not charged.");
          continue;
        }
        // The plan as it is this moment, not as it was when the run began.
        const live = await supabase(env, "GET", `/payment_plans?id=eq.${plan.id}&select=status`);
        if (!live.ok || !live.data?.[0]) {
          problem(inst, "The plan could not be read again, so it was not charged.");
          continue;
        }
        if (live.data[0].status !== "active") {
          plan.status = live.data[0].status;
          break;
        }
        // Take the attempt. The update matches only while the row is as
        // this run read it and no checkout page is recorded on it, so a
        // second run finds nothing to take, and so does this one if the
        // parent opened a pay page a moment ago.
        const take = () => {
          const tried = inst.attempts || 0;
          const at = new Date().toISOString();
          const row = `/plan_installments?id=eq.${inst.id}&attempts=eq.${tried}&due_date=eq.${inst.due_date}&status=in.(due,failed_retrying)&checkout_session=is.null`;
          if (type === "repeat") {
            return supabaseReturning(env, "PATCH", `${row}&attempt_state=in.(open,error)&last_attempt_at=eq.${encodeURIComponent(inst.last_attempt_at)}`, { attempt_state: "open", last_attempt_at: at });
          }
          return supabaseReturning(env, "PATCH", row, {
            attempts: tried + 1, attempt_state: "open", last_attempt_at: at, stripe_payment_intent: null, last_error: null,
            attempt_customer: plan.stripe_customer || null,
            ...(inst.first_attempt_at ? {} : { first_attempt_at: at })
          });
        };
        let taken = await take();
        if (!taken || !taken.length) {
          // Not taken. If that is because a pay page was opened since the
          // run read the plan, deal with that page as above and try once
          // more. Anything else, leave it for another run.
          const again = await supabase(env, "GET", `/plan_installments?id=eq.${inst.id}&select=*`);
          const row = again.ok ? again.data?.[0] : null;
          if (!row || !row.checkout_session || row.status === "paid" || row.attempts !== (inst.attempts || 0) || row.due_date !== inst.due_date) continue;
          Object.assign(inst, row);
          state = await reconcilePlanInstallment(env, ctx, inst);
          if (state === "paid") {
            act("found_paid", inst);
            continue;
          }
          if (state === "unknown") {
            await stuck(inst, "Could not be checked at the processor, so it was not charged.");
            continue;
          }
          taken = await take();
          if (!taken || !taken.length) continue;
        }
        Object.assign(inst, taken[0]);
        const attempt = inst.attempts;
        act(type, inst, { attempt });
        let outcome = await chargePlanInstallment(env, ctx, inst, attempt);
        if (type === "repeat" && outcome.code === "idempotency_error") {
          // The card on the plan changed since this attempt was first made,
          // so the processor will not take the same key with a different
          // card. Both lookups above came back with no payment from the
          // first try (either failing would have stopped this before the
          // attempt was taken), so it is made as a new attempt.
          const next = await supabaseReturning(env, "PATCH", `/plan_installments?id=eq.${inst.id}&attempts=eq.${attempt}&status=in.(due,failed_retrying)&checkout_session=is.null`, {
            attempts: attempt + 1, attempt_state: "open", stripe_payment_intent: null, last_error: null, attempt_customer: plan.stripe_customer || null
          });
          if (next && next.length) {
            Object.assign(inst, next[0]);
            act("charge", inst, { attempt: attempt + 1 });
            outcome = await chargePlanInstallment(env, ctx, inst, attempt + 1);
          }
        }
        if (outcome.result === "error") await stuck(inst, "The charge could not be made. It will be made again on a later day.");
      }
      // 5. Write to the parent about a charge that was declined: once as
      // soon as the rules allow, and once more a week after the first try.
      for (const inst of own()) {
        if (inst.status !== "failed_retrying") continue;
        const again = !!inst.failed_email_sent_at;
        if (again && !secondNoticeDue(inst, today)) continue;
        if (!(await mayWrite(plan, problem))) {
          act("email_held", inst, { email: again ? "failed_again" : "failed" });
          continue;
        }
        act(again ? "email_failed_again" : "email_failed", inst);
        const field = again ? "retry_email_sent_at" : "failed_email_sent_at";
        if (dry) inst[field] = new Date().toISOString();
        else await sendPlanNoticeOnce(env, "plan_installments", inst, field, () => sendPlanFailedEmail(env, ctx, inst, again));
      }
    } catch (e) {
      if (e instanceof PlanBudgetError) {
        // Out of requests partway through this plan. Every step it did
        // take is on record, so the next run carries on from there.
        leave(plan);
        console.error(`Plan run: plan ${plan.id} stopped partway: the run had no requests left`);
        continue;
      }
      console.error(`Plan run: plan ${plan.id} stopped: ${e && e.message}`);
      problem(null, String(e && e.message || e));
    }
  }
  result.requests.used = meter.used;
  if (dry) {
    result.requests.would_need = meter.used + result.actions.reduce((sum, a) => sum + (PLAN_ACTION_REQUESTS[a.type] || 0), 0);
  }
  console.log(`Plan run${dry ? " (dry)" : ""}: ${result.plans} plans, ${result.actions.length} actions, ${result.errors.length} errors, ${result.stuck.length} stuck, ${result.held_for_dispute.length} on hold for a dispute, ${result.left_over.count} left over, ${meter.used} requests`);
  return result;
}
__name(runPlanSweep, "runPlanSweep");

// --- Staff ---------------------------------------------------------------------

// A plan as staff see it. No reference to the parent or the card at the
// processor.
function staffPlanView(plan, installments, athleteNames, clubNames) {
  return {
    id: plan.id,
    status: plan.status,
    athlete_id: plan.athlete_id,
    athlete_name: athleteNames[plan.athlete_id] || null,
    club_id: plan.club_id,
    club_name: clubNames[plan.club_id] || null,
    parent_email: plan.parent_email,
    total_cents: plan.total_cents,
    fee_bps: plan.fee_bps == null ? null : plan.fee_bps,
    outstanding_cents: planOutstandingCents(plan, installments),
    terms_version: plan.terms_version,
    consented_at: plan.consented_at,
    created_at: plan.created_at,
    date_moved_at: plan.date_moved_at || null,
    card_on_file: !!plan.stripe_payment_method,
    held_for_dispute: planHeldForDispute(plan, installments),
    installments: installments.filter((i) => i.plan_id === plan.id).sort(byNumber).map((i) => ({
      id: i.id,
      number: i.number,
      amount_cents: i.amount_cents,
      due_date: i.due_date,
      status: i.status,
      attempts: i.attempts,
      attempt_state: i.attempt_state || null,
      last_error: i.last_error || null,
      last_attempt_at: i.last_attempt_at || null,
      paid_at: i.paid_at || null,
      reminder_sent_at: i.reminder_sent_at || null,
      processor_payment: i.stripe_payment_intent || null,
      first_attempt_at: i.first_attempt_at || null,
      stuck_runs: i.stuck_runs || 0,
      shortfall_sent_cents: i.shortfall_sent_cents || 0,
      shortfall_transfer_id: i.shortfall_transfer_id || null,
      shortfall_late_cents: i.shortfall_late_cents || 0,
      shortfall_late_transfer_id: i.shortfall_late_transfer_id || null
    }))
  };
}
__name(staffPlanView, "staffPlanView");
const PLAN_LIST_DEFAULT = 50;
const PLAN_LIST_MAX = 100;
// One page of plans as staff see them, newest first, with their payments.
// Null when the plan tables cannot be read. clubId narrows it to one club.
async function staffPlanList(env, clubId, url) {
  const asNumber = (name, fallback, max) => {
    const n = parseInt(url.searchParams.get(name) || "", 10);
    return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
  };
  const limit = Math.max(1, asNumber("limit", PLAN_LIST_DEFAULT, PLAN_LIST_MAX));
  const offset = asNumber("offset", 0, Number.MAX_SAFE_INTEGER);
  try {
    // One more than the page, to know whether there is another.
    const plansRes = await supabase(env, "GET", `/payment_plans?select=*${clubId ? `&club_id=eq.${clubId}` : ""}&order=created_at.desc&limit=${limit + 1}&offset=${offset}`);
    if (!plansRes.ok || !Array.isArray(plansRes.data)) return null;
    const plans = plansRes.data.slice(0, limit);
    const installments = await selectIn(env, "plan_installments", "plan_id", plans.map((p) => p.id), "*");
    if (!installments) return null;
    const athleteNames = {};
    const clubNames = {};
    for (const a of await selectIn(env, "athletes", "id", plans.map((p) => p.athlete_id), "id,name") || []) athleteNames[a.id] = a.name;
    for (const c of await selectIn(env, "clubs", "id", plans.map((p) => p.club_id), "id,name") || []) clubNames[c.id] = c.name;
    return {
      plans: plans.map((p) => staffPlanView(p, installments, athleteNames, clubNames)),
      limit,
      offset,
      more: plansRes.data.length > limit
    };
  } catch (e) {
    console.error(`Plans could not be listed: ${e && e.message}`);
    return null;
  }
}
__name(staffPlanList, "staffPlanList");
// What is unpaid across every running plan, or across one club's. Read in
// full, not from the page being shown. Null when it cannot be read.
async function planOutstandingTotal(env, clubId) {
  try {
    const running = await selectAll(env, `/payment_plans?status=in.(active,paused)&select=id,status${clubId ? `&club_id=eq.${clubId}` : ""}`);
    if (!running) return null;
    const unpaid = await selectIn(env, "plan_installments", "plan_id", running.map((p) => p.id), "plan_id,amount_cents,status", "&status=neq.paid");
    if (!unpaid) return null;
    return totalOutstandingCents(running, unpaid);
  } catch (e) {
    return null;
  }
}
__name(planOutstandingTotal, "planOutstandingTotal");
// What a club is owed for missed payments, with the athlete each one is
// for. Null when the club or the plan tables cannot be read.
async function clubShortfallState(env, clubId) {
  try {
    const clubRes = await supabase(env, "GET", `/clubs?select=id,stripe_account_id,fee_bps&id=eq.${clubId}`);
    const club = clubRes.data?.[0];
    if (!club) return null;
    const plans = await selectAll(env, `/payment_plans?club_id=eq.${clubId}&select=id,athlete_id,fee_bps`);
    if (!plans) return null;
    // Only payments that were missed, or that money was sent for.
    const missed = await selectIn(env, "plan_installments", "plan_id", plans.map((p) => p.id), "*", "&status=eq.missed");
    const sentFor = await selectIn(env, "plan_installments", "plan_id", plans.map((p) => p.id), "*", "&shortfall_sent_cents=neq.0");
    if (!missed || !sentFor) return null;
    const installments = [...missed, ...sentFor.filter((i) => !missed.some((m) => m.id === i.id))];
    const planById = {};
    for (const p of plans) planById[p.id] = p;
    const names = {};
    for (const a of await selectIn(env, "athletes", "id", installments.map((i) => planById[i.plan_id].athlete_id), "id,name") || []) names[a.id] = a.name;
    const shortfall = clubShortfall(installments, (planId) => planRate(planById[planId], club));
    const named = (row) => ({ ...row, athlete_name: names[planById[row.plan_id].athlete_id] || null });
    shortfall.installments = shortfall.installments.map(named);
    shortfall.late = shortfall.late.map(named);
    return { club, shortfall, installments };
  } catch (e) {
    console.error(`Shortfall could not be worked out for club ${clubId}: ${e && e.message}`);
    return null;
  }
}
__name(clubShortfallState, "clubShortfallState");
const PLAN_TABLES_UNREADABLE = "The plans could not be read. The plan's migration may not have been applied yet.";
// The staff routes for the plan. Returns a reply, or null when the request
// is not one of them. PlayFund staff only.
async function handlePlanStaffRoute(request, env, url, method, path) {
  const parts = path.split("/");
  const isAll = method === "GET" && path === "/admin/plans";
  const isSweep = method === "POST" && path === "/admin/run-plan-sweep";
  const onPlan = parts.length === 5 && parts[1] === "admin" && parts[2] === "plans";
  const isMove = method === "POST" && onPlan && parts[4] === "move-date";
  const isCancel = method === "POST" && onPlan && parts[4] === "cancel";
  const isResume = method === "POST" && onPlan && parts[4] === "resume-after-dispute";
  const isClub = parts.length >= 5 && parts[1] === "admin" && parts[2] === "clubs";
  const isClubPlans = method === "GET" && isClub && parts.length === 5 && parts[4] === "plans";
  const isShortfall = method === "GET" && isClub && parts.length === 5 && parts[4] === "shortfall";
  const isShortfallSent = method === "POST" && isClub && parts.length === 6 && parts[4] === "shortfall" && parts[5] === "sent";
  if (!isAll && !isSweep && !isMove && !isCancel && !isResume && !isClubPlans && !isShortfall && !isShortfallSent) return null;
  const refused = await requirePlayfundAdmin(request, env);
  if (refused) return refused;

  // Run the daily run now. ?dry=1 reports what it would do and does none
  // of it.
  if (isSweep) {
    return json(await runPlanSweep(env, { dry: url.searchParams.get("dry") === "1" }));
  }
  // A page of every plan, with what is unpaid across all of them and the
  // ceiling. ?limit= and ?offset= page through it.
  if (isAll) {
    const list = await staffPlanList(env, null, url);
    const outstanding = list ? await planOutstandingTotal(env, null) : null;
    if (!list || outstanding === null) return err(PLAN_TABLES_UNREADABLE, 503);
    return json({ ...list, total_outstanding_cents: outstanding, ceiling_cents: PLAN_TOTAL_OUTSTANDING_CEILING_CENTS });
  }
  const id = parts[3];
  if (!PLAN_ID_RE.test(id || "")) return err(onPlan ? "Plan ID required" : "Club ID required");
  // One club's plans.
  if (isClubPlans) {
    const list = await staffPlanList(env, id, url);
    const outstanding = list ? await planOutstandingTotal(env, id) : null;
    if (!list || outstanding === null) return err(PLAN_TABLES_UNREADABLE, 503);
    return json({ ...list, outstanding_cents: outstanding });
  }
  // What the club is owed for missed payments, what has been sent, and the
  // cap. Nothing here moves money.
  if (isShortfall) {
    const state = await clubShortfallState(env, id);
    if (!state) return err(PLAN_TABLES_UNREADABLE, 503);
    return json(state.shortfall);
  }
  // Cancel a plan. Nothing more is charged and any checkout page open for
  // it is closed. Money already paid is left alone: a refund is made by a
  // person at the processor.
  if (isCancel) {
    const ctx = await loadPlanContext(env, id);
    if (!ctx) return err("Plan not found", 404);
    if (!["pending", "active", "paused"].includes(ctx.plan.status)) return err("This plan is already finished or cancelled.", 409);
    // An automatic charge whose outcome is not on record is looked up
    // first, so one that went through is recorded before anything else.
    for (const inst of ctx.installments.filter((i) => i.status !== "paid" && (i.attempt_state === "open" || i.attempt_state === "error"))) {
      let state = "unknown";
      try {
        state = await reconcilePlanInstallment(env, ctx, inst);
      } catch (e) {
        console.error(`Plan ${ctx.plan.id} payment ${inst.number} could not be checked before cancelling: ${e && e.message}`);
      }
      if (state === "paid") return err("An automatic charge on this plan turned out to have gone through, and is now recorded. Look at the plan again before cancelling it.", 409);
      if (state === "unknown") return err("An automatic charge on this plan may be under way, and the processor could not say how it ended, so the plan was not cancelled. Try again in a moment.", 502);
    }
    const done = await cancelPlan(env, ctx.plan, ctx.installments);
    if (!done.ok) {
      if (done.reason === "paid") return err("A payment was just made on one of this plan's checkout pages, so it was not cancelled. Wait for the payment to show, then try again.", 409);
      if (done.reason === "unknown") return err("The processor could not say whether a checkout page for this plan is being paid right now, so it was not cancelled. Try again in a moment.", 502);
      return err("The plan could not be cancelled. Nothing was changed.", 502);
    }
    // An athlete whose plan had nothing paid on it goes back to unpaid. One
    // with payments on it becomes 'plan_cancelled': not paid, and not
    // unpaid either, since money was taken. The ordinary checkout treats
    // that like unpaid. What happens to the money already paid is not
    // decided here: a refund is made by a person.
    const paidCents = ctx.installments.filter((i) => i.status === "paid").reduce((sum, i) => sum + i.amount_cents, 0);
    let athleteStatus = ctx.athlete.payment_status || null;
    if (athleteStatus === "plan_active" || athleteStatus === "plan_paused") {
      const next = paidCents > 0 ? "plan_cancelled" : "unpaid";
      const back = await supabase(env, "PATCH", `/athletes?id=eq.${ctx.athlete.id}&payment_status=in.(plan_active,plan_paused)`, { payment_status: next });
      if (!back.ok) return err("The plan was cancelled, but the athlete's status could not be updated.", 502);
      athleteStatus = next;
    }
    return json({
      cancelled: true,
      athlete_payment_status: athleteStatus,
      paid_cents: paidCents
    });
  }
  // Resume a plan that is on hold for a dispute. Only once every dispute
  // on it is over: one still noted as open is looked up at the processor,
  // in case the report that it closed never arrived. Nothing is charged
  // here. The daily run picks the plan up again, and a payment whose
  // charge day passed during the hold is reminded afresh first, so it is
  // charged two days after that reminder and not at once.
  if (isResume) {
    let loaded;
    try {
      loaded = await readPlan(env, id);
    } catch (e) {
      return err(PLAN_TABLES_UNREADABLE, 503);
    }
    if (!loaded) return err("Plan not found", 404);
    const disputed = disputedInstallments(loaded.plan, loaded.installments);
    if (!disputed.length) return err("This plan is not on hold for a dispute.", 409);
    for (const inst of disputed) {
      const note = disputeNote(inst);
      if (!note.open) continue;
      let found;
      try {
        found = await stripe(env, "GET", `/disputes/${encodeURIComponent(note.id)}`);
      } catch (e) {
        found = null;
      }
      if (!found || !found.ok) return err("The processor could not say whether the dispute on this plan is over, so nothing was changed. Try again in a moment.", 502);
      if (!PLAN_DISPUTE_CLOSED_STATUSES.includes(found.data?.status)) {
        return err("A dispute on this plan is still open at the processor. Its automatic charges stay on hold until the dispute is over.", 409);
      }
    }
    const today = todayInUS();
    const stale = loaded.installments.filter((i) => i.number > 1 && i.status === "due" && !i.attempt_state && !!i.reminder_sent_at && chargeDay(i, today) < today);
    for (const inst of stale) {
      const again = await supabase(env, "PATCH", `/plan_installments?id=eq.${inst.id}&status=eq.due&attempt_state=is.null`, { reminder_sent_at: null, reminder_claimed_at: null });
      if (!again.ok) return err("The plan could not be resumed. Nothing is charged on it meanwhile. Try again.", 502);
    }
    for (const inst of disputed) {
      const cleared = await supabaseReturning(env, "PATCH", `/plan_installments?id=eq.${inst.id}&last_error=eq.${encodeURIComponent(inst.last_error)}`, { last_error: null });
      if (!cleared) return err("The plan could not be resumed in full. Nothing is charged on it meanwhile. Try again.", 502);
      // The note changed since it was read: another report about a dispute
      // has arrived.
      if (!cleared.length) return err("A dispute on this plan changed while it was being resumed, so it is still on hold. Look at the plan again.", 409);
    }
    return json({ resumed: true, plan_id: loaded.plan.id, status: loaded.plan.status, reminded_again: stale.map((i) => i.number) });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return err("Invalid JSON");
  }
  // Move one payment's date later. One move per plan. The amounts stay as
  // they are.
  if (isMove) {
    const loaded = await loadPlan(env, id);
    if (!loaded) return err("Plan not found", 404);
    const inst = loaded.installments.find((i) => i.id === body.installment_id);
    const check = dateMoveCheck(loaded.plan, inst, body.due_date, loaded.installments);
    if (check.error) return err(check.error, 409);
    // Take the plan's one move first, so two requests cannot both use it.
    const at = new Date().toISOString();
    const taken = await supabaseReturning(env, "PATCH", `/payment_plans?id=eq.${id}&date_moved_at=is.null&status=eq.active`, { date_moved_at: at });
    if (!taken || !taken.length) return err("This plan has already had its one date move.", 409);
    // A reminder already sent was for the old date, so it goes out again.
    const moved = await supabaseReturning(env, "PATCH", `/plan_installments?id=eq.${inst.id}&status=eq.due&attempt_state=is.null&due_date=eq.${inst.due_date}`, { due_date: body.due_date, reminder_sent_at: null, reminder_claimed_at: null });
    if (!moved || !moved.length) {
      await supabase(env, "PATCH", `/payment_plans?id=eq.${id}`, { date_moved_at: null });
      return err("That payment could not be moved. Nothing was changed.", 409);
    }
    return json({ moved: true, installment_id: inst.id, number: inst.number, due_date: body.due_date, amount_cents: inst.amount_cents });
  }
  // Record that a club was sent its share of a missed payment. A person
  // sends the money at the processor, then gives its reference here. This
  // checks the reference is what it claims to be, records it against the
  // payment and labels it at the processor. It moves no money.
  const reference = typeof body.reference === "string" ? body.reference.trim() : "";
  if (!/^[A-Za-z0-9_]{6,80}$/.test(reference)) return err("Paste the reference the processor gave for what you sent.");
  if (!reference.startsWith("tr_")) return err("A club's shortfall is a transfer. Its reference starts with tr_.");
  if (!Number.isInteger(body.amount_cents) || body.amount_cents <= 0) return err("amount_cents must be a positive whole number of cents.");
  const state = await clubShortfallState(env, id);
  if (!state) return err(PLAN_TABLES_UNREADABLE, 503);
  const account = state.club.stripe_account_id;
  if (!account) return err("This club has no account at the processor.", 404);
  // A payment the parent made after a shortfall that the cap had cut short:
  // the rest of the club's share is recorded as a second transfer.
  const late = state.shortfall.late.find((i) => i.installment_id === body.installment_id);
  const row = late || state.shortfall.installments.find((i) => i.installment_id === body.installment_id);
  if (!row) return err("That is not a missed payment of this club's, and nothing more is owed to the club for it. If the parent has paid it since, the transfer needs reversing at the processor.", 404);
  if (!late && row.sent_cents > 0) return err("That payment's shortfall is already marked as sent.", 409);
  // Exactly what is owed for this payment: its share, or what is left
  // under the club's cap if that is less.
  if (body.amount_cents !== row.owed_cents) {
    return err(`The amount owed to the club for this payment is ${planMoney(row.owed_cents)}. The amount given is different, so nothing was marked.`);
  }
  // A checkout page the parent has open for this payment is closed before
  // the club is recorded as paid for it. If the parent has just paid there,
  // the club is being paid that way.
  const inst = state.installments.find((i) => i.id === row.installment_id);
  const page = late ? { state: "none" } : await closeOpenSession(env, inst);
  if (page.state === "paid") return err("The parent has just paid this payment, so the club is being paid in the ordinary way. The transfer needs reversing at the processor. Nothing was marked.", 409);
  if (page.state === "unknown") return err("The processor could not say whether the parent is paying this right now. Nothing was marked. Try again in a moment.", 502);
  const found = await stripe(env, "GET", `/transfers/${encodeURIComponent(reference)}`);
  if (!found.ok) return err("The processor has no transfer with that reference.", 404);
  const transfer = found.data;
  const destination = typeof transfer.destination === "string" ? transfer.destination : transfer.destination?.id;
  if (destination !== account) return err("That transfer went to a different club.");
  if (transfer.source_transaction) return err("That transfer is a family's payment reaching the club, not a shortfall.");
  if (transfer.reversed || (transfer.amount_reversed || 0) !== 0) return err("That transfer was reversed, in full or in part.");
  if (transfer.metadata && (transfer.metadata[PLAN_SHORTFALL_LABEL] || transfer.metadata[CASHBACK_LABEL])) {
    return err("That transfer is already marked as sent.", 409);
  }
  if (transfer.amount !== body.amount_cents) return err("That transfer is for a different amount from the one given. Nothing was marked.");
  const marked = late
    ? await supabaseReturning(
      env,
      "PATCH",
      `/plan_installments?id=eq.${row.installment_id}&status=eq.paid&shortfall_late_cents=eq.0&shortfall_sent_cents=eq.${row.sent_cents}`,
      { shortfall_late_cents: body.amount_cents, shortfall_late_transfer_id: reference }
    )
    : await supabaseReturning(
      env,
      "PATCH",
      `/plan_installments?id=eq.${row.installment_id}&status=eq.missed&shortfall_sent_cents=eq.0&checkout_session=is.null`,
      { shortfall_sent_cents: body.amount_cents, shortfall_transfer_id: reference }
    );
  if (!marked || !marked.length) return err("That payment could not be marked. Nothing was changed.", 409);
  // The cap again, now that this one is on record. Two payments of one
  // club marked at the same moment can each fit under the cap without
  // seeing the other. Each sees the other here, and a mark that takes the
  // club over the cap is taken off again before anything is labelled. What
  // is sent after a late payment is not held to the cap.
  if (!late) {
    const after = await clubShortfallState(env, id);
    if (!after || after.shortfall.sent_cents > after.shortfall.cap_cents) {
      await supabase(env, "PATCH", `/plan_installments?id=eq.${row.installment_id}`, { shortfall_sent_cents: 0, shortfall_transfer_id: null });
      return err(after
        ? "Another payment of this club's was marked at the same moment, and together they are over the club's cap. Nothing was marked. Look at what the club is owed again."
        : "What the club has been sent could not be read again. Nothing was marked. Try again.", after ? 409 : 502);
    }
  }
  const saved = await stripe(env, "POST", `/transfers/${encodeURIComponent(reference)}`, {
    metadata: {
      [PLAN_SHORTFALL_LABEL]: row.installment_id,
      [`${PLAN_SHORTFALL_LABEL}_marked`]: todayInUS(),
      ...(late ? { [`${PLAN_SHORTFALL_LABEL}_late`]: "1" } : {})
    }
  });
  if (!saved.ok) {
    await supabase(env, "PATCH", `/plan_installments?id=eq.${row.installment_id}`, late
      ? { shortfall_late_cents: 0, shortfall_late_transfer_id: null }
      : { shortfall_sent_cents: 0, shortfall_transfer_id: null });
    return err("The processor did not accept the label. Nothing was marked.", 502);
  }
  return json({ marked: true, installment_id: row.installment_id, amount_cents: body.amount_cents, ...(late ? { late: true } : {}) });
}
__name(handlePlanStaffRoute, "handlePlanStaffRoute");

var index_default = {
  async scheduled(event, env, ctx) {
    // Two triggers share this handler, so it dispatches on the expression that
    // fired rather than running both. They are at different times on purpose:
    // overlapping expressions fire the handler once per expression, which is
    // correct but harder to read in the logs.
    if (event.cron === WEEKLY_METRICS_CRON) {
      ctx.waitUntil(runWeeklyMetrics(env));
      return;
    }
    // The four-payment plan's run: reminders, charges, retries and pauses.
    // It has its own trigger, several times a day, and does nothing until
    // a plan exists.
    if (event.cron === PLAN_SWEEP_CRON) {
      ctx.waitUntil((async () => {
        let result;
        try {
          result = await runPlanSweep(env);
        } catch (e) {
          console.error(`Plan run failed: ${e && e.message}`);
          result = { ok: false, skipped: "The run stopped partway. Some plans may not have been looked at.", plans: 0, errors: [], stuck: [] };
        }
        // Anything the run could not do goes to staff in one email. Plans
        // it did not reach are in it only after the day's last run.
        const ranAt = new Date(event.scheduledTime || Date.now());
        await sendPlanRunAlert(env, result, { lastRun: ranAt.getUTCHours() >= PLAN_LAST_RUN_UTC_HOUR }).catch((e) => console.error(`Plan run alert failed: ${e && e.message}`));
      })());
      return;
    }
    ctx.waitUntil(runScheduledReminders(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (method === "GET" && path === "/config") {
      return json({ stripePublishableKey: env.STRIPE_PUBLISHABLE_KEY || null });
    }
    // The links in plan emails: pay one payment, or change the card.
    if ((method === "GET" && (path === "/plan/pay" || path === "/plan/card" || path === "/plan/card/done")) ||
        (method === "POST" && (path === "/plan/pay" || path === "/plan/card"))) {
      return handlePlanLink(request, env, url, path);
    }
    // Staff routes for the four-payment plan.
    if (path === "/admin/plans" || path === "/admin/run-plan-sweep" || path.startsWith("/admin/plans/") ||
        (path.startsWith("/admin/clubs/") && (path.endsWith("/plans") || path.endsWith("/shortfall") || path.endsWith("/shortfall/sent")))) {
      const planReply = await handlePlanStaffRoute(request, env, url, method, path);
      if (planReply) return planReply;
    }
    if (method === "GET" && path === "/unsubscribe") {
      const email = url.searchParams.get("email") || "";
      const sig = url.searchParams.get("sig") || "";
      const expected = email ? await signUnsubscribe(email, env.UNSUBSCRIBE_SECRET || "") : null;
      const htmlPage = (title, message) => new Response(
        `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${escHtml(title)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:480px;margin:80px auto;padding:0 24px;color:#004643;text-align:center;"><h2>${escHtml(title)}</h2><p style="color:#6B7280;">${message}</p></body></html>`,
        { headers: { "Content-Type": "text/html" } }
      );
      if (!email || !sig || !expected || sig !== expected) {
        return htmlPage("Link not valid", "This unsubscribe link is missing or invalid. Contact admin@playfundai.com if you need help.");
      }
      await suppressEmail(env, email, "unsubscribed");
      return htmlPage("You're unsubscribed", `${escHtml(email)} won't receive any further reminder emails from PlayFund.`);
    }
    // Open by design: it is called from the marketing pages and from /app/
    // before anyone has signed in, so there is no token to check. What it does
    // have is a shape, and anything outside that shape is refused rather than
    // written. Worth being deliberate about, because this is the one endpoint
    // that writes to the database with no authentication at all.
    if (method === "POST" && path === "/events") {
      // Browsers always send Origin on these, since every caller is
      // cross-origin to the Worker. A missing or foreign Origin is not a
      // request we want in the table. This stops casual abuse and other sites
      // pointing at us; it does not stop a determined caller with curl, and is
      // not meant to.
      const origin = request.headers.get("Origin") || "";
      const ALLOWED = ["https://www.playfundai.com", "https://playfundai.com"];
      const isPreview = /^https:\/\/[a-z0-9-]+\.playfund-app\.pages\.dev$/.test(origin);
      if (!ALLOWED.includes(origin) && !isPreview) {
        return json({ success: true });
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const { event_name, session_id, athlete_id, club_id, properties } = body;
      if (!event_name || typeof event_name !== "string") return err("event_name required");
      // Every name the app and the Worker currently write is lowercase with
      // underscores. A pattern rather than an allowlist, so adding an event
      // does not mean editing two files and finding out it silently vanished.
      if (!/^[a-z0-9_.]{1,60}$/.test(event_name)) return err("Invalid event_name");

      let props = properties && typeof properties === "object" && !Array.isArray(properties) ? properties : {};
      // Caps so a loop on a public page cannot write unbounded rows.
      if (Object.keys(props).length > 20) props = { _truncated: "too many keys" };
      if (JSON.stringify(props).length > 2000) props = { _truncated: "payload too large" };
      // Decided here and never taken from the page. A preview copy of the
      // site is only ever opened by us.
      const { preview: _preview, from_us: _fromUs, ...sent } = props;
      props = isPreview ? { ...sent, preview: true } : sent;
      if ("source" in props || "medium" in props || "campaign" in props) props = { ...props, ...visitSource(props) };

      const res = await supabase(env, "POST", "/events", {
        event_name,
        session_id: typeof session_id === "string" ? session_id.slice(0, 64) : null,
        athlete_id: athlete_id || null,
        club_id: club_id || null,
        properties: props
      });
      // The caller is a page that should not care, so this always answers 200.
      // But a failed insert used to vanish into an empty catch, which meant an
      // empty dashboard and no way to tell a quiet week from a broken pipe.
      if (!res.ok) {
        console.error(`Event insert failed (${event_name}): ${res.status} ${JSON.stringify(res.data)}`);
      }
      return json({ success: true });
    }
    if (method === "POST" && path === "/remind") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!callerRes.ok) return err("Invalid token", 401);
      const callerData = await callerRes.json();
      const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id,team_id`);
      const callerProfile = callerProfileRes.data?.[0];
      if (!callerProfile) return err("Forbidden", 403);
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const { team_id } = body;
      if (!team_id) return err("team_id required");
      const teamRes = await supabase(env, "GET", `/teams?select=id,name,dues_cents,club_id,fees&id=eq.${team_id}`);
      const team = teamRes.data?.[0];
      if (!team) return err("Team not found", 404);
      const isAllowed = callerProfile.role === "playfund_admin" || callerProfile.role === "club_admin" && callerProfile.club_id === team.club_id || callerProfile.role === "team_admin" && callerProfile.team_id === team_id;
      if (!isAllowed) return err("Forbidden", 403);
      const clubRes = await supabase(env, "GET", `/clubs?select=id,name,code&id=eq.${team.club_id}`);
      const club = clubRes.data?.[0];
      if (!club) return err("Club not found", 404);
      const athRes = await supabase(
        env,
        "GET",
        `/athletes?select=id,name,parent_email,payment_status,bank_pending_at&team_id=eq.${team_id}&or=(payment_status.eq.unpaid,payment_status.is.null)`
      );
      const athletes = (athRes.data || []).filter((a) => !bankClearing(a));
      if (!athletes.length) return json({ sent: 0, message: "No unpaid athletes found" });
      let sent = 0;
      const skipped = [];
      for (const athlete of athletes) {
        const r = await sendReminderEmail(env, club, team, athlete);
        if (r.ok) sent++;
        else if (r.skipped) skipped.push(athlete.name);
      }
      return json({ sent, skipped, total: athletes.length });
    }
    if (method === "POST" && path === "/auth/signup") {
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const { email, password, athlete_ids } = body;
      if (!email || !password) return err("email and password required");
      if (password.length < 8) return err("Password must be at least 8 characters");
      const signupRes = await fetch(`${env.SUPABASE_URL}/auth/v1/signup`, {
        method: "POST",
        headers: {
          "apikey": env.SUPABASE_SERVICE_KEY,
          "Authorization": `Bearer ${env.SUPABASE_SERVICE_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ email: email.toLowerCase().trim(), password })
      });
      const signupData = await signupRes.json();
      let userId = signupData?.user?.id || signupData?.id;
      let accessToken = signupData?.session?.access_token;
      if (!userId) {
        const { ok, data } = await supabaseSignIn(env, email, password);
        if (!ok) return err("Email already in use. Try signing in instead.", 409);
        userId = data.user.id;
        accessToken = data.access_token;
      }
      const existingProfile = await supabase(env, "GET", `/user_profiles?id=eq.${userId}&select=id,role`);
      if (!existingProfile.data?.length) {
        await supabase(env, "POST", "/user_profiles", {
          id: userId,
          role: "parent",
          display_name: null
        });
      }
      // Claiming is scoped to athletes whose parent_email already matches the
      // address signing up. This endpoint is unauthenticated and used to take
      // whatever athlete_ids it was handed, with no check that the caller had
      // any connection to them -- and athlete UUIDs are not secret, they sit in
      // every payment link as ?athlete=<uuid>. So anyone with a forwarded link
      // could sign up, permanently claim that child's record, and then read
      // their name, team, club and parent's email through /parent/athletes.
      //
      // The parent_email filter does the authorising: PostgREST applies both
      // conditions, so an id the address does not own updates nothing rather
      // than erroring. Counted so a mismatch is visible in the logs instead of
      // looking like success.
      let claimed = 0;
      if (athlete_ids?.length) {
        const signupEmail = email.toLowerCase().trim();
        // Read first, compare in code, then write only what matched. A filtered
        // PATCH would be one round trip fewer, but parent_email=eq. is
        // case-sensitive -- a club that typed "Parent@Example.com" would leave
        // the real parent unable to claim their own child -- and ilike treats
        // _ as a wildcard, which plenty of addresses contain. Comparing
        // lowercased strings is the only version that is both correct and not
        // accidentally wider than intended.
        const ids = athlete_ids.filter((a) => typeof a === "string").slice(0, 25);
        const listRes = await supabase(
          env,
          "GET",
          `/athletes?id=in.(${ids.map(encodeURIComponent).join(",")})&select=id,parent_email`
        );
        const mine = (listRes.data || []).filter(
          (a) => (a.parent_email || "").toLowerCase().trim() === signupEmail
        );
        for (const a of mine) {
          const res = await supabase(env, "PATCH", `/athletes?id=eq.${a.id}`, { parent_user_id: userId });
          if (res.ok) claimed++;
        }
        if (claimed !== ids.length) {
          console.log(`Signup claimed ${claimed}/${ids.length} athletes for ${signupEmail} -- the rest are registered to a different address`);
        }
      }
      // With email confirmation on, Supabase's signup returns a user but no
      // session, so accessToken is undefined here. Saying so lets the app tell
      // the parent to check their email; it used to return undefined, which the
      // client stored as a session and then sent as "Bearer undefined" on every
      // request -- so a parent who had just paid landed on a dashboard that
      // could not load their own child, with no explanation.
      return json({
        success: true,
        user: { id: userId, email, role: "parent" },
        access_token: accessToken || null,
        needs_email_confirmation: !accessToken,
        claimed_athletes: claimed
      }, 201);
    }
    // Password reset. Clubs are run by volunteer treasurers who sign in rarely
    // and come back months later -- without this, a forgotten password meant
    // emailing PlayFund and someone editing the user by hand in Supabase.
    //
    // Deliberately reuses the club-registration link shape rather than GoTrue's
    // own /recover: generate_link gives us the hashed token, we build the URL
    // and send it from admin@ through Resend, so the reset email matches every
    // other email the product sends. The app already consumes
    // ?club_verify=<hash>&verify_type=recovery -- proceedToSetPassword has had
    // a 'recovery' branch all along, it just had no way to be reached.
    // Exchange a refresh token for a new access token. Kept on the Worker so
    // the browser never needs Supabase credentials of its own beyond the anon
    // key it already has.
    if (method === "POST" && path === "/auth/refresh") {
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const refreshToken = (body.refresh_token || "").trim();
      if (!refreshToken) return err("refresh_token required", 400);
      const res = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refreshToken })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.access_token) {
        // A refresh token is single-use and itself expires, so this is a normal
        // end-of-session outcome, not an error worth alarming about.
        return err("Session expired", 401);
      }
      return json({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: data.expires_at || null
      });
    }
    if (method === "POST" && path === "/auth/forgot-password") {
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const email = (body.email || "").trim().toLowerCase();
      // Always answer the same way, whether or not the address exists. A
      // different response for "no such user" turns this endpoint into a way to
      // discover which clubs and parents are on the platform.
      const vague = () => json({ success: true });
      if (!email || !email.includes("@")) return vague();

      // Rate limit per address so this cannot be used to flood someone's inbox.
      // The address is stored as a SHA-256 digest: enough to count attempts,
      // without putting user emails in an analytics table.
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email));
      const emailHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const since = new Date(Date.now() - 15 * 60 * 1e3).toISOString();
      const recent = await supabase(
        env,
        "GET",
        `/events?event_name=eq.password_reset_requested&created_at=gt.${since}&properties->>email_hash=eq.${emailHash}&select=id`
      );
      if ((recent.data?.length || 0) >= 3) {
        console.log("Password reset rate-limited for", emailHash.slice(0, 12));
        return vague();
      }
      await supabase(env, "POST", "/events", {
        event_name: "password_reset_requested",
        properties: { email_hash: emailHash }
      });

      const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
      const linkRes = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
        method: "POST",
        headers: {
          "apikey": env.SUPABASE_SERVICE_KEY,
          "Authorization": `Bearer ${env.SUPABASE_SERVICE_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ type: "recovery", email, options: { redirect_to: APP_URL } })
      });
      const linkData = await linkRes.json().catch(() => null);
      if (!linkRes.ok || !linkData?.hashed_token) {
        // Almost always "user not found", which is not an error the caller may
        // learn about. Logged so a genuine Supabase failure is still visible.
        console.log("No reset link generated:", linkRes.status, linkData?.msg || linkData?.error_code || "");
        return vague();
      }
      const resetUrl = `${APP_URL}?club_verify=${encodeURIComponent(linkData.hashed_token)}&verify_type=${encodeURIComponent(linkData.verification_type || "recovery")}`;
      await sendPasswordResetEmail(env, email, resetUrl);
      return vague();
    }
    if (method === "POST" && path === "/auth/login") {
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const { email, password } = body;
      if (!email || !password) return err("email and password required");
      const { ok, data } = await supabaseSignIn(env, email, password);
      if (!ok) return err("Invalid email or password", 401);
      const profileRes = await supabase(
        env,
        "GET",
        `/user_profiles?id=eq.${data.user.id}&select=role,club_id,team_id,display_name`
      );
      const profile = profileRes.data?.[0] || {};
      const allowedRoles = ["club_admin", "team_admin", "playfund_admin", "parent"];
      if (!allowedRoles.includes(profile.role)) {
        return err("This account does not have admin access", 403);
      }
      let clubData = null;
      let teamData = null;
      if (profile.role === "club_admin" && profile.club_id) {
        const clubRes = await supabase(
          env,
          "GET",
          `/clubs?id=eq.${profile.club_id}&select=id,name,sport,city,state,code`
        );
        clubData = clubRes.data?.[0] || null;
      }
      if (profile.role === "team_admin" && profile.team_id) {
        const teamRes = await supabase(
          env,
          "GET",
          `/teams?id=eq.${profile.team_id}&select=id,name,age_group,dues_cents,club_id`
        );
        teamData = teamRes.data?.[0] || null;
        if (teamData?.club_id) {
          const clubRes = await supabase(
            env,
            "GET",
            `/clubs?id=eq.${teamData.club_id}&select=id,name,sport,city,state,code`
          );
          clubData = clubRes.data?.[0] || null;
        }
      }
      return json({
        access_token: data.access_token,
        // Without these the client cannot renew anything: Supabase access
        // tokens last about an hour, and a club that signs in, connects a bank
        // and then adds a team is easily past that. It used to fail with the
        // API's own words, "Invalid token", on the button press.
        refresh_token: data.refresh_token,
        expires_at: data.expires_at || null,
        user: {
          id: data.user.id,
          email: data.user.email,
          role: profile.role,
          club_id: profile.club_id,
          team_id: profile.team_id || null,
          display_name: profile.display_name,
          club: clubData,
          team: teamData
        }
      });
    }
    if (method === "POST" && path.startsWith("/admin/clubs/") && path.endsWith("/backfill-klarna")) {
      const clubId = path.split("/")[3];
      if (!clubId) return err("Club ID required");
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!userRes.ok) return err("Invalid token", 401);
      const userData = await userRes.json();
      const profileRes = await supabase(env, "GET", `/user_profiles?id=eq.${userData.id}&select=role`);
      if (profileRes.data?.[0]?.role !== "playfund_admin") return err("Forbidden", 403);
      const clubRes = await supabase(env, "GET", `/clubs?id=eq.${clubId}&select=stripe_account_id`);
      const club = clubRes.data?.[0];
      if (!club?.stripe_account_id) return err("Club has no connected Stripe account", 400);
      const updateRes = await stripeV2(env, "POST", `/core/accounts/${club.stripe_account_id}`, {
        configuration: { merchant: { capabilities: { klarna_payments: { requested: true } } } },
        include: ["configuration.merchant"]
      });
      if (!updateRes.ok) return err("Failed to update capabilities: " + JSON.stringify(updateRes.data), 500);
      return json({ success: true, capabilities: updateRes.data?.configuration?.merchant?.capabilities });
    }
    // Same auth as /admin/run-reminders: a Supabase session token belonging to
    // a playfund_admin. Behind auth because the response is every business
    // number we have, and the digest itself goes to one internal address.
    if (method === "POST" && path === "/admin/send-weekly-metrics") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!userRes.ok) return err("Invalid token", 401);
      const userData = await userRes.json();
      const profileRes = await supabase(env, "GET", `/user_profiles?id=eq.${userData.id}&select=role`);
      if (profileRes.data?.[0]?.role !== "playfund_admin") return err("Forbidden", 403);
      const days = Number(url.searchParams.get("days")) || 7;
      const result = await runWeeklyMetrics(env, days);
      return result.ok ? json(result) : err(result.error || "Could not send", 502);
    }
    if (method === "POST" && path === "/admin/run-reminders") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!userRes.ok) return err("Invalid token", 401);
      const userData = await userRes.json();
      const profileRes = await supabase(env, "GET", `/user_profiles?id=eq.${userData.id}&select=role`);
      if (profileRes.data?.[0]?.role !== "playfund_admin") return err("Forbidden", 403);
      if (url.searchParams.get("debug") === "1") {
        const clubsRes2 = await supabase(env, "GET", "/clubs?reminders_enabled=eq.true&select=id,name,reminder_pre_due_days,reminder_recurring_interval_days");
        const clubs2 = clubsRes2.data || [];
        const trace = [];
        for (const club of clubs2) {
          const teamsRes2 = await supabase(env, "GET", `/teams?club_id=eq.${club.id}&active=eq.true&dues_due_date=not.is.null&select=id,name,dues_due_date`);
          const teams2 = teamsRes2.data || [];
          for (const team of teams2) {
            const athRes2 = await supabase(env, "GET", `/athletes?team_id=eq.${team.id}&select=id,name,parent_email,last_reminder_sent_at,bank_pending_at&or=(payment_status.eq.unpaid,payment_status.is.null)`);
            if (Array.isArray(athRes2.data)) athRes2.data = athRes2.data.filter((a) => !bankClearing(a));
            const today2 = new Date((/* @__PURE__ */ new Date()).toISOString().slice(0, 10) + "T00:00:00Z");
            const due2 = new Date(team.dues_due_date + "T00:00:00Z");
            trace.push({
              club: club.name,
              team: team.name,
              dues_due_date: team.dues_due_date,
              nowISO: (/* @__PURE__ */ new Date()).toISOString(),
              todayComputed: today2.toISOString(),
              dueComputed: due2.toISOString(),
              daysUntilDue: Math.round((due2 - today2) / 864e5),
              reminder_pre_due_days: club.reminder_pre_due_days,
              athletes: athRes2.data
            });
          }
        }
        return json({ trace });
      }
      const result = await runScheduledReminders(env);
      return json(result);
    }
    if (method === "PATCH" && path.startsWith("/admin/clubs/")) {
      const clubId = path.split("/")[3];
      if (!clubId) return err("Club ID required");
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!userRes.ok) return err("Invalid token", 401);
      const userData = await userRes.json();
      const profileRes = await supabase(env, "GET", `/user_profiles?id=eq.${userData.id}&select=role`);
      if (profileRes.data?.[0]?.role !== "playfund_admin") return err("Forbidden", 403);
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const updateData = {};
      if (body.fee_bps !== void 0) {
        if (!Number.isInteger(body.fee_bps) || body.fee_bps < 0 || body.fee_bps > 10000) {
          return err("fee_bps must be an integer between 0 and 10000");
        }
        // Stripe charges the PLATFORM 5.99% + 30c on Klarna (2.9% + 30c on
        // cards), and with destination charges we pay it. Anything under about
        // 6.02% therefore loses money on every installment payment, and loses
        // more on larger tickets -- which are exactly the ones a parent is most
        // likely to pay in installments. The floor lives in wrangler.toml so
        // changing it is a deploy, not a click.
        const minFeeBps = parseInt(env.MIN_FEE_BPS, 10);
        if (!Number.isInteger(minFeeBps)) {
          return err("Fee floor is not configured for this environment (MIN_FEE_BPS unset).", 500);
        }
        if (body.fee_bps < minFeeBps) {
          return err(`That rate is below PlayFund's floor of ${(minFeeBps / 100).toFixed(2)}%. Klarna costs 5.99% + 30c, which PlayFund pays, so a lower rate loses money on every installment payment. Raise the rate, or change MIN_FEE_BPS if this is a deliberate exception.`, 400);
        }
        updateData.fee_bps = body.fee_bps;
        // Setting the rate is the act of agreeing it. fee_agreed_at is what
        // gates transactions -- fee_bps alone can't say whether 5% was
        // negotiated or just never touched, since the column defaults to 500.
        updateData.fee_agreed_at = (/* @__PURE__ */ new Date()).toISOString();
      }
      // The dues the club expects to collect in its first season. The
      // Founding Club Bonus is sized to it. Null clears it.
      if (body.projected_dues_cents !== void 0) {
        if (body.projected_dues_cents !== null && !validProjectedDuesCents(body.projected_dues_cents)) {
          return err(`projected_dues_cents must be a whole number of cents between 1 and ${PROJECTED_DUES_MAX_CENTS}, or null`);
        }
        updateData.projected_dues_cents = body.projected_dues_cents;
      }
      // A bonus amount PlayFund sets for this one club, in place of the
      // worked-out one. No larger than the cap. Null goes back to the
      // worked-out amount.
      if (body.founding_bonus_cents !== void 0) {
        if (body.founding_bonus_cents !== null && !validBonusSetCents(body.founding_bonus_cents)) {
          return err(`founding_bonus_cents must be a whole number of cents between 1 and ${FOUNDING_CLUB_BONUS_CAP_CENTS}, or null`);
        }
        updateData.founding_bonus_cents = body.founding_bonus_cents;
      }
      // The four-payment plan, on or off for this club. Staff turn it on
      // once the club has agreed to the plan terms.
      if (body.playfund_plan_enabled !== void 0) {
        if (typeof body.playfund_plan_enabled !== "boolean") return err("playfund_plan_enabled must be a boolean");
        updateData.playfund_plan_enabled = body.playfund_plan_enabled;
      }
      // Paying this club in full at the start of each plan, on or off.
      // It changes plans started from now on, not ones already running.
      if (body.plan_upfront_enabled !== void 0) {
        if (typeof body.plan_upfront_enabled !== "boolean") return err("plan_upfront_enabled must be a boolean");
        updateData.plan_upfront_enabled = body.plan_upfront_enabled;
      }
      if (body.reminders_enabled !== void 0) {
        if (typeof body.reminders_enabled !== "boolean") return err("reminders_enabled must be a boolean");
        updateData.reminders_enabled = body.reminders_enabled;
      }
      if (body.reminder_pre_due_days !== void 0) {
        if (body.reminder_pre_due_days !== null && (!Number.isInteger(body.reminder_pre_due_days) || body.reminder_pre_due_days < 0)) {
          return err("reminder_pre_due_days must be a non-negative integer or null");
        }
        updateData.reminder_pre_due_days = body.reminder_pre_due_days;
      }
      if (body.reminder_recurring_interval_days !== void 0) {
        if (body.reminder_recurring_interval_days !== null && (!Number.isInteger(body.reminder_recurring_interval_days) || body.reminder_recurring_interval_days < 1)) {
          return err("reminder_recurring_interval_days must be a positive integer or null");
        }
        updateData.reminder_recurring_interval_days = body.reminder_recurring_interval_days;
      }
      if (Object.keys(updateData).length === 0) return err("No valid fields to update");
      const updateRes = await supabase(env, "PATCH", `/clubs?id=eq.${clubId}`, updateData);
      if (!updateRes.ok) return err("Failed to update club: " + JSON.stringify(updateRes.data), 500);
      return json({ success: true, ...updateData });
    }
    if (method === "GET" && path === "/admin/clubs") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!userRes.ok) return err("Invalid token", 401);
      const userData = await userRes.json();
      const profileRes = await supabase(env, "GET", `/user_profiles?id=eq.${userData.id}&select=role`);
      if (profileRes.data?.[0]?.role !== "playfund_admin") return err("Forbidden", 403);
      const clubsRes = await supabase(
        env,
        "GET",
        "/clubs?select=id,name,sport,city,state,code,active,fee_bps,fee_agreed_at,stripe_account_id,reminders_enabled,reminder_pre_due_days,reminder_recurring_interval_days&order=name.asc"
      );
      if (!clubsRes.ok) return err("Failed to fetch clubs", 500);
      const clubs = clubsRes.data || [];
      // Which clubs have the four-payment plan switched on. Read on its own:
      // until the plan's migration is applied the column is not there, and
      // every club then reads as off.
      const planOn = new Set();
      const upfrontOn = new Set();
      try {
        const upRes = await supabase(env, "GET", "/clubs?select=id&plan_upfront_enabled=eq.true");
        if (upRes.ok && Array.isArray(upRes.data)) for (const c of upRes.data) upfrontOn.add(c.id);
      } catch (e) {
      }
      try {
        const planRes = await supabase(env, "GET", "/clubs?select=id,playfund_plan_enabled");
        if (planRes.ok && Array.isArray(planRes.data)) {
          for (const c of planRes.data) if (c.playfund_plan_enabled === true) planOn.add(c.id);
        }
      } catch (e) {
      }
      // Fetch teams/athletes/payments for ALL clubs in three batched queries total,
      // rather than three queries per club — the per-club version hits Cloudflare's
      // per-invocation subrequest cap (50 on the free plan) once there are more than
      // a handful of clubs.
      const clubIds = clubs.map((c) => c.id);
      let allTeams = [];
      if (clubIds.length) {
        const teamsRes = await supabase(
          env,
          "GET",
          `/teams?select=id,club_id,name,age_group,dues_cents&club_id=in.(${clubIds.join(",")})&active=eq.true`
        );
        allTeams = teamsRes.data || [];
      }
      const teamIds = allTeams.map((t) => t.id);
      let allAthletes = [];
      if (teamIds.length) {
        const athRes = await supabase(
          env,
          "GET",
          `/athletes?select=id,payment_status,approval_status,team_id&team_id=in.(${teamIds.join(",")})`
        );
        allAthletes = athRes.data || [];
      }
      const athleteIds = allAthletes.map((a) => a.id);
      let allPayments = [];
      if (athleteIds.length) {
        const paymentsRes = await supabase(
          env,
          "GET",
          `/payments?select=athlete_id,amount_cents&athlete_id=in.(${athleteIds.join(",")})&status=eq.succeeded`
        );
        allPayments = paymentsRes.data || [];
      }
      const teamsByClub = new Map();
      allTeams.forEach((t) => {
        if (!teamsByClub.has(t.club_id)) teamsByClub.set(t.club_id, []);
        teamsByClub.get(t.club_id).push(t);
      });
      const athletesByTeam = new Map();
      allAthletes.forEach((a) => {
        if (!athletesByTeam.has(a.team_id)) athletesByTeam.set(a.team_id, []);
        athletesByTeam.get(a.team_id).push(a);
      });
      const collectedByAthlete = new Map();
      allPayments.forEach((p) => {
        collectedByAthlete.set(p.athlete_id, (collectedByAthlete.get(p.athlete_id) || 0) + (p.amount_cents || 0));
      });
      const FUNDED_STATUSES = FUNDED_PAYMENT_STATUSES;
      // Plans are read only when some club has the plan on or some athlete
      // is on one, so nothing more is asked for until the plan is in use.
      const planInUse = planOn.size > 0 || allAthletes.some((a) => String(a.payment_status || "").startsWith("plan_"));
      const planFigures = planInUse ? await planRosterFigures(env, clubIds) : new Map();
      // How many plans each club has that were ever started, so the staff
      // screens know which clubs have plans to show. Zero when unreadable.
      const planCounts = new Map();
      if (planInUse) {
        try {
          const started = await selectIn(env, "payment_plans", "club_id", clubIds, "club_id", "&status=in.(active,paused,complete,cancelled)");
          for (const p of started || []) planCounts.set(p.club_id, (planCounts.get(p.club_id) || 0) + 1);
        } catch (e) {
        }
      }
      const enriched = clubs.map((club) => {
        const teams = teamsByClub.get(club.id) || [];
        const athletes = teams.flatMap((t) => athletesByTeam.get(t.id) || []);
        const funded = athletes.filter((a) => FUNDED_STATUSES.includes(a.payment_status)).length;
        let fronted_cents = 0;
        let collected_cents = 0;
        athletes.forEach((a) => {
          const team = teams.find((t) => t.id === a.team_id);
          if (team) fronted_cents += athleteClubShareCents(a, team.dues_cents, club, planFigures);
          collected_cents += collectedByAthlete.get(a.id) || 0;
        });
        const teamsWithCounts = teams.map((t) => ({
          ...t,
          athlete_count: (athletesByTeam.get(t.id) || []).length
        }));
        // Everything blocking this club from operating, computed here so the
        // admin UI can show a work queue instead of making someone open all
        // 60+ clubs to find the handful that need something.
        const pending_approvals = athletes.filter((a) => a.approval_status === "pending").length;
        const needs_fee = !club.fee_agreed_at;
        const needs_stripe = !club.stripe_account_id;
        const { stripe_account_id, ...clubFields } = club;
        return {
          ...clubFields,
          stripe_connected: !!stripe_account_id,
          playfund_plan_enabled: planOn.has(club.id),
          plan_upfront_enabled: upfrontOn.has(club.id),
          plan_count: planCounts.get(club.id) || 0,
          needs_fee,
          needs_stripe,
          pending_approvals,
          needs_action: needs_fee || needs_stripe || pending_approvals > 0,
          team_count: teams.length,
          athlete_count: athletes.length,
          funded_count: funded,
          fronted_cents,
          collected_cents,
          teams: teamsWithCounts
        };
      });
      const totals = enriched.reduce((acc, c) => ({
        clubs: acc.clubs + 1,
        teams: acc.teams + c.team_count,
        athletes: acc.athletes + c.athlete_count,
        funded: acc.funded + c.funded_count,
        fronted_cents: acc.fronted_cents + c.fronted_cents,
        collected_cents: acc.collected_cents + c.collected_cents
      }), { clubs: 0, teams: 0, athletes: 0, funded: 0, fronted_cents: 0, collected_cents: 0 });
      return json({ clubs: enriched, totals });
    }
    // What each family has earned in cash back and what the club's Founding
    // Club Bonus is, what has been sent and what is left, for the person who
    // sends it. PlayFund staff only: it lists parent emails and the
    // processor's reference for a payment. Nothing here moves money.
    if (method === "GET" && path.startsWith("/admin/clubs/") && path.endsWith("/cashback")) {
      const clubId = path.split("/")[3];
      if (!clubId) return err("Club ID required");
      const refused = await requirePlayfundAdmin(request, env);
      if (refused) return refused;
      const clubRes = await supabase(env, "GET", `/clubs?select=id,stripe_account_id,athlete_count,fees_per_athlete&id=eq.${clubId}`);
      const clubRow = clubRes.data?.[0] || {};
      const { teams, athletes, payments } = await clubCashbackRows(env, clubId);
      const state = await cashbackProcessorState(env, payments, clubRow.stripe_account_id || null);
      const adjustments = state ? state.adjustments : void 0;
      const bonus = foundingClubBonusStatus(await clubProjectedDuesCents(env, clubId), {
        payments,
        adjustments,
        payouts_connected: state ? state.payouts_connected : false,
        sent_cents: state ? state.club_sent_cents : void 0,
        set_cents: await clubBonusSetCents(env, clubId)
      });
      // What the club typed when it signed up: athletes times dues each. It
      // is the club's own rough figure, shown to staff as a starting point
      // for the projection and used for nothing else.
      if (bonus) {
        const estimate = Number.isInteger(clubRow.athlete_count) && Number.isFinite(clubRow.fees_per_athlete)
          ? Math.round(clubRow.athlete_count * clubRow.fees_per_athlete * 100) : 0;
        bonus.signup_estimate_cents = estimate > 0 ? estimate : null;
      }
      const families = familyCashbackList(payments, athletes, teams, todayInUS(), adjustments);
      return json({
        offer_version: CASHBACK_OFFER_VERSION,
        // False when refunds, disputes and what was sent could not be read.
        // The amounts below are then too high and nothing should be sent.
        processor_read: !!state,
        club: bonus,
        families,
        family_total_cents: families.reduce((sum, f) => sum + f.cashback_cents, 0),
        family_left_cents: families.reduce((sum, f) => sum + f.left_cents, 0)
      });
    }
    // Record that a cash back or a club's bonus was sent. A person sends the
    // money at the processor, then gives its reference here. This checks the reference is
    // what it claims to be and labels it at the processor, which is the only
    // record kept. It moves no money.
    if (method === "POST" && path.startsWith("/admin/clubs/") && path.endsWith("/cashback/sent")) {
      const clubId = path.split("/")[3];
      if (!clubId) return err("Club ID required");
      const refused = await requirePlayfundAdmin(request, env);
      if (refused) return refused;
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const reference = typeof body.reference === "string" ? body.reference.trim() : "";
      if (!/^[A-Za-z0-9_]{6,80}$/.test(reference)) return err("Paste the reference the processor gave for what you sent.");
      const label = { [CASHBACK_LABEL]: body.kind, [`${CASHBACK_LABEL}_offer`]: CASHBACK_OFFER_VERSION, [`${CASHBACK_LABEL}_marked`]: todayInUS() };
      if (body.kind === "family") {
        if (!reference.startsWith("re_")) return err("A family's cash back is a refund. Its reference starts with re_.");
        const { payments } = await clubCashbackRows(env, clubId);
        const payment = payments.find((p) => p.id === body.payment_id);
        if (!payment || !payment.stripe_payment_intent) return err("That payment is not one of this club's.", 404);
        const found = await stripe(env, "GET", `/refunds/${encodeURIComponent(reference)}`);
        if (!found.ok) return err("The processor has no refund with that reference.", 404);
        const refund = found.data;
        const intent = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
        if (intent !== payment.stripe_payment_intent) return err("That refund is on a different payment from the one listed for this family.");
        if (refund.status === "failed" || refund.status === "canceled") return err("That refund did not go through.");
        if (refund.metadata && refund.metadata[CASHBACK_LABEL]) return err("That refund is already marked as sent.", 409);
        if (!Number.isInteger(refund.amount) || refund.amount > FAMILY_CASHBACK_CAP_CENTS) {
          return err("That refund is larger than a family can earn in cash back, so it was not marked.");
        }
        const saved = await stripe(env, "POST", `/refunds/${encodeURIComponent(reference)}`, { metadata: label });
        if (!saved.ok) return err("The processor did not accept the label. Nothing was marked.", 502);
        return json({
          marked: true,
          amount_cents: refund.amount,
          // The refund should come from PlayFund's balance. If it pulled the
          // club's share back as well, the club paid for it.
          warning: refund.transfer_reversal ? "This refund also took money back from the club. The club needs to be made whole." : null
        });
      }
      if (body.kind === "club") {
        if (!reference.startsWith("tr_")) return err("A club's bonus is a transfer. Its reference starts with tr_.");
        const clubRes = await supabase(env, "GET", `/clubs?select=id,stripe_account_id&id=eq.${clubId}`);
        const account = clubRes.data?.[0]?.stripe_account_id;
        if (!account) return err("This club has no account at the processor.", 404);
        const found = await stripe(env, "GET", `/transfers/${encodeURIComponent(reference)}`);
        if (!found.ok) return err("The processor has no transfer with that reference.", 404);
        const transfer = found.data;
        const destination = typeof transfer.destination === "string" ? transfer.destination : transfer.destination?.id;
        if (destination !== account) return err("That transfer went to a different club.");
        if (transfer.source_transaction) return err("That transfer is a family's payment reaching the club, not a bonus.");
        if (transfer.reversed) return err("That transfer was reversed.");
        if (transfer.metadata && transfer.metadata[CASHBACK_LABEL]) return err("That transfer is already marked as sent.", 409);
        if (!Number.isInteger(transfer.amount) || transfer.amount > FOUNDING_CLUB_BONUS_CAP_CENTS) {
          return err("That transfer is larger than a Founding Club Bonus can be, so it was not marked.");
        }
        const saved = await stripe(env, "POST", `/transfers/${encodeURIComponent(reference)}`, { metadata: label });
        if (!saved.ok) return err("The processor did not accept the label. Nothing was marked.", 502);
        return json({ marked: true, amount_cents: transfer.amount, warning: null });
      }
      return err("kind must be 'family' or 'club'");
    }
    if (method === "GET" && path.startsWith("/admin/clubs/") && path.endsWith("/payments")) {
      const clubId = path.split("/")[3];
      if (!clubId) return err("Club ID required");
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!userRes.ok) return err("Invalid token", 401);
      const userData = await userRes.json();
      const profileRes = await supabase(env, "GET", `/user_profiles?id=eq.${userData.id}&select=role,club_id`);
      const profile = profileRes.data?.[0];
      const isAllowed = profile && (profile.role === "playfund_admin" || profile.role === "club_admin" && profile.club_id === clubId);
      if (!isAllowed) return err("Forbidden", 403);
      const wantPayoutDates = url.searchParams.get("payout_dates") === "1";
      const teamsRes = await supabase(env, "GET", `/teams?select=id,name&club_id=eq.${clubId}`);
      const teams = teamsRes.data || [];
      const teamMap = {};
      teams.forEach((t) => { teamMap[t.id] = t.name; });
      const teamIds = teams.map((t) => t.id);
      let payments = [];
      if (teamIds.length) {
        const athRes = await supabase(
          env,
          "GET",
          `/athletes?select=id,name,team_id&team_id=in.(${teamIds.join(",")})`
        );
        const athletes = athRes.data || [];
        const athleteMap = {};
        athletes.forEach((a) => { athleteMap[a.id] = a; });
        const athleteIds = athletes.map((a) => a.id);
        if (athleteIds.length) {
          const paymentsRes = await supabase(
            env,
            "GET",
            `/payments?select=id,created_at,amount_cents,status,payment_method,installment_number,athlete_id,stripe_payment_intent&athlete_id=in.(${athleteIds.join(",")})&order=created_at.desc`
          );
          const rows = paymentsRes.data || [];
          const payoutDates = wantPayoutDates ? await expectedPayoutDates(env, rows) : {};
          payments = rows.map((row) => {
            const { stripe_payment_intent, ...p } = row;
            const athlete = athleteMap[p.athlete_id] || {};
            return {
              ...p,
              amount: (p.amount_cents || 0) / 100,
              athlete_name: athlete.name || "Unknown",
              team_id: athlete.team_id || null,
              team_name: teamMap[athlete.team_id] || "Unknown",
              ...(payoutDates[p.id] || {})
            };
          });
        }
      }
      return json({ payments });
    }
    if (method === "GET" && path === "/parent/athletes") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!userRes.ok) return err("Invalid token", 401);
      const userData = await userRes.json();
      const userId = userData.id;
      const athRes = await supabase(
        env,
        "GET",
        `/athletes?select=id,name,payment_status,payment_method,team_id,club_id,parent_email&parent_user_id=eq.${userId}`
      );
      const athletes = athRes.data || [];
      const enriched = await Promise.all(athletes.map(async (a) => {
        let team = null, club = null;
        if (a.team_id) {
          const tr = await supabase(env, "GET", `/teams?id=eq.${a.team_id}&select=id,name,dues_cents,season_start,season_end`);
          team = tr.data?.[0] || null;
        }
        if (a.club_id) {
          const cr = await supabase(env, "GET", `/clubs?id=eq.${a.club_id}&select=id,name,code,city,state`);
          club = cr.data?.[0] || null;
        }
        return { ...a, team, club };
      }));
      return json({ athletes: enriched });
    }
    if (method === "POST" && path.startsWith("/club/") && path.endsWith("/stripe-onboard")) {
      const clubId = path.split("/")[2];
      if (!clubId) return err("Club ID required");
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!callerRes.ok) return err("Invalid token", 401);
      const callerData = await callerRes.json();
      const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id`);
      const callerProfile = callerProfileRes.data?.[0];
      const isAllowed = callerProfile && (callerProfile.role === "playfund_admin" || callerProfile.role === "club_admin" && callerProfile.club_id === clubId);
      if (!isAllowed) return err("Forbidden", 403);
      const clubRes = await supabase(env, "GET", `/clubs?id=eq.${clubId}&select=id,name,admin_email,stripe_account_id`);
      const club = clubRes.data?.[0];
      if (!club) return err("Club not found", 404);
      let accountId = club.stripe_account_id;
      if (!accountId) {
        const acctRes = await stripeV2(env, "POST", "/core/accounts", {
          contact_email: club.admin_email || void 0,
          display_name: club.name,
          dashboard: "express",
          identity: { country: "us" },
          configuration: {
            merchant: { capabilities: { card_payments: { requested: true }, klarna_payments: { requested: true } } },
            recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } }
          },
          defaults: {
            currency: "usd",
            responsibilities: { fees_collector: "application", losses_collector: "application" }
          }
        });
        if (!acctRes.ok) return err("Failed to create Stripe account [" + acctRes.status + "]: " + JSON.stringify(acctRes.data), 500);
        accountId = acctRes.data.id;
        await supabase(env, "PATCH", `/clubs?id=eq.${clubId}`, { stripe_account_id: accountId });
      }
      // Embedded onboarding (Connect.js) instead of a redirect to
      // connect.stripe.com — keeps the club admin on www.playfundai.com the
      // same way the parent checkout stays on-site. An Account Session's
      // client_secret is short-lived (~1 hour), so this is called fresh each
      // time the onboarding screen mounts, not cached.
      const sessionRes = await stripe(env, "POST", "/account_sessions", {
        account: accountId,
        components: {
          account_onboarding: { enabled: true }
        }
      });
      if (!sessionRes.ok) return err("Failed to create onboarding session: " + (sessionRes.data?.error?.message || "unknown error"), 500);
      return json({ client_secret: sessionRes.data.client_secret, stripe_account_id: accountId });
    }
    if (method === "GET" && path.startsWith("/club/") && path.endsWith("/stripe-status")) {
      const clubId = path.split("/")[2];
      if (!clubId) return err("Club ID required");
      const clubRes = await supabase(env, "GET", `/clubs?id=eq.${clubId}&select=id,name,code,city,state,stripe_account_id,fee_agreed_at`);
      const club = clubRes.data?.[0];
      if (!club) return err("Club not found", 404);
      if (!club.stripe_account_id) return json({ connected: false, charges_enabled: false, details_submitted: false });
      const acctRes = await stripe(env, "GET", `/accounts/${club.stripe_account_id}`);
      if (!acctRes.ok) return err("Failed to fetch Stripe account status", 500);
      if (acctRes.data.charges_enabled) await alertIfClubAwaitingFee(env, club);
      return json({
        connected: true,
        charges_enabled: !!acctRes.data.charges_enabled,
        details_submitted: !!acctRes.data.details_submitted
      });
    }
    if (method === "GET" && path.startsWith("/club/")) {
      const code = path.split("/")[2]?.toUpperCase();
      if (!code) return err("Club code required");
      const clubRes = await supabase(
        env,
        "GET",
        `/clubs?select=id,name,sport,city,state,code,active,fees_per_athlete,fee_bps,fee_agreed_at&code=eq.${code}`
      );
      if (!clubRes.ok || !clubRes.data?.length) return err("Club not found", 404);
      const club = clubRes.data[0];
      const teamsRes = await supabase(
        env,
        "GET",
        `/teams?select=id,name,age_group,dues_cents,season_start,season_end,dues_due_date,fees&club_id=eq.${club.id}&active=eq.true&order=age_group.asc`
      );
      // Each team carries its registration payment deadline, the latest
      // deadline the club could set, and whether a bank payment made today
      // is inside the window where it may not reach the club in time.
      const today = todayInUS();
      const teams = (teamsRes.data || []).map((t) => withTiming(t, today));
      // The four-payment plan, only when staff have switched it on for this
      // club. Left out of the reply altogether when it is off.
      const planOffer = await clubPlanOffer(env, club.id);

      // Roster data (names, ages, payment status) is only returned to a caller
      // authenticated as this specific club's admin/team admin, or a PlayFund
      // admin. Anyone else — including a parent who just knows the club
      // code — gets club/team summary info only, no minors' PII.
      let authorized = false;
      const authHeader = request.headers.get("Authorization") || "";
      const callerToken = authHeader.replace("Bearer ", "").trim();
      if (callerToken) {
        const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
          headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${callerToken}` }
        });
        if (callerRes.ok) {
          const callerData = await callerRes.json();
          const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id,team_id`);
          const callerProfile = callerProfileRes.data?.[0];
          if (callerProfile) {
            if (callerProfile.role === "playfund_admin") authorized = true;
            else if (callerProfile.role === "club_admin" && callerProfile.club_id === club.id) authorized = true;
            else if (callerProfile.role === "team_admin" && teams.some((t) => t.id === callerProfile.team_id)) authorized = true;
          }
        }
      }
      if (!authorized) {
        // fee_bps is the commercial rate between PlayFund and this club. It is
        // selected above because the authorized branch needs it for payout
        // math, but it must not reach an unauthenticated caller -- a parent
        // only needs a club code to reach this endpoint.
        const { fee_bps, fee_agreed_at, ...publicClub } = club;
        return json({
          club: {
            ...publicClub,
            // So the page can leave Klarna off the list above this amount.
            // Checkout enforces it either way.
            klarna_max_amount_cents: KLARNA_MAX_AMOUNT_CENTS,
            // Whether a family can pay for several athletes in one payment.
            combined_checkout: combinedCheckoutOn(env),
            default_deadline_days_before_season: DEFAULT_DEADLINE_DAYS_BEFORE_SEASON,
            // PlayFund Cash for families: the percentage and the cap per
            // family, or null when the offer is off.
            family_cashback: familyCashbackOffer(),
            ...(planOffer ? { playfund_plan: planOffer } : {}),
            teams: teams.map((team) => ({ ...team, dues: team.dues_cents / 100 }))
          }
        });
      }

      const teamIds = teams.map((t) => t.id);
      let athletes = [];
      if (teamIds.length) {
        const athletesRes = await supabase(
          env,
          "GET",
          `/athletes?team_id=in.(${teamIds.join(",")})&select=id,name,team_id,payment_status,payment_method,approval_status,parent_email,enrolled_at,bank_pending_at,payment_link_sent_at&order=name.asc`
        );
        athletes = athletesRes.data || [];
      }
      // Each athlete with a four-payment plan carries how far along it is,
      // so a roster can say "2 of 4 paid" and count only what was paid.
      // Read only when the club has the plan on or an athlete is on one.
      const planInUse = !!planOffer || athletes.some((a) => String(a.payment_status || "").startsWith("plan_"));
      const planFigures = planInUse ? await planRosterFigures(env, [club.id]) : new Map();
      athletes = athletes.map((a) => (planFigures.has(a.id) ? { ...a, plan: planFigures.get(a.id) } : a));
      // What has been refunded to each family, so the roster can say so.
      const refunds = await refundsByAthlete(env, athletes.map((a) => a.id));
      athletes = athletes.map((a) => (refunds.has(a.id) ? { ...a, ...refunds.get(a.id) } : a));
      const teamsWithAthletes = teams.map((team) => ({
        ...team,
        dues: team.dues_cents / 100,
        athletes: athletes.filter((a) => a.team_id === team.id)
      }));
      const totalAthletes = athletes.length;
      const fundedAthletes = athletes.filter(
        (a) => FUNDED_PAYMENT_STATUSES.includes(a.payment_status) && a.refund_full !== true
      ).length;
      let fronted_cents = 0;
      athletes.forEach((a) => {
        const team = teams.find((t) => t.id === a.team_id);
        if (team) fronted_cents += athleteClubShareCents(a, team.dues_cents, club, planFigures);
      });
      let collected_cents = 0;
      let succeededPayments = [];
      if (athletes.length) {
        const athleteIds = athletes.map((a) => a.id);
        const paymentsRes = await supabase(
          env,
          "GET",
          `/payments?select=id,created_at,amount_cents,status,payment_method,stripe_payment_intent&athlete_id=in.(${athleteIds.join(",")})&status=eq.succeeded`
        );
        succeededPayments = paymentsRes.data || [];
        collected_cents = succeededPayments.reduce((sum, p) => sum + (p.amount_cents || 0), 0);
      }
      // The club's Founding Club Bonus, worked out from the dues it expects
      // to collect in its first season. Whether it has been sent is not
      // read here: the processor holds that, and the staff list reads it.
      const foundingBonus = foundingClubBonus(await clubProjectedDuesCents(env, club.id), await clubBonusSetCents(env, club.id));
      return json({
        club: {
          ...club,
          klarna_max_amount_cents: KLARNA_MAX_AMOUNT_CENTS,
          combined_checkout: combinedCheckoutOn(env),
          default_deadline_days_before_season: DEFAULT_DEADLINE_DAYS_BEFORE_SEASON,
          family_cashback: familyCashbackOffer(),
          // Founding Club Bonus: the percentage, the assumed installment
          // share, the cap, and the amount once a projection is set. Null
          // when the offer is off.
          founding_bonus: foundingBonus,
          ...(planOffer ? { playfund_plan: planOffer } : {}),
          teams: teamsWithAthletes
        },
        stats: { total_athletes: totalAthletes, funded_athletes: fundedAthletes, fronted_cents, collected_cents }
      });
    }
    if (method === "POST" && path === "/invite") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!callerRes.ok) return err("Invalid token", 401);
      const callerData = await callerRes.json();
      const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id`);
      const callerProfile = callerProfileRes.data?.[0];
      if (!callerProfile) return err("Forbidden", 403);
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const { email, display_name, role, club_id, team_id } = body;
      if (!email || !role) return err("email and role required");
      const inviteEmail = typedText(email, 254);
      if (!inviteEmail) return err(typedTextError("The email address", 254, inviteEmail));
      const inviteName = typedName(display_name, 120);
      if (inviteName === null) return err(typedTextError("Their name", 120));
      if (!["club_admin", "team_admin"].includes(role)) return err("Invalid role");
      if (role === "team_admin" && !team_id) return err("team_id required for team_admin");
      if (!club_id) return err("club_id required");
      if (callerProfile.role === "club_admin") {
        if (callerProfile.club_id !== club_id) return err("Forbidden", 403);
        if (role !== "team_admin") return err("Forbidden", 403);
      } else if (callerProfile.role !== "playfund_admin") {
        return err("Forbidden", 403);
      }
      // The club and team named in the email are read from the database, not
      // taken from the request, and a team has to belong to the club.
      const inviteAddress = inviteEmail.toLowerCase();
      const clubRes = await supabase(env, "GET", `/clubs?id=eq.${encodeURIComponent(club_id)}&select=id,name`);
      const inviteClub = clubRes.data?.[0];
      if (!inviteClub) return err("Club not found", 404);
      let inviteTeam = null;
      if (team_id) {
        const teamRes = await supabase(env, "GET", `/teams?id=eq.${encodeURIComponent(team_id)}&club_id=eq.${encodeURIComponent(club_id)}&select=id,name`);
        inviteTeam = teamRes.data?.[0] || null;
        if (!inviteTeam) return err("Team not found", 404);
      }
      if (await isHardSuppressed(env, inviteAddress)) return err("Email to that address has bounced before, so the invite can't be sent. Check the address or use another one.");
      // "magiclink", not the invite endpoint: that one makes the database's
      // own mailer send its stock email. This creates the account if there is
      // none and sends nothing, so the only email is ours below.
      const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
      const inviteRes = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
        method: "POST",
        headers: {
          "apikey": env.SUPABASE_SERVICE_KEY,
          "Authorization": `Bearer ${env.SUPABASE_SERVICE_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ type: "magiclink", email: inviteAddress, options: { redirect_to: APP_URL } })
      });
      const inviteData = await inviteRes.json().catch(() => null);
      if (!inviteRes.ok || !inviteData?.id || !inviteData?.hashed_token) {
        console.error("Invite link failed:", inviteRes.status, inviteData?.error_code || "", inviteData?.msg || inviteData?.message || "");
        return err("The invite could not be created. Please try again.", 502);
      }
      const userId = inviteData.id;
      const inviteUrl = `${APP_URL}?club_verify=${encodeURIComponent(inviteData.hashed_token)}&verify_type=${encodeURIComponent(inviteData.verification_type || "magiclink")}`;
      if (!userId) return err("Could not retrieve user ID after invite", 500);
      const existingProfile = await supabase(
        env,
        "GET",
        `/user_profiles?id=eq.${userId}&select=id,role`
      );
      // The role is what lets the invited person in. If it cannot be saved
      // there is nothing for the link to open, so no email goes out and the
      // caller is told.
      const profileFields = { role, club_id, team_id: team_id || null, display_name: inviteName || null };
      const savedProfile = existingProfile.data?.length
        ? await supabase(env, "PATCH", `/user_profiles?id=eq.${userId}`, profileFields)
        : await supabase(env, "POST", "/user_profiles", { id: userId, ...profileFields });
      if (!savedProfile.ok) {
        console.error("Invite profile save failed:", savedProfile.status, JSON.stringify(savedProfile.data));
        return err("The invite could not be saved, so no email was sent. Please try again, or email admin@playfundai.com.", 500);
      }
      const mailed = await sendInviteEmail(env, inviteAddress, { role, clubName: inviteClub.name, teamName: inviteTeam && inviteTeam.name, displayName: inviteName }, inviteUrl);
      if (!mailed.ok) return err("They were added, but the invite email could not be sent. Invite them again in a moment.", 502);
      return json({ success: true, message: `Invite sent to ${inviteAddress}` }, 201);
    }
    // Marketing site contact form (public/index.html). Every CTA on that page
    // points here — it is the only way in until real self-serve onboarding
    // exists, so it stays deliberately boring: no account, no dependencies
    // beyond Resend.
    if (method === "POST" && path === "/contact") {
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      // Hidden field no human sees. Bots fill it; answer 200 so they don't
      // learn anything, but send nothing.
      if (body.company) return json({ success: true });

      const name = (body.name || "").trim().slice(0, 120);
      const club = (body.club || "").trim().slice(0, 160);
      const email = (body.email || "").trim().slice(0, 200);
      const message = (body.message || "").trim().slice(0, 4000);
      if (!name || !club) return err("name and club are required");
      if (!email || !email.includes("@")) return err("A valid email is required");

      const RESEND_API_KEY = env.RESEND_API_KEY;
      if (!RESEND_API_KEY) return err("Contact is not configured yet", 500);
      const esc = escHtml;
      const sent = await resendSend(env, {
          method: "POST",
          headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "PlayFund Site <admin@playfundai.com>",
            to: ["admin@playfundai.com"],
            reply_to: email,
            subject: `New enquiry: ${club}`,
            html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:520px;">
  <p style="margin:0 0 14px;font-size:15px;color:#004643;"><strong>${esc(name)}</strong> from <strong>${esc(club)}</strong> got in touch through playfundai.com.</p>
  <p style="margin:0 0 6px;font-size:14px;color:#374151;">Email: <a href="mailto:${esc(email)}">${esc(email)}</a></p>
  ${message ? `<p style="margin:14px 0 0;font-size:14px;color:#374151;white-space:pre-wrap;">${esc(message)}</p>` : `<p style="margin:14px 0 0;font-size:13px;color:#9CA3AF;">No message left.</p>`}
  <p style="margin:18px 0 0;font-size:12px;color:#9CA3AF;">Reply directly to this email to reach them.</p>
</div>`
          })
        });
      if (!sent.ok) {
        return err("Could not send just now. Please email admin@playfundai.com.", 502);
      }
      await supabase(env, "POST", "/events", {
        event_name: "site_contact_submitted",
        properties: { club, ...visitSource(body.source), from_us: fromUs(email) }
      });
      return json({ success: true }, 201);
    }
    // A parent asking us to approach their club. Deliberately separate from
    // /contact: different consent model, different recipient, and the reply
    // goes to a family rather than a club admin.
    //
    // The referral offer IS live on /for-parents: half of one athlete's first
    // season dues, UNCAPPED as of 2026-10-05b, and only for the first person to
    // name a given club. offer_version records which wording a parent was shown,
    // because a financial promise has to be reconstructable later — the cap was
    // removed in 10-05b, so the version is what distinguishes the two promises.
    // Change the copy and the version together.
    //
    // Nothing enforces "first to name a club" automatically. It is checked by a
    // human against the alert emails, which is fine at pilot volume and will not
    // be later.
    //
    // NOT YET REVIEWED BY A LAWYER. Clyde asked for the terms to be reviewed
    // before the promise went live and that has not happened — tracked in the
    // punchlist.
    if (method === "POST" && path === "/parent-request") {
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      if (body.company) return json({ success: true });

      const parentName = (body.parent_name || "").trim().slice(0, 120);
      const email = (body.email || "").trim().slice(0, 200);
      const club = (body.club || "").trim().slice(0, 160);
      const city = (body.city || "").trim().slice(0, 120);
      const sport = (body.sport || "").trim().slice(0, 60);
      const timing = (body.registration_timing || "").trim().slice(0, 120);
      const clubContact = (body.club_contact || "").trim().slice(0, 200);
      // Which wording of the referral offer this parent was shown. A financial
      // promise has to be reconstructable later, so the record carries the
      // version rather than us guessing from the submission date.
      const offerVersion = (body.offer_version || "").trim().slice(0, 40);

      if (!parentName) return err("Please add your name");
      if (!email || !email.includes("@")) return err("A valid email is required");
      if (!club) return err("Please add the club name");
      if (!clubContact) return err("Please add someone at the club we can contact");

      const RESEND_API_KEY = env.RESEND_API_KEY;
      if (!RESEND_API_KEY) return err("This form is not configured yet", 500);
      const esc = escHtml;
      const row = (k, v) => v
        ? `<tr><td style="padding:4px 14px 4px 0;font-size:13px;color:#9CA3AF;">${esc(k)}</td><td style="padding:4px 0;font-size:14px;color:#374151;">${esc(v)}</td></tr>`
        : "";

      // The parent was shown a referral offer before submitting, so whoever
      // picks this up needs to know a promise is attached and which one.
      const offerBanner = `<p style="margin:0 0 16px;padding:11px 14px;border-radius:8px;background:#E6F1E8;color:#2F6B45;font-size:14px;">
           <strong>Referral offer attached.</strong> ${esc(parentName)} was shown the referral offer
           (version ${esc(offerVersion || "unknown")}) before sending this. <strong>Before promising anything,
           search these alerts for "${esc(club)}"</strong>. Only the first person to name a club qualifies, and
           nothing checks that automatically.</p>`;

      const contactWarning = `<p style="margin:14px 0 0;font-size:12.5px;color:#9CA3AF;">The club contact below was
           supplied by the parent, not by that person. They have not opted in to hearing from us, so treat a first
           approach accordingly.</p>`;

      const sent = await resendSend(env, {
          method: "POST",
          headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "PlayFund Site <admin@playfundai.com>",
            to: ["admin@playfundai.com"],
            reply_to: email,
            subject: `Parent request: ${club}`,
            html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:560px;">
  <p style="margin:0 0 14px;font-size:15px;color:#004643;">A parent asked us to bring PlayFund to <strong>${esc(club)}</strong>.</p>
  ${offerBanner}
  <table style="border-collapse:collapse;">
    ${row("Parent", parentName)}
    ${row("Email", email)}
    ${row("Club", club)}
    ${row("City", city)}
    ${row("Sport", sport)}
    ${row("Next registration", timing)}
    ${row("Club contact", clubContact)}
    ${row("Offer version", offerVersion)}
  </table>
  ${contactWarning}
  <p style="margin:18px 0 0;font-size:12px;color:#9CA3AF;">Reply directly to this email to reach the parent.</p>
</div>`
          })
        });
      if (!sent.ok) {
        return err("We couldn't record that just now. Please email admin@playfundai.com and we'll pick it up.", 502);
      }

      // No parent name or email in analytics — the club and the offer version
      // are what we need to measure, and this table is not the place for either.
      await supabase(env, "POST", "/events", {
        event_name: "parent_request_submitted",
        properties: { club, sport, offer_version: offerVersion, ...visitSource(body.source), from_us: fromUs(email) }
      });
      return json({ success: true }, 201);
    }
    if (method === "POST" && path === "/club/register") {
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const { name, sport, city, state, admin_email, admin_name, athlete_count, fees, teams } = body;
      if (!name || !sport || !admin_email) return err("name, sport, and admin_email required");
      // Checked before anything is stored, so a refusal leaves nothing behind.
      const typed = {
        name: typedName(name, 160),
        sport: typedName(sport, 60),
        admin_email: typedText(admin_email, 254),
        city: typedName(city, 120),
        state: typedName(state, 60),
        admin_name: typedName(admin_name, 120)
      };
      if (!typed.name) return err(typedTextError("The club name", 160, typed.name));
      if (!typed.sport) return err(typedTextError("The sport", 60, typed.sport));
      if (!typed.admin_email) return err(typedTextError("The email address", 254, typed.admin_email));
      if (typed.city === null) return err(typedTextError("The city", 120));
      if (typed.state === null) return err(typedTextError("The state", 60));
      if (typed.admin_name === null) return err(typedTextError("Your name", 120));
      const typedTeams = [];
      for (const t of Array.isArray(teams) ? teams : []) {
        const teamName = typedName(t && t.name, 120);
        if (!teamName) return err(typedTextError("A team name", 120, teamName));
        const teamAgeGroup = typedName(t.age_group, 40);
        if (teamAgeGroup === null) return err(typedTextError("An age group", 40));
        typedTeams.push({ name: teamName, age_group: teamAgeGroup || null, dues: t.dues });
      }
      let code = randomClubCode();
      for (let attempt = 0; attempt < 10; attempt++) {
        const existsRes = await supabase(env, "GET", `/clubs?code=eq.${code}&select=id`);
        if (!existsRes.data?.length) break;
        code = randomClubCode();
      }
      const feesPerAthlete = fees && fees.length ? fees.reduce((sum, f) => sum + (parseFloat(f.amount) || 0), 0) : 0;
      const insertData = {
        name: typed.name,
        sport: typed.sport,
        city: typed.city || null,
        state: typed.state || null,
        code,
        pin_hash: crypto.randomUUID(),
        active: false
      };
      insertData.admin_email = typed.admin_email.toLowerCase();
      if (typed.admin_name) insertData.admin_name = typed.admin_name;
      if (athlete_count) insertData.athlete_count = parseInt(athlete_count) || null;
      if (feesPerAthlete) insertData.fees_per_athlete = Math.round(feesPerAthlete);
      if (body.season_start) insertData.season_start = body.season_start;
      if (body.season_end) insertData.season_end = body.season_end;
      const clubRes = await supabase(env, "POST", "/clubs", insertData);
      if (!clubRes.ok) return err("Failed to create club: " + JSON.stringify(clubRes.data), 500);
      const club = clubRes.data[0];
      let createdTeams = [];
      if (typedTeams.length) {
        for (const t of typedTeams) {
          const tRes = await supabase(env, "POST", "/teams", {
            club_id: club.id,
            name: t.name,
            age_group: t.age_group,
            dues_cents: Math.round((t.dues || 0) * 100),
            active: true
          });
          if (tRes.ok && tRes.data[0]) createdTeams.push(tRes.data[0]);
        }
      }
      let inviteUrl = null;
      let inviteError = null;
      if (admin_email) {
        const adminEmail = typed.admin_email.toLowerCase();
        const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
        // We are not the only thing inviting this admin: two Supabase
        // database webhooks on clubs INSERT (on-club-insert,
        // on-club-insert-notify) call an Edge Function that runs its own
        // generate_link with type "invite" and sends its own email. When that
        // path and this one both take GoTrue's "user not found, sign them up"
        // branch before either commits, both attempt the same INSERT and one
        // dies on the auth.users email unique index (users_email_partial_key)
        // with a 500 unexpected_failure — that is the invite_url: null bug.
        // A retry helps because the user exists by the time the error comes
        // back, so the second attempt takes the "found the user" branch.
        //
        // The retry is only a mitigation. Even when this call succeeds, that
        // webhook's invite overwrites auth.users.confirmation_token, which is
        // where a "signup"-type token for a brand-new admin lives — killing
        // the link in the email we just sent. The real fix is removing that
        // duplicate invite path in Supabase; see pilot-prep-punchlist.md.
        for (let attempt = 0; attempt < 2 && !inviteUrl; attempt++) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
          try {
            const linkRes = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
              method: "POST",
              headers: {
                "apikey": env.SUPABASE_SERVICE_KEY,
                "Authorization": `Bearer ${env.SUPABASE_SERVICE_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                // NOT "invite": that type makes Supabase's own built-in mailer
                // auto-send a second email straight from GoTrue (its default
                // template, its own configured sender, the raw self-consuming
                // action_link) alongside the one we send ourselves below via
                // Resend. "magiclink" still creates the user if they don't
                // exist yet, but never triggers Supabase's own send — only we
                // send mail, with the click-gated link.
                type: "magiclink",
                email: adminEmail,
                options: { redirect_to: APP_URL }
              })
            });
            const linkData = await linkRes.json().catch(() => null);
            if (!linkRes.ok) {
              // Never swallow this again: a silent failure here is what let
              // clubs get a welcome email with no way into their account,
              // with nothing recorded anywhere to explain it.
              inviteError = `generate_link ${linkRes.status}: ${linkData?.error_code || ""} ${linkData?.msg || linkData?.message || ""}`.trim();
              console.error("Generate invite link failed:", inviteError, JSON.stringify(linkData));
              continue;
            }
            // Deliberately NOT linkData.action_link: that's a raw Supabase
            // /auth/v1/verify URL that consumes the single-use token on the
            // mere GET request. Real testing showed Gmail (and similar mail
            // scanners) pre-fetch links in incoming email, silently burning
            // that token before the recipient ever clicks it, roughly half
            // the time. Instead, point at our own page with the raw token —
            // that page requires a genuine click before ever exchanging it
            // (see completeClubVerify() in index.html), which a plain
            // link-scanner GET can't trigger.
            if (linkData?.hashed_token && linkData?.verification_type) {
              inviteUrl = `${APP_URL}?club_verify=${encodeURIComponent(linkData.hashed_token)}&verify_type=${encodeURIComponent(linkData.verification_type)}`;
              inviteError = null;
            } else {
              inviteError = "generate_link returned no hashed_token";
              console.error("Generate invite link failed:", inviteError, JSON.stringify(linkData));
            }
            if (linkData?.id) {
              await supabase(env, "POST", "/user_profiles", {
                id: linkData.id,
                role: "club_admin",
                club_id: club.id,
                display_name: typed.admin_name || null
              });
            }
          } catch (e) {
            inviteError = String(e);
            console.error("Generate invite link error:", e);
          }
        }
      }
      await Promise.all([
        sendClubWelcomeEmail(env, club, inviteUrl),
        sendInternalClubAlert(env, club, inviteError)
      ]);
      // Counted here, once the club is on record, and not by the page.
      const counted = await supabase(env, "POST", "/events", {
        event_name: "club_registered",
        club_id: club.id,
        properties: { ...visitSource(body.source), from_us: fromUs(typed.admin_email) }
      }).catch((e) => ({ ok: false, status: 0, data: String(e) }));
      if (!counted.ok) console.error(`Could not record club_registered: ${counted.status}`);
      // The reply names its fields one by one. The setup link goes to the admin
      // mailbox and is not repeated here, and a failed link is reported in the
      // internal alert above.
      return json({
        club: { id: club.id, name: club.name, code: club.code, teams: createdTeams },
        message: "Registration received. Check your email for a link to set up your account."
      }, 201);
    }
    // Release the payment links held back while the club wasn't chargeable.
    // Deliberately a button the club presses rather than an automatic blast on
    // activation: a club may want to check its roster before every family is
    // emailed at once, and an accidental send can't be recalled.
    if (method === "POST" && path.startsWith("/club/") && path.endsWith("/send-payment-links")) {
      const clubId = path.split("/")[2];
      if (!clubId) return err("Club ID required");
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!callerRes.ok) return err("Invalid token", 401);
      const callerData = await callerRes.json();
      const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id`);
      const callerProfile = callerProfileRes.data?.[0];
      const allowed = callerProfile && (callerProfile.role === "playfund_admin" || callerProfile.role === "club_admin" && callerProfile.club_id === clubId);
      if (!allowed) return err("Forbidden", 403);

      const clubRes = await supabase(env, "GET", `/clubs?id=eq.${clubId}&select=id,name,code,fee_agreed_at,stripe_account_id`);
      const club = clubRes.data?.[0];
      if (!club) return err("Club not found", 404);
      if (!await clubCanAcceptPayments(env, club)) {
        return err("This club can't accept payments yet, so the links would not work. Finish Stripe onboarding and make sure PlayFund has set your rate.", 409);
      }
      const teamsRes = await supabase(env, "GET", `/teams?club_id=eq.${clubId}&active=eq.true&select=id,name,dues_cents,fees`);
      const teams = teamsRes.data || [];
      let sent = 0;
      let alreadySent = 0;
      const skipped = [];
      for (const team of teams) {
        const athRes = await supabase(
          env,
          "GET",
          `/athletes?team_id=eq.${team.id}&approval_status=eq.approved&select=id,name,parent_email,payment_status,bank_pending_at,payment_link_sent_at&or=(payment_status.eq.unpaid,payment_status.is.null)`
        );
        for (const athlete of athRes.data || []) {
          if (bankClearing(athlete)) continue;
          if (!athlete.parent_email) { skipped.push(athlete.name); continue; }
          // A family that already has its link is not mailed again here.
          // The reminder button on a roster is how a club nudges them.
          if (athlete.payment_link_sent_at) { alreadySent++; continue; }
          await sendApprovalEmail(env, club, team, athlete);
          sent++;
        }
      }
      return json({ success: true, sent, skipped, already_sent: alreadySent });
    }
    if (method === "POST" && path === "/team") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!callerRes.ok) return err("Invalid token", 401);
      const callerData = await callerRes.json();
      const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id`);
      const callerProfile = callerProfileRes.data?.[0];
      if (!callerProfile) return err("Forbidden", 403);
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const { club_id, club_code, name, age_group, dues_cents, season_start, season_end, dues_due_date, fees } = body;
      if (!name || !dues_cents) return err("name and dues_cents are required");
      // dues_due_date is the team's registration payment deadline. Left
      // blank it becomes the default, a set number of days before the season
      // starts, and it can be earlier than that but not later. Enforced here
      // and not only in the form. It is also what the daily reminder sweep
      // schedules from, so a team is never stored without one.
      const deadline = resolveDeadline(season_start, dues_due_date);
      if (deadline.error) return err(deadline.error);
      const teamName = typedName(name, 120);
      if (!teamName) return err(typedTextError("The team name", 120, teamName));
      const ageGroup = typedName(age_group, 40);
      if (ageGroup === null) return err(typedTextError("The age group", 40));
      // A fee name is cut to 80 characters when stored, as it always was, so
      // only its characters can be refused.
      const feeName = (f) => typedName(String(f.label).trim().slice(0, 80), 80);
      if (Array.isArray(fees) && fees.some((f) => f && typeof f.label === "string" && feeName(f) === null)) {
        return err("A fee name can't include <, > or control characters.");
      }
      let resolvedClubId = club_id;
      if (!resolvedClubId && club_code) {
        const clubRes = await supabase(env, "GET", `/clubs?select=id&code=eq.${club_code.toUpperCase()}`);
        if (!clubRes.data?.length) return err("Club not found", 404);
        resolvedClubId = clubRes.data[0].id;
      }
      if (!resolvedClubId) return err("club_id or club_code required");
      const isAllowed = callerProfile.role === "playfund_admin" || callerProfile.role === "club_admin" && callerProfile.club_id === resolvedClubId;
      if (!isAllowed) return err("Forbidden", 403);
      const insertData = {
        club_id: resolvedClubId,
        name: teamName,
        age_group: ageGroup || null,
        dues_cents: Math.round(dues_cents),
        season_start,
        season_end: season_end || null,
        dues_due_date: deadline.deadline,
        active: true
      };
      // The club's own fee breakdown. teams.fees has existed all along but
      // POST /team never wrote to it, so every club's real line items were
      // collected by the form and silently dropped -- which is why the parent
      // screen fell back to inventing one from sport percentages.
      if (Array.isArray(fees)) {
        const cleanFees = fees
          .filter((f) => f && typeof f.label === "string" && f.label.trim())
          .map((f) => ({ label: feeName(f), amount: Math.round(Number(f.amount) || 0) }))
          .filter((f) => f.amount > 0);
        if (cleanFees.length) insertData.fees = cleanFees;
      }
      const insertRes = await supabase(env, "POST", "/teams", insertData);
      if (!insertRes.ok) return err("Failed to create team: " + JSON.stringify(insertRes.data), 500);
      return json({ team: insertRes.data[0] }, 201);
    }
    if (method === "POST" && path === "/athlete") {
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      const { club_code, team_id, athlete_name, athlete_age, parent_email, parent_phone } = body;
      if (!club_code || !team_id || !athlete_name || !parent_email) {
        return err("club_code, team_id, athlete_name, and parent_email are required");
      }
      const athleteName = typedName(athlete_name, 120);
      if (!athleteName) return err(typedTextError("The athlete's name", 120, athleteName));
      const parentEmail = typedText(parent_email, 254);
      if (!parentEmail) return err(typedTextError("The parent's email", 254, parentEmail));
      const parentPhone = typedText(parent_phone, 40);
      if (parentPhone === null) return err(typedTextError("The phone number", 40));
      const clubRes = await supabase(
        env,
        "GET",
        `/clubs?code=eq.${club_code.toUpperCase()}&select=id,name,code,admin_email,fee_agreed_at,stripe_account_id`
      );
      if (!clubRes.data?.length) return err("Invalid club code", 404);
      const club = clubRes.data[0];
      const clubId = club.id;
      const teamRes = await supabase(
        env,
        "GET",
        `/teams?id=eq.${team_id}&club_id=eq.${clubId}&select=id,name,dues_cents,fees`
      );
      if (!teamRes.data?.length) return err("Team not found for this club", 404);
      const team = teamRes.data[0];

      // An athlete added by an authenticated club/team admin (or PlayFund admin)
      // for their own club/team is trusted automatically. Anyone else — the
      // normal parent self-serve path — can't be verified against the real
      // roster, so the athlete stays pending until the club confirms them.
      // No payment link works for a pending athlete.
      let approvalStatus = "pending";
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (token) {
        const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
          headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
        });
        if (callerRes.ok) {
          const callerData = await callerRes.json();
          const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id,team_id`);
          const callerProfile = callerProfileRes.data?.[0];
          if (callerProfile) {
            if (callerProfile.role === "playfund_admin") approvalStatus = "approved";
            else if (callerProfile.role === "club_admin" && callerProfile.club_id === clubId) approvalStatus = "approved";
            else if (callerProfile.role === "team_admin" && callerProfile.team_id === team_id) approvalStatus = "approved";
          }
        }
      }

      const insertRes = await supabase(env, "POST", "/athletes", {
        club_id: clubId,
        team_id,
        name: athleteName,
        // age deliberately not stored: it drove no logic anywhere, duplicated
        // the team's age_group, and CLAUDE.md limits athlete data to the
        // minimum necessary.
        parent_email: parentEmail.toLowerCase(),
        parent_phone: parentPhone || null,
        payment_status: "unpaid",
        approval_status: approvalStatus,
        enrolled_at: (/* @__PURE__ */ new Date()).toISOString()
      });
      if (!insertRes.ok) return err("Failed to register athlete: " + JSON.stringify(insertRes.data), 500);
      const newAthlete = insertRes.data[0];
      // Don't hand a family a payment link the club can't honour yet. The
      // club admin is still told (sendPendingApprovalEmail goes to them), and
      // the athlete is still on the roster -- only the parent-facing "you can
      // pay now" email is held back until the club is actually chargeable.
      const canAcceptPayments = await clubCanAcceptPayments(env, club);
      if (approvalStatus === "pending") {
        // Club is told someone needs approving; the parent is told we have
        // their registration. Neither gets a pay link, because a pending
        // athlete cannot check out.
        await sendPendingApprovalEmail(env, club, team, newAthlete);
        await sendParentRegistrationEmail(env, club, team, newAthlete);
      } else if (canAcceptPayments) {
        await sendApprovalEmail(env, club, team, newAthlete);
      }
      return json({ athlete: newAthlete, payment_invite_sent: approvalStatus !== "pending" && canAcceptPayments, club_can_accept_payments: canAcceptPayments }, 201);
    }
    if (method === "POST" && path.startsWith("/athlete/") && path.endsWith("/notify-club")) {
      const athleteId = path.split("/")[2];
      if (!athleteId) return err("Athlete ID required");
      const athleteRes = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=name,team_id,club_id,parent_email`);
      const athlete = athleteRes.data?.[0];
      if (!athlete) return err("Athlete not found", 404);
      const teamRes = await supabase(env, "GET", `/teams?id=eq.${athlete.team_id}&select=name,dues_cents`);
      const team = teamRes.data?.[0];
      const clubRes = await supabase(env, "GET", `/clubs?id=eq.${athlete.club_id}&select=name,admin_email,fee_agreed_at,stripe_account_id`);
      const club = clubRes.data?.[0];
      if (!club) return err("Club not found", 404);
      if (!club.admin_email) return err("This club doesn't have an admin contact on file yet", 400);
      const RESEND_API_KEY = env.RESEND_API_KEY;
      if (!RESEND_API_KEY) return err("Email not configured", 500);
      const dues = ((team && team.dues_cents) || 0) / 100;
      const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
        body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;margin:0;padding:0;background:#F4F7F6;}
      </style></head><body style="margin:0;padding:0;background:#F4F7F6;">
      <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;"><tr><td align="center" style="padding:32px 16px;">
      <table cellpadding="0" cellspacing="0" width="520" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
        <tr><td style="background:#004643;padding:18px 28px;">
          <span style="font-size:20px;font-weight:800;color:#fff;">Play</span><span style="font-size:20px;font-weight:800;color:#5BA888;">Fund</span>
          <span style="float:right;font-size:12px;color:rgba(255,255,255,0.6);">${escHtml(club.name)}</span>
        </td></tr>
        <tr><td style="padding:28px;">
          <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#5BA888;">Family wants to pay directly</p>
          <h2 style="margin:0 0 12px;font-size:22px;font-weight:800;color:#004643;">${escHtml(athlete.name)}'s family would like to arrange payment with you</h2>
          <p style="margin:0 0 20px;font-size:15px;color:#6B7280;line-height:1.6;">
            Their installment plan through Klarna couldn't be approved, and they've asked to set up a payment plan directly with ${escHtml(club.name)} instead of paying online through PlayFund.
          </p>
          <table cellpadding="0" cellspacing="0" width="100%" style="background:#F4F7F6;border-radius:10px;margin-bottom:20px;">
            <tr><td style="padding:16px;">
              <table cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td style="font-size:13px;color:#6B7280;">Athlete</td>
                  <td align="right" style="font-size:13px;font-weight:700;color:#004643;">${escHtml(athlete.name)}</td>
                </tr>
                ${team ? `<tr><td style="font-size:13px;color:#6B7280;padding-top:6px;">Team</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${escHtml(team.name)}</td></tr>` : ""}
                <tr>
                  <td style="font-size:13px;color:#6B7280;padding-top:6px;">Season dues</td>
                  <td align="right" style="font-size:16px;font-weight:800;color:#004643;padding-top:6px;">$${dues.toLocaleString()}</td>
                </tr>
                ${athlete.parent_email ? `<tr><td style="font-size:13px;color:#6B7280;padding-top:6px;">Parent email</td><td align="right" style="font-size:13px;font-weight:700;color:#004643;padding-top:6px;">${escHtml(athlete.parent_email)}</td></tr>` : ""}
              </table>
            </td></tr>
          </table>
          <p style="margin:0;font-size:12px;color:#9CA3AF;text-align:center;">
            You can reply directly to this email to reach the family.
          </p>
        </td></tr>
      </table>
      </td></tr></table>
      </body></html>`;
      try {
        const res = await resendSend(env, {
          method: "POST",
          headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "PlayFund <admin@playfundai.com>",
            to: [club.admin_email],
            reply_to: athlete.parent_email || void 0,
            subject: `${athlete.name}'s family wants to arrange payment directly`,
            html
          })
        });
        if (!res.ok) return err("Failed to send notification: " + res.error, 500);
      } catch (e) {
        return err("Failed to send notification", 500);
      }
      return json({ success: true });
    }
    // The signed links for an athlete's plan: pay the next unpaid payment,
    // or change the card. Only for the parent signed in to the account the
    // athlete is saved on. Knowing an athlete's id is not enough, because
    // the card saved through these links is the one later payments charge.
    if (method === "GET" && path.startsWith("/athlete/") && path.endsWith("/plan-links") && path.split("/").length === 4) {
      const athleteId = path.split("/")[2];
      if (!PLAN_ID_RE.test(athleteId || "")) return err("Athlete ID required");
      const token = (request.headers.get("Authorization") || "").replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const userRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!userRes.ok) return err("Invalid token", 401);
      const userData = await userRes.json();
      const ownRes = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,parent_user_id`);
      const own = ownRes.data?.[0];
      if (!own) return err("Athlete not found", 404);
      if (!userData.id || own.parent_user_id !== userData.id) return err("Forbidden", 403);
      let loaded = null;
      try {
        const planRes = await supabase(env, "GET", `/payment_plans?athlete_id=eq.${athleteId}&status=in.(active,paused)&select=id&order=created_at.desc&limit=1`);
        const planRow = planRes.ok && Array.isArray(planRes.data) ? planRes.data[0] : null;
        loaded = planRow ? await loadPlan(env, planRow.id) : null;
      } catch (e) {
        loaded = null;
      }
      if (!loaded) return err("There is no payment plan open for this athlete.", 404);
      const next = loaded.installments.slice().sort(byNumber).find((i) => i.status !== "paid");
      return json({
        pay_url: next ? await planPayLink(env, loaded.plan, next.number) : null,
        pay_number: next ? next.number : null,
        card_url: await planCardLink(env, loaded.plan)
      });
    }
    // Start the four-payment plan for an athlete. Off unless staff have
    // switched it on for the club.
    if (method === "POST" && path.startsWith("/athlete/") && path.endsWith("/plan") && path.split("/").length === 4) {
      return startPlan(request, env, path.split("/")[2]);
    }
    // One payment for several athletes of one family at one club.
    if (method === "POST" && path === "/checkout/combined") {
      return startCombinedCheckout(request, env);
    }
    if (method === "POST" && path.startsWith("/athlete/") && path.endsWith("/checkout")) {
      const athleteId = path.split("/")[2];
      if (!athleteId) return err("Athlete ID required");
      let body;
      try {
        body = await request.json();
      } catch {
        return err("Invalid JSON");
      }
      // payment_choice is what the page sends: "bank", "card" or "klarna".
      // payment_type ("full" / "bnpl") is the older name for two of them and
      // can still arrive from a page loaded before this change or an older
      // payment link.
      const paymentChoice = body.payment_choice || { full: "card", bnpl: "klarna" }[body.payment_type];
      if (!PAYMENT_CHOICES.includes(paymentChoice)) return err("payment_choice must be 'bank', 'card' or 'klarna'");
      const athleteRes = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,name,team_id,club_id,approval_status,payment_status,bank_pending_at`);
      const athlete = athleteRes.data?.[0];
      if (!athlete) return err("Athlete not found", 404);
      if (athlete.approval_status === "pending") return err("This athlete is still waiting on the club to confirm they're on the roster before you can pay.", 403);
      if (athlete.payment_status === PAID_OUTSIDE) return json({ error: PAID_OUTSIDE_MESSAGE, reason: "paid_outside" }, 409);
      if (bankClearing(athlete)) return json({ error: BANK_PENDING_MESSAGE, reason: "bank_pending" }, 409);
      // An athlete on a four-payment plan pays through the plan. A second
      // payment for the whole amount here would be on top of it.
      if ((athlete.payment_status === "plan_active" || athlete.payment_status === "plan_paused") && await athleteHasRunningPlan(env, athleteId)) {
        return json({
          error: "This registration is on a payment plan. Use the links in your plan emails to make a payment, or contact admin@playfundai.com to change how you pay.",
          reason: "plan_running"
        }, 409);
      }
      const teamRes = await supabase(env, "GET", `/teams?id=eq.${athlete.team_id}&select=id,name,dues_cents`);
      const team = teamRes.data?.[0];
      if (!team) return err("Team not found", 404);
      const clubRes = await supabase(env, "GET", `/clubs?id=eq.${athlete.club_id}&select=id,name,code,stripe_account_id,fee_bps,fee_agreed_at`);
      const club = clubRes.data?.[0];
      if (!club) return err("Club not found", 404);
      if (!club.stripe_account_id) return err("This club hasn't connected Stripe yet", 400);
      // No money moves until PlayFund has actually set this club's rate.
      // Without this, a club transacts at DEFAULT_FEE_BPS -- a rate nobody
      // agreed to and the club was never shown. This is deliberately checked
      // server-side at the point of charging, not just hidden in the UI.
      if (!club.fee_agreed_at) {
        return err("This club isn't set up to take payments yet. PlayFund is finalizing their account, and nothing has been charged. Please check back shortly or contact your club.", 409);
      }
      const duesCents = team.dues_cents;
      if (!duesCents) return err("Team has no dues configured", 400);
      // The fee depends on how the parent pays (see fees.js). Card and bank
      // are the same for every club. Klarna is the club's own agreed rate,
      // and KLARNA_PERCENT only when a club has none on record.
      const klarnaBps = club.fee_bps != null ? club.fee_bps : Math.round(KLARNA_PERCENT * 1e4);
      if (paymentChoice === "klarna") {
        // Refused here rather than left to the processor, so the parent gets
        // the same answer whether or not the page hid the choice.
        if (duesCents > KLARNA_MAX_AMOUNT_CENTS) {
          return json({
            error: "Installments aren't available for this amount. You can still pay in full, or ask your club about their own payment plan.",
            reason: "bnpl_unavailable"
          }, 409);
        }
        // Checked again here, not just when the rate is set: clubs agreed
        // before the floor existed still carry those rates, and this is the
        // only place money actually moves. Deliberately does not block when
        // MIN_FEE_BPS is absent -- a missing var should not take every club's
        // checkout down, and the PATCH guard above already covers every newly
        // agreed rate. Klarna only: the floor is break-even against Klarna's
        // cost, and the club's rate no longer sets the card or bank fee.
        const minFeeBpsAtCharge = parseInt(env.MIN_FEE_BPS, 10);
        if (Number.isInteger(minFeeBpsAtCharge) && klarnaBps < minFeeBpsAtCharge) {
          console.error(`Blocked checkout: club ${club.code} has fee_bps ${klarnaBps}, below floor ${minFeeBpsAtCharge}`);
          return err("This club isn't set up to take payments yet. PlayFund is finalizing their account, and nothing has been charged. Please check back shortly or contact your club.", 409);
        }
      }
      const applicationFeeAmount = applicationFeeCents(duesCents, paymentChoice, { klarnaPercent: klarnaBps / 1e4 });
      const APP_URL = env.APP_URL || "https://www.playfundai.com/app/";
      // Each choice gets its own session, limited to one payment method, with
      // the fee for that method. The choices must never leak into each other,
      // or a parent could pay one way at another way's fee. Naively restricting
      // payment_method_types isn't enough on its own: Stripe Link recognizes a
      // returning customer and will still offer their previously-saved Klarna
      // instrument on a "pay in full" session, since Link treats saved BNPL
      // methods as part of its own wallet rather than something gated by the
      // merchant's per-session type list. A dedicated Payment Method
      // Configuration with Link (and every BNPL method) turned off is the only
      // thing that actually blocks it — see PAY_IN_FULL_PMC_ID below.
      const sessionParams = {
        mode: "payment",
        ui_mode: "embedded_page",
        line_items: [{
          price_data: {
            currency: "usd",
            product_data: { name: `${team.name} season dues for ${athlete.name}` },
            unit_amount: duesCents
          },
          quantity: 1
        }],
        payment_intent_data: {
          application_fee_amount: applicationFeeAmount,
          transfer_data: { destination: club.stripe_account_id },
          // The choice and the fee ride along on the payment itself. Our
          // payments table has no column for the fee, so this is the record.
          metadata: {
            athlete_id: athleteId,
            payment_choice: paymentChoice,
            application_fee_cents: applicationFeeAmount,
            // Which cash back terms were on offer when this was paid.
            cashback_offer: CASHBACK_OFFER_VERSION
          }
        },
        metadata: { athlete_id: athleteId, payment_choice: paymentChoice },
        return_url: `${APP_URL}?checkout=return&athlete=${athleteId}&session_id={CHECKOUT_SESSION_ID}`
      };
      if (paymentChoice === "card") {
        // Deliberately fail rather than fall back. Omitting the configuration
        // makes Stripe apply the account default, which re-admits Link and the
        // BNPL methods — so a missing value would silently offer Klarna on a
        // card session, the exact thing this PMC exists to prevent.
        if (!env.PAY_IN_FULL_PMC_ID) {
          return err("Card payment is not configured for this environment (PAY_IN_FULL_PMC_ID unset).", 500);
        }
        sessionParams.payment_method_configuration = env.PAY_IN_FULL_PMC_ID;
        // Bank has its own session and its own, lower fee. Whether or not the
        // configuration has bank switched on, it must not show up here.
        sessionParams.excluded_payment_method_types = [STRIPE_METHOD_FOR_CHOICE.bank];
      } else {
        sessionParams.payment_method_types = [STRIPE_METHOD_FOR_CHOICE[paymentChoice]];
      }
      const sessionRes = await stripe(env, "POST", "/checkout/sessions", sessionParams);
      if (!sessionRes.ok) {
        // Stripe's error envelope goes to the logs and nowhere else. This used
        // to be returned verbatim as `error`, and the app writes `error`
        // straight into the page — so a parent on a screen titled "Set up
        // installments" was shown a dump of Stripe's internal error object.
        const se = sessionRes.data && sessionRes.data.error || {};
        console.error(
          `Checkout session failed: athlete=${athleteId} club=${club.code} ` +
          `choice=${paymentChoice} amount_cents=${duesCents} fee_cents=${applicationFeeAmount} http=${sessionRes.status} ` +
          `stripe_type=${se.type} stripe_code=${se.code} param=${se.param} msg=${se.message}`
        );
        // invalid_request_error means the request as built cannot succeed, so
        // "try again" would be a lie. For an installment session that is where
        // a Klarna cap shows up: Stripe refuses to create it at all and the
        // parent never reaches Klarna, so this never becomes a credit decision.
        // Say what is available instead, and hand the app a machine-readable
        // reason rather than making it match on our prose.
        if (paymentChoice === "klarna" && se.type === "invalid_request_error") {
          return json({
            error: "Installments aren't available for this amount. You can still pay in full, or ask your club about their own payment plan.",
            reason: "bnpl_unavailable"
          }, 409);
        }
        // Same reasoning for bank: a request Stripe will not accept as built
        // (bank payments not switched on for the account, say) will not start
        // working on a second try, so point at what does work.
        if (paymentChoice === "bank" && se.type === "invalid_request_error") {
          return json({
            error: "Paying by bank isn't available right now. Nothing has been charged. You can still pay by card.",
            reason: "bank_unavailable"
          }, 409);
        }
        return err("We couldn't start checkout just now. Nothing has been charged. Please try again in a moment.", 502);
      }
      return json({ client_secret: sessionRes.data.client_secret, checkout_session: sessionRes.data.id });
    }
    // The email a parent typed at Stripe checkout, for prefilling the
    // "Save your account" screen straight afterwards.
    //
    // Scoped to the checkout session rather than the athlete: an athlete UUID
    // travels in payment links, so returning a parent's address for one would
    // hand out PII to anyone holding a link. A session id is only known to
    // whoever just completed that checkout, and it is verified here to belong
    // to the athlete being asked about.
    if (method === "GET" && path === "/checkout/session-email") {
      const sessionId = url.searchParams.get("session_id");
      const athleteId = url.searchParams.get("athlete");
      if (!sessionId || !athleteId) return err("session_id and athlete are required");
      if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return err("Invalid session_id");
      const sessionRes = await stripe(env, "GET", `/checkout/sessions/${sessionId}`);
      if (!sessionRes.ok) return err("Session not found", 404);
      const session = sessionRes.data;
      if (!sessionCoversAthlete(session.metadata, athleteId)) return err("Forbidden", 403);
      if (session.payment_status !== "paid") return json({ email: null });
      return json({ email: session.customer_details?.email || session.customer_email || null });
    }
    // Whether a checkout the parent was sent away for (Klarna) was finished
    // or abandoned. The page comes back to one return address either way, so
    // this is how it tells "walked away or was turned down" (session still
    // open, back to the payment choices) from "paid, confirmation still on
    // its way" (session complete, wait). Scoped to the session and checked
    // against the athlete for the same reason as session-email above. Nothing
    // about the payer is returned.
    if (method === "GET" && path === "/checkout/session-status") {
      const sessionId = url.searchParams.get("session_id");
      const athleteId = url.searchParams.get("athlete");
      if (!sessionId || !athleteId) return err("session_id and athlete are required");
      if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return err("Invalid session_id");
      const sessionRes = await stripe(env, "GET", `/checkout/sessions/${sessionId}`);
      if (!sessionRes.ok) return err("Session not found", 404);
      const session = sessionRes.data;
      if (!sessionCoversAthlete(session.metadata, athleteId)) return err("Forbidden", 403);
      // Finished with the money still on its way is a bank payment. Recorded
      // here, from what the processor says, so it is known even if the
      // processor's own report of it is not delivered.
      if (session.status === "complete" && session.payment_status === "unpaid") {
        const covered = combinedEntries(session.metadata);
        for (const id of covered ? covered.map((e) => e.athlete_id) : [athleteId]) await markBankPending(env, id);
      }
      return json({ status: session.status || null, payment_status: session.payment_status || null });
    }
    if (method === "GET" && path === "/athletes/status") {
      const idsParam = url.searchParams.get("ids") || "";
      const ids = idsParam.split(",").map((s) => s.trim()).filter(Boolean);
      if (!ids.length) return json({ statuses: [] });
      const statusRes = await supabase(
        env,
        "GET",
        `/athletes?id=in.(${ids.join(",")})&select=id,payment_status,approval_status,bank_pending_at`
      );
      return json({ statuses: (statusRes.data || []).map(({ bank_pending_at, ...a }) => ({ ...a, bank_pending_at: bankClearing({ ...a, bank_pending_at }) ? bank_pending_at : null })) });
    }
    if (method === "GET" && path.startsWith("/athlete/")) {
      const athleteId = path.split("/")[2];
      if (!athleteId) return err("Athlete ID required");
      const athleteRes = await supabase(
        env,
        "GET",
        `/athletes?id=eq.${athleteId}&select=id,name,payment_status,payment_method,approval_status,enrolled_at,team_id,club_id,parent_email,bank_pending_at`
      );
      if (!athleteRes.data?.length) return err("Athlete not found", 404);
      if (!bankClearing(athleteRes.data[0])) athleteRes.data[0].bank_pending_at = null;
      // The parent's address stays here. The page is told only whether
      // there is one, so it knows whether to ask for it.
      const { parent_email: parentEmailOnRecord, ...athlete } = athleteRes.data[0];
      const hasParentEmail = typeof parentEmailOnRecord === "string" && parentEmailOnRecord.trim() !== "";
      const paymentsRes = await supabase(
        env,
        "GET",
        `/payments?athlete_id=eq.${athleteId}&select=id,created_at,amount_cents,status,payment_method,installment_number,stripe_payment_intent&order=created_at.asc`
      );
      const payments = (paymentsRes.data || []).map((p) => ({
        ...p,
        amount: p.amount_cents / 100
      }));
      const teamRes = await supabase(
        env,
        "GET",
        `/teams?id=eq.${athlete.team_id}&select=name,dues_cents`
      );
      const team = teamRes.data?.[0] || {};
      // What the rest of this athlete's family has already paid at the club,
      // so the page holds a second child to the family cash back cap on any
      // device. Only the total leaves here: no email, no sibling's name.
      let familyPaidElsewhere = 0;
      if (familyCashbackOffer() && athlete.club_id) {
        const familyRes = await supabase(env, "GET", `/athletes?select=id,parent_email&club_id=eq.${athlete.club_id}`);
        const clubAthletes = familyRes.data || [];
        const self = clubAthletes.find((a) => a.id === athlete.id);
        const others = self && self.parent_email ? clubAthletes.filter((a) => a.id !== athlete.id && a.parent_email) : [];
        if (others.length) {
          const othersPaid = await supabase(
            env,
            "GET",
            `/payments?select=amount_cents,status,athlete_id&athlete_id=in.(${others.map((a) => a.id).join(",")})&status=eq.succeeded`
          );
          familyPaidElsewhere = familyPaidElsewhereCents(self, others, othersPaid.data || []);
        }
      }
      // The athlete's four-payment plan, when one is running or has just
      // finished: its status and its payments. Nothing of the processor's
      // leaves here.
      let planView = null;
      const planRunning = athlete.payment_status === "plan_active" || athlete.payment_status === "plan_paused";
      if (planRunning || athlete.payment_status === "paid_full") {
        try {
          const planRes = await supabase(env, "GET", `/payment_plans?athlete_id=eq.${athleteId}&status=in.(${planRunning ? "active,paused" : "complete"})&select=id,status,total_cents,terms_version&order=created_at.desc&limit=1`);
          const planRow = planRes.ok && Array.isArray(planRes.data) ? planRes.data[0] : null;
          if (planRow) {
            const instRes = await supabase(env, "GET", `/plan_installments?plan_id=eq.${planRow.id}&select=number,amount_cents,due_date,status&order=number.asc`);
            if (instRes.ok && Array.isArray(instRes.data)) planView = planForPage(planRow, instRes.data);
          }
        } catch (e) {
          planView = null;
        }
      }
      return json({
        athlete: {
          ...athlete,
          team_name: team.name,
          dues: (team.dues_cents || 0) / 100,
          has_parent_email: hasParentEmail,
          family_paid_elsewhere_cents: familyPaidElsewhere
        },
        payments,
        ...(planView ? { plan: planView } : {})
      });
    }
    if (method === "POST" && path.startsWith("/athlete/") && path.endsWith("/approve")) {
      const athleteId = path.split("/")[2];
      if (!athleteId) return err("Athlete ID required");
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!callerRes.ok) return err("Invalid token", 401);
      const callerData = await callerRes.json();
      const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id,team_id`);
      const callerProfile = callerProfileRes.data?.[0];
      if (!callerProfile) return err("Forbidden", 403);
      const athleteRes = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,name,parent_email,club_id,team_id`);
      const athlete = athleteRes.data?.[0];
      if (!athlete) return err("Athlete not found", 404);
      const isAllowed = callerProfile.role === "playfund_admin" || callerProfile.role === "club_admin" && callerProfile.club_id === athlete.club_id || callerProfile.role === "team_admin" && callerProfile.team_id === athlete.team_id;
      if (!isAllowed) return err("Forbidden", 403);
      const updateRes = await supabase(env, "PATCH", `/athletes?id=eq.${athleteId}`, { approval_status: "approved" });
      if (!updateRes.ok) return err("Failed to approve athlete: " + JSON.stringify(updateRes.data), 500);
      const [clubForEmailRes, teamForEmailRes] = await Promise.all([
        supabase(env, "GET", `/clubs?id=eq.${athlete.club_id}&select=id,name,code,fee_agreed_at,stripe_account_id`),
        supabase(env, "GET", `/teams?id=eq.${athlete.team_id}&select=id,name,dues_cents,fees`)
      ]);
      const clubForEmail = clubForEmailRes.data?.[0];
      const teamForEmail = teamForEmailRes.data?.[0];
      // Approving is not the same as being able to collect. Hold the "you can
      // pay now" email until the club is chargeable, rather than sending a
      // link that dead-ends at checkout.
      const approveCanAccept = await clubCanAcceptPayments(env, clubForEmail);
      if (clubForEmail && teamForEmail && approveCanAccept) {
        await sendApprovalEmail(env, clubForEmail, teamForEmail, athlete);
      }
      return json({ success: true, payment_invite_sent: !!approveCanAccept, club_can_accept_payments: !!approveCanAccept });
    }
    // The club marks an athlete as paid outside PlayFund, or takes the mark
    // back. Only an athlete who is awaiting payment can be marked, so a
    // payment made here is never written over, and only a marked athlete can
    // be unmarked. Each change is made only if the athlete is still in the
    // state it was read in, then read back.
    if (method === "POST" && path.startsWith("/athlete/") && path.endsWith("/paid-outside") && path.split("/").length === 4) {
      const athleteId = path.split("/")[2];
      if (!athleteId) return err("Athlete ID required");
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!callerRes.ok) return err("Invalid token", 401);
      const callerData = await callerRes.json();
      const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id,team_id`);
      const callerProfile = callerProfileRes.data?.[0];
      if (!callerProfile) return err("Forbidden", 403);
      let body;
      try {
        body = await request.json();
      } catch {
        body = null;
      }
      if (!body || typeof body.paid !== "boolean") return err("paid must be true or false");
      const athleteRes = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,club_id,team_id,approval_status,payment_status`);
      const athlete = athleteRes.data?.[0];
      if (!athlete) return err("Athlete not found", 404);
      const isAllowed = callerProfile.role === "playfund_admin" || callerProfile.role === "club_admin" && callerProfile.club_id === athlete.club_id || callerProfile.role === "team_admin" && callerProfile.team_id === athlete.team_id;
      if (!isAllowed) return err("Forbidden", 403);
      const status = athlete.payment_status || "unpaid";
      const changedMeanwhile = () => json({ error: "This athlete's payment changed while you were doing that. Reload the roster and look again.", reason: "changed" }, 409);
      if (body.paid) {
        if (athlete.approval_status === "pending") return json({ error: "Approve this athlete before marking them as paid.", reason: "pending_approval" }, 409);
        if (status === PAID_OUTSIDE) return json({ success: true, payment_status: PAID_OUTSIDE });
        if (status !== "unpaid" && status !== "plan_cancelled") {
          return json({ error: "This athlete has paid, or is paying, through PlayFund, so they can't be marked as paid outside it.", reason: "not_unpaid" }, 409);
        }
        const paidMethod = PAID_OUTSIDE_METHODS.includes(body.method) ? body.method : "other";
        const marked = await supabase(env, "PATCH", `/athletes?id=eq.${athleteId}&or=(payment_status.eq.unpaid,payment_status.is.null,payment_status.eq.plan_cancelled)`, {
          payment_status: PAID_OUTSIDE,
          paid_outside_method: paidMethod,
          paid_outside_at: (/* @__PURE__ */ new Date()).toISOString()
        });
        if (!marked.ok) {
          console.error(`Mark as paid outside failed: athlete=${athleteId} http=${marked.status} ${JSON.stringify(marked.data)}`);
          return json({ error: "Marking a payment made outside PlayFund isn't available yet. Contact admin@playfundai.com.", reason: "unavailable" }, 503);
        }
        const after = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,payment_status`);
        if (after.data?.[0]?.payment_status !== PAID_OUTSIDE) return changedMeanwhile();
        return json({ success: true, payment_status: PAID_OUTSIDE, method: paidMethod });
      }
      if (status === "unpaid") return json({ success: true, payment_status: "unpaid" });
      if (status !== PAID_OUTSIDE) {
        return json({ error: "This athlete isn't marked as paid outside PlayFund.", reason: "not_marked" }, 409);
      }
      const unmarked = await supabase(env, "PATCH", `/athletes?id=eq.${athleteId}&payment_status=eq.${PAID_OUTSIDE}`, {
        payment_status: "unpaid",
        paid_outside_method: null,
        paid_outside_at: null
      });
      if (!unmarked.ok) {
        console.error(`Unmark paid outside failed: athlete=${athleteId} http=${unmarked.status} ${JSON.stringify(unmarked.data)}`);
        return err("The mark could not be taken back. Try again.", 502);
      }
      const after = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,payment_status`);
      if ((after.data?.[0]?.payment_status || "unpaid") !== "unpaid") return changedMeanwhile();
      return json({ success: true, payment_status: "unpaid" });
    }
    if (method === "DELETE" && path.startsWith("/athlete/")) {
      const athleteId = path.split("/")[2];
      if (!athleteId) return err("Athlete ID required");
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) return err("Authorization required", 401);
      const callerRes = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { "apikey": env.SUPABASE_ANON_KEY, "Authorization": `Bearer ${token}` }
      });
      if (!callerRes.ok) return err("Invalid token", 401);
      const callerData = await callerRes.json();
      const callerProfileRes = await supabase(env, "GET", `/user_profiles?id=eq.${callerData.id}&select=role,club_id,team_id`);
      const callerProfile = callerProfileRes.data?.[0];
      if (!callerProfile) return err("Forbidden", 403);
      const athleteRes = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,club_id,team_id`);
      const athlete = athleteRes.data?.[0];
      if (!athlete) return err("Athlete not found", 404);
      const isAllowed = callerProfile.role === "playfund_admin" || callerProfile.role === "club_admin" && callerProfile.club_id === athlete.club_id || callerProfile.role === "team_admin" && callerProfile.team_id === athlete.team_id;
      if (!isAllowed) return err("Forbidden", 403);
      // A four-payment plan with money paid on it keeps its athlete. A plan
      // that was started and never paid for goes with the athlete. When the
      // plan tables cannot be read there are no plans to consider.
      let athletePlans = [];
      try {
        const plansRes = await supabase(env, "GET", `/payment_plans?athlete_id=eq.${athleteId}&select=id,status`);
        if (plansRes.ok && Array.isArray(plansRes.data)) athletePlans = plansRes.data;
      } catch (e) {
        athletePlans = [];
      }
      if (athletePlans.length) {
        const parts = await selectIn(env, "plan_installments", "plan_id", athletePlans.map((p) => p.id), "id,plan_id,number,status,checkout_session");
        if (!parts) return err("The athlete's payment plan could not be read, so the athlete was not removed.", 502);
        if (parts.some((i) => i.status === "paid") || athletePlans.some((p) => ["active", "paused", "complete"].includes(p.status))) {
          return json({
            error: "This athlete has a payment plan with payments made on it, so they can't be removed here. Contact admin@playfundai.com.",
            reason: "plan_has_payments"
          }, 409);
        }
        for (const p of athletePlans.filter((x) => x.status === "pending")) {
          const done = await cancelPlan(env, p, parts);
          if (done.ok) continue;
          // A checkout page for the plan was just paid, or the processor
          // could not say. Removing the athlete now would leave a payment
          // with nothing to record it against.
          if (done.reason === "paid" || done.reason === "unknown") {
            return json({
              error: done.reason === "paid"
                ? "A payment was just made on this athlete's payment plan, so they can't be removed here. Contact admin@playfundai.com."
                : "We couldn't confirm that no payment is being made on this athlete's payment plan right now, so they were not removed. Try again in a few minutes.",
              reason: done.reason === "paid" ? "plan_has_payments" : "plan_checkout_open"
            }, 409);
          }
          return err("The athlete's payment plan could not be cancelled, so the athlete was not removed.", 502);
        }
        const plansGone = await supabase(env, "DELETE", `/payment_plans?athlete_id=eq.${athleteId}&status=eq.cancelled`);
        if (!plansGone.ok) return err("The athlete's payment plan could not be removed, so the athlete was not removed.", 502);
      }
      const deleteRes = await supabase(env, "DELETE", `/athletes?id=eq.${athleteId}`);
      if (!deleteRes.ok) return err("Failed to remove athlete: " + JSON.stringify(deleteRes.data), 500);
      return json({ success: true });
    }
    if (method === "POST" && path === "/webhook/stripe") {
      const rawBody = await request.text();
      const sig = request.headers.get("stripe-signature");
      // Stripe's event destinations are scoped: one destination carries either
      // "Your account" events or "Connected accounts" events, never both, and
      // each has its own signing secret. We need both scopes -- the
      // payment_intent events fire on the platform (destination charges create
      // the PaymentIntent there), while v1 account.updated is delivered only to
      // a Connected accounts destination. So there are two destinations and two
      // secrets, and an event has to verify against either.
      //
      // A missing STRIPE_WEBHOOK_SECRET_CONNECT is not an error: until that
      // second destination exists, every event arrives from the first.
      let valid = await verifyStripeSignature(rawBody, sig, env.STRIPE_WEBHOOK_SECRET);
      if (!valid && env.STRIPE_WEBHOOK_SECRET_CONNECT) {
        valid = await verifyStripeSignature(rawBody, sig, env.STRIPE_WEBHOOK_SECRET_CONNECT);
      }
      if (!valid) return err("Invalid Stripe signature", 401);
      const event = JSON.parse(rawBody);
      const eventId = event.id;
      const eventType = event.type;
      const metadata = event.data?.object?.metadata || {};
      if (eventType === "account.updated") {
        const acct = event.data?.object || {};
        if (acct.charges_enabled && acct.id) {
          const clubRes = await supabase(
            env,
            "GET",
            `/clubs?stripe_account_id=eq.${acct.id}&select=id,name,code,city,state,fee_agreed_at`
          );
          const club = clubRes.data?.[0];
          if (club) await alertIfClubAwaitingFee(env, club);
        }
        return json({ received: true });
      }
      // A refund made at the processor. The charge says how much of it has
      // been refunded in all, so the same event twice writes the same
      // number. A refund carries no athlete, so it is handled before the
      // check below. Nothing here moves money or changes whether the
      // athlete counts as registered: the club's roster is shown the fact.
      if (eventType === "charge.refunded") {
        const charge = event.data?.object || {};
        const intent = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
        const refunded = charge.amount_refunded;
        if (/^pi_[A-Za-z0-9_]+$/.test(intent || "") && Number.isInteger(refunded) && refunded >= 0) {
          const rowsRes = await supabase(env, "GET", `/payments?stripe_payment_intent=eq.${intent}&status=eq.succeeded&select=id,athlete_id,amount_cents&order=id`);
          if (!rowsRes.ok) return err("The refund could not be recorded", 500);
          const rows = Array.isArray(rowsRes.data) ? rowsRes.data : [];
          if (rows.length > 1) {
            // One payment for several athletes is a row each. The refunded
            // total is shared among the rows in a fixed order, each taking
            // what it holds, so the same total always gives the same split.
            // The event does not say which athlete a part refund was for.
            const shares = spreadAcrossRows(rows, refunded);
            for (const row of rows) {
              const saved = await supabase(env, "PATCH", `/payments?id=eq.${row.id}`, { refunded_cents: shares[row.id] || 0 });
              if (!saved.ok) return err("The refund could not be recorded", 500);
            }
          } else {
            const saved = await supabase(env, "PATCH", `/payments?stripe_payment_intent=eq.${intent}&status=eq.succeeded`, { refunded_cents: refunded });
            // Not recorded: say so, and the processor sends the event again.
            if (!saved.ok) return err("The refund could not be recorded", 500);
          }
        }
        return json({ received: true });
      }
      // A dispute on a plan payment puts the plan's automatic charges on
      // hold and tells staff. A dispute carries no athlete, so it is
      // handled before the check below. The live endpoint receives these
      // two events only once a person has subscribed it to them.
      if (eventType === "charge.dispute.created" || eventType === "charge.dispute.closed") {
        try {
          return json({ received: true, plan_dispute: await recordPlanDispute(env, eventType, event.data?.object) });
        } catch (e) {
          console.error(`Dispute could not be recorded: event=${eventId} ${e && e.message}`);
          return err("The dispute could not be recorded. Send it again.", 500);
        }
      }
      const athleteId = metadata.athlete_id;
      if (!athleteId) {
        console.log("Stripe event missing athlete_id metadata:", eventId);
        return json({ received: true });
      }
      // A parent saved a new card for a plan through the link in an email.
      if (eventType === "setup_intent.succeeded") {
        const si = event.data.object;
        if (metadata.plan_id && PLAN_ID_RE.test(String(metadata.plan_id)) && processorId(si.payment_method) && processorId(si.customer)) {
          // Answered with an error when it could not be saved, so the
          // processor sends it again.
          if (!(await savePlanCard(env, metadata.plan_id, si.customer, si.payment_method))) {
            return err("The card could not be saved. Send this again.", 500);
          }
        }
        return json({ received: true });
      }
      // A payment on the four-payment plan carries the plan and the number
      // of the payment it is for.
      const planNumber = planInstallmentNumber(metadata);
      if (eventType === "payment_intent.succeeded" && planNumber) {
        return planPaymentSucceeded(env, event.data.object, metadata, eventId);
      }
      // One payment that covers several athletes: a row for each of them.
      if (eventType === "payment_intent.succeeded" && combinedEntries(metadata)) {
        return combinedPaymentSucceeded(env, event.data.object, metadata, eventId);
      }
      // A bank payment the parent has submitted and the bank has not yet
      // settled. Plan payments keep their own record of this.
      if (eventType === "payment_intent.processing") {
        if (!planNumber) {
          const entries = combinedEntries(metadata);
          for (const id of entries ? entries.map((e) => e.athlete_id) : [athleteId]) await markBankPending(env, id);
        }
        return json({ received: true });
      }
      if (eventType === "payment_intent.succeeded") {
        const pi = event.data.object;
        const amountCents = pi.amount_received;
        const paymentMethod = pi.payment_method_types?.[0] || "card";
        const existing = await supabase(
          env,
          "GET",
          `/payments?stripe_event_id=eq.${eventId}&select=id`
        );
        if (existing.data?.length) {
          return json({ received: true, duplicate: true });
        }
        const added = await supabase(env, "POST", "/payments", {
          athlete_id: athleteId,
          stripe_payment_intent: pi.id,
          stripe_event_id: eventId,
          amount_cents: amountCents,
          status: "succeeded",
          payment_method: paymentMethod,
          notes: `Stripe event ${eventId}`
        });
        // Refused as a second row for this payment: another report of it
        // is recording it this moment, and does the rest.
        if (uniqueRefusal(added)) {
          return json({ received: true, duplicate: true });
        }
        const athleteRes = await supabase(
          env,
          "GET",
          `/athletes?id=eq.${athleteId}&select=name,team_id,club_id,payment_status,parent_email`
        );
        const athlete = athleteRes.data?.[0];
        if (!athlete) return json({ received: true });
        // The address the parent actually typed at checkout. Backfill it when
        // the athlete has none -- an athlete added without a parent email is
        // invisible to every email path (receipts, reminders, payment links),
        // and this is the one moment we learn a working one. Never overwrite
        // an address a club or parent already gave.
        const checkoutEmail = pi.receipt_email || pi.charges?.data?.[0]?.billing_details?.email || null;
        if (checkoutEmail && !athlete.parent_email) {
          await supabase(env, "PATCH", `/athletes?id=eq.${athleteId}`, { parent_email: checkoutEmail });
          athlete.parent_email = checkoutEmail;
        }
        const teamRes = await supabase(
          env,
          "GET",
          `/teams?id=eq.${athlete.team_id}&select=dues_cents`
        );
        const duesCents = teamRes.data?.[0]?.dues_cents || 0;
        const totalPaidRes = await supabase(
          env,
          "GET",
          `/payments?athlete_id=eq.${athleteId}&status=eq.succeeded&select=amount_cents`
        );
        const totalPaid = (totalPaidRes.data || []).reduce((sum, p) => sum + p.amount_cents, 0);
        // Klarna is the only installment provider, so only a Klarna payment
        // is ever "bnpl_complete". A card or bank payment that covers less
        // than the dues is still recorded as "bnpl_active" as it always
        // was, except that it does not overwrite the status of an athlete
        // who is on a four-payment plan.
        const onPlan = athlete.payment_status === "plan_active" || athlete.payment_status === "plan_paused";
        let newStatus = "bnpl_active";
        if (paymentMethod === "klarna") {
          newStatus = totalPaid >= duesCents ? "bnpl_complete" : "bnpl_active";
        } else {
          newStatus = totalPaid >= duesCents ? "paid_full" : onPlan ? athlete.payment_status : "bnpl_active";
        }
        // An athlete who is paid in full stays paid in full.
        if (athlete.payment_status === "paid_full") newStatus = "paid_full";
        await supabase(
          env,
          "PATCH",
          `/athletes?id=eq.${athleteId}`,
          { payment_status: newStatus, payment_method: paymentMethod, bank_pending_at: null }
        );
        // The registration is now paid, or being paid, outside the plan.
        // Any four-payment plan the athlete has stops here, so nothing more
        // is charged on it.
        if (newStatus !== "plan_active" && newStatus !== "plan_paused") {
          await cancelAthletePlans(env, athleteId);
        }
        const clubRes = await supabase(env, "GET", `/clubs?id=eq.${athlete.club_id}&select=id,name`);
        const club = clubRes.data?.[0];
        if (club) await sendReceiptEmail(env, club, athlete, amountCents, paymentMethod, newStatus, pi.id, new Date(pi.created * 1e3));
      } else if (eventType === "payment_intent.payment_failed") {
        const pi = event.data.object;
        // The processor can deliver an event more than once. Each is
        // recorded once.
        const seen = await supabase(
          env,
          "GET",
          `/payments?stripe_event_id=eq.${eventId}&select=id`
        );
        if (seen.data?.length) {
          return json({ received: true, duplicate: true });
        }
        await supabase(env, "POST", "/payments", {
          athlete_id: athleteId,
          stripe_payment_intent: pi.id,
          stripe_event_id: eventId,
          amount_cents: pi.amount || 0,
          status: "failed",
          payment_method: planNumber ? "card" : pi.payment_method_types?.[0] || "card",
          ...(planNumber ? { installment_number: planNumber } : {}),
          notes: (combinedEntries(metadata) ? `Combined payment for ${metadata.combined} athletes. ` : "") + (pi.last_payment_error?.message || "Payment failed")
        });
        if (planNumber) {
          try {
            await recordPlanChargeFailed(env, pi, metadata);
          } catch (e) {
            console.error(`Failed plan charge could not be recorded: plan=${metadata.plan_id} payment=${planNumber} ${e && e.message}`);
          }
        } else if (combinedEntries(metadata)) {
          // One bank payment for several athletes was turned down: none of
          // them is clearing any more, and the parent is told once.
          const failedIds = combinedEntries(metadata).map((e) => e.athlete_id);
          const failedRes = await supabase(env, "GET", `/athletes?id=in.(${failedIds.join(",")})&select=id,name,club_id,parent_email,payment_status,bank_pending_at`);
          const failedAthletes = Array.isArray(failedRes.data) ? failedRes.data : [];
          const byBank = pi.last_payment_error?.payment_method?.type === "us_bank_account" || failedAthletes.some((a) => a.bank_pending_at);
          if (failedAthletes.length && byBank) {
            for (const a of failedAthletes) await clearBankPending(env, a.id);
            const unpaid = failedAthletes.filter((a) => !a.payment_status || a.payment_status === "unpaid");
            const toTell = unpaid.find((a) => a.parent_email);
            if (toTell) {
              const failedClub = (await supabase(env, "GET", `/clubs?id=eq.${toTell.club_id}&select=id,name,code`)).data?.[0];
              if (failedClub) await sendBankPaymentFailedEmail(env, failedClub, toTell, pi.amount || 0, unpaid.map((a) => a.name));
            }
          }
        } else {
          // A bank payment that was on its way and has now been turned down:
          // the registration is plainly unpaid again, and the parent, who
          // left the payment page days ago, is told.
          const failedRes = await supabase(env, "GET", `/athletes?id=eq.${athleteId}&select=id,name,club_id,parent_email,payment_status,bank_pending_at`);
          const failedAthlete = failedRes.data?.[0];
          const byBank = pi.last_payment_error?.payment_method?.type === "us_bank_account" || !!(failedAthlete && failedAthlete.bank_pending_at);
          if (failedAthlete && byBank) {
            await clearBankPending(env, athleteId);
            if (!failedAthlete.payment_status || failedAthlete.payment_status === "unpaid") {
              const failedClub = (await supabase(env, "GET", `/clubs?id=eq.${failedAthlete.club_id}&select=id,name,code`)).data?.[0];
              if (failedClub) await sendBankPaymentFailedEmail(env, failedClub, failedAthlete, pi.amount || 0);
            }
          }
        }
      }
      return json({ received: true });
    }
    if (method === "POST" && path === "/webhook/resend") {
      const rawBody = await request.text();
      const svixId = request.headers.get("svix-id");
      const svixTimestamp = request.headers.get("svix-timestamp");
      const svixSignature = request.headers.get("svix-signature");
      const valid = await verifyResendSignature(rawBody, svixId, svixTimestamp, svixSignature, env.RESEND_WEBHOOK_SECRET);
      if (!valid) return err("Invalid Resend signature", 401);
      const event = JSON.parse(rawBody);
      const eventType = event.type;
      if (!eventType || !eventType.startsWith("email.")) return json({ received: true });
      const properties = {
        resend_email_id: event.data?.email_id || null,
        subject: event.data?.subject || null,
        // Same labelling as the send, so the digest can group a send and the
        // opens it produced under one row.
        kind: emailKind(event.data?.subject)
      };
      if (eventType === "email.clicked" && event.data?.click?.link) {
        properties.link = event.data.click.link;
      }
      try {
        await supabase(env, "POST", "/events", {
          event_name: "email_" + eventType.slice("email.".length),
          session_id: null,
          athlete_id: null,
          club_id: null,
          properties
        });
      } catch (e) {
      }
      if (eventType === "email.bounced" || eventType === "email.complained") {
        const reason = eventType === "email.bounced" ? "bounced" : "complained";
        const recipients = Array.isArray(event.data?.to) ? event.data.to : [];
        for (const recipient of recipients) {
          await suppressEmail(env, recipient, reason);
        }
      }
      return json({ received: true });
    }
    return err("Not found", 404);
  }
};
export {
  index_default as default
};
//# sourceMappingURL=index.js.map
