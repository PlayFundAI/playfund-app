// What a family has earned in cash back and what a founding club's bonus is,
// what has been sent, and what is left to send.
//
// Nothing here moves money. It works out amounts from payments that have
// already succeeded and from a club's projected dues, so a person can send
// them. Rates live in cashback-config.js.
//
// The Worker's own records do not know about refunds or disputes. The caller
// reads those from the processor and passes them in as `adjustments`:
//
//   { [payment id]: { refunded_cents, disputed, cashback_sent_cents } }
//
// refunded_cents is money refunded for any reason other than cash back. It no
// longer counts as paid. A disputed payment counts for nothing. With no
// adjustments every succeeded payment counts in full, which overstates what
// is owed, so a caller that could not read the processor must say so.
import {
  FAMILY_CASHBACK_PERCENT,
  FAMILY_CASHBACK_CAP_CENTS,
  FOUNDING_CLUB_BONUS_PERCENT,
  FOUNDING_CLUB_BONUS_INSTALLMENT_SHARE,
  FOUNDING_CLUB_BONUS_CAP_CENTS,
  PROJECTED_DUES_MAX_CENTS,
  REFUND_WINDOW_DAYS,
  SEND_BY_MARGIN_DAYS
} from "./cashback-config.js";

function wholeCents(n) {
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function percentOf(cents, fraction) {
  return Math.round(Math.round(cents * fraction * 1e6) / 1e6);
}

// How much of a payment still counts once refunds and disputes are known.
export function countedCents(payment, adjustments) {
  const amount = wholeCents(payment && payment.amount_cents);
  const adj = adjustments && payment ? adjustments[payment.id] : null;
  if (!adj) return amount;
  if (adj.disputed) return 0;
  return Math.max(0, amount - wholeCents(adj.refunded_cents));
}

// Cash back on an amount a family paid. The cap is per family, so pass the
// family's total, not one payment at a time.
export function familyCashbackCents(paidCents) {
  const paid = wholeCents(paidCents);
  if (!paid || !(FAMILY_CASHBACK_PERCENT > 0)) return 0;
  return Math.min(percentOf(paid, FAMILY_CASHBACK_PERCENT), FAMILY_CASHBACK_CAP_CENTS);
}

// What the page needs to describe the family offer, or null when it is off.
export function familyCashbackOffer() {
  if (!(FAMILY_CASHBACK_PERCENT > 0)) return null;
  return {
    percent: Math.round(FAMILY_CASHBACK_PERCENT * 1e4) / 100,
    cap_cents: FAMILY_CASHBACK_CAP_CENTS
  };
}

// A club's projected season dues as they may be stored: a positive whole
// number of cents, no larger than PROJECTED_DUES_MAX_CENTS.
export function validProjectedDuesCents(n) {
  return Number.isInteger(n) && n > 0 && n <= PROJECTED_DUES_MAX_CENTS;
}

// The Founding Club Bonus for a club's projected season dues: a percentage
// of the installment dues projected for its first season, up to the cap.
// Projected installment dues are an assumed share of the projected dues.
//
// With no projection set the amounts are zero and projected_dues_cents is
// null. Returns null when the offer is off.
//
// setCents: an amount PlayFund has set for this one club, in place of the
// worked-out one. It is used only when it is a whole number of cents above
// zero and no larger than the cap. set_by_staff then says so, because the
// percentage no longer describes the amount.
export function validBonusSetCents(n) {
  return Number.isInteger(n) && n > 0 && n <= FOUNDING_CLUB_BONUS_CAP_CENTS;
}
export function foundingClubBonus(projectedDuesCents, setCents) {
  if (!(FOUNDING_CLUB_BONUS_PERCENT > 0)) return null;
  const projected = validProjectedDuesCents(projectedDuesCents) ? projectedDuesCents : null;
  const installment = projected ? percentOf(projected, FOUNDING_CLUB_BONUS_INSTALLMENT_SHARE) : 0;
  if (validBonusSetCents(setCents)) {
    return {
      percent: Math.round(FOUNDING_CLUB_BONUS_PERCENT * 1e4) / 100,
      installment_share_percent: Math.round(FOUNDING_CLUB_BONUS_INSTALLMENT_SHARE * 1e4) / 100,
      cap_cents: FOUNDING_CLUB_BONUS_CAP_CENTS,
      projected_dues_cents: projected,
      projected_installment_cents: installment,
      bonus_cents: setCents,
      set_by_staff: true
    };
  }
  return {
    percent: Math.round(FOUNDING_CLUB_BONUS_PERCENT * 1e4) / 100,
    installment_share_percent: Math.round(FOUNDING_CLUB_BONUS_INSTALLMENT_SHARE * 1e4) / 100,
    cap_cents: FOUNDING_CLUB_BONUS_CAP_CENTS,
    projected_dues_cents: projected,
    projected_installment_cents: installment,
    bonus_cents: Math.min(percentOf(installment, FOUNDING_CLUB_BONUS_PERCENT), FOUNDING_CLUB_BONUS_CAP_CENTS)
  };
}

// The bonus with what the person who sends it needs to know: whether it is
// ready to send, what has been sent and what is left.
//
// It is ready once a projection is set, the club's payouts are connected and
// at least one family payment has succeeded. A payment that was refunded in
// full or is disputed does not count as that first payment.
//
// options.payouts_connected: true when the processor says the club's account
//   can be paid out. Anything else counts as not connected.
// options.payments: the club's payment rows.
// options.adjustments: see the top of this file.
// options.sent_cents: what has already been sent to the club, when known.
export function foundingClubBonusStatus(projectedDuesCents, options = {}) {
  const bonus = foundingClubBonus(projectedDuesCents, options.set_cents);
  if (!bonus) return null;
  const firstPayment = (options.payments || []).some(
    (p) => p && p.status === "succeeded" && countedCents(p, options.adjustments) > 0
  );
  const payoutsConnected = options.payouts_connected === true;
  const result = {
    ...bonus,
    payouts_connected: payoutsConnected,
    first_payment: firstPayment,
    ready: bonus.bonus_cents > 0 && payoutsConnected && firstPayment
  };
  if (Number.isInteger(options.sent_cents)) {
    result.sent_cents = options.sent_cents;
    result.left_cents = Math.max(0, bonus.bonus_cents - options.sent_cents);
  }
  return result;
}

// The last day (YYYY-MM-DD) to send cash back against a payment, so the
// refund still falls inside the processor's window. Null when the payment
// has no date on record.
export function sendByDate(payment) {
  const t = payment && typeof payment.created_at === "string" ? Date.parse(payment.created_at) : NaN;
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  d.setUTCDate(d.getUTCDate() + REFUND_WINDOW_DAYS - SEND_BY_MARGIN_DAYS);
  return d.toISOString().slice(0, 10);
}

// One family is one parent email within a club. An athlete with no parent
// email on record is treated as a family of their own, so two such athletes
// are never merged by accident.
export function familyKey(athlete) {
  const email = athlete && typeof athlete.parent_email === "string"
    ? athlete.parent_email.trim().toLowerCase() : "";
  return email ? `email:${email}` : `athlete:${athlete.id}`;
}

// What the rest of an athlete's family has already paid at the same club:
// the other athletes with the same parent email. The payment page uses it to
// hold a second child to the family cap on any device.
export function familyPaidElsewhereCents(athlete, siblings, payments) {
  if (!athlete) return 0;
  const key = familyKey(athlete);
  const siblingIds = new Set();
  for (const a of siblings || []) {
    if (a && a.id !== athlete.id && familyKey(a) === key) siblingIds.add(a.id);
  }
  let total = 0;
  for (const p of payments || []) {
    if (p && p.status === "succeeded" && siblingIds.has(p.athlete_id)) total += wholeCents(p.amount_cents);
  }
  return total;
}

// Every family's cash back for one club, for the person who sends it.
//
// payments: the club's payment rows. Only succeeded ones count.
// athletes: rows with id, name, team_id, parent_email.
// teams: rows with id, season_start (YYYY-MM-DD or null).
// today: YYYY-MM-DD.
// adjustments: see the top of this file. Optional.
//
// Each family comes back with what it earned, what has been sent, what is
// left, and one payment to send against: the largest one still standing.
// `ready` is true once every team the family paid for has started its season,
// because a registration cancelled before then earns nothing.
// `send_by` is the last day to send against that payment. `send_by_passed`
// says that day has gone. `season_after_send_by` says a season the family
// paid for starts after it, or has no date, so waiting for the season
// would miss the window.
export function familyCashbackList(payments, athletes, teams, today, adjustments) {
  const athleteById = {};
  for (const a of athletes || []) athleteById[a.id] = a;
  const seasonStartByTeam = {};
  for (const t of teams || []) seasonStartByTeam[t.id] = t.season_start || null;

  const families = {};
  for (const p of payments || []) {
    if (!p || p.status !== "succeeded") continue;
    const amount = wholeCents(p.amount_cents);
    const athlete = athleteById[p.athlete_id];
    if (!amount || !athlete) continue;
    const key = familyKey(athlete);
    const family = families[key] || (families[key] = {
      parent_email: athlete.parent_email || null,
      athlete_names: [],
      paid_cents: 0,
      refunded_cents: 0,
      disputed: false,
      sent_cents: 0,
      payments: [],
      season_starts: []
    });
    const adj = (adjustments && adjustments[p.id]) || {};
    const counted = countedCents(p, adjustments);
    if (!family.athlete_names.includes(athlete.name)) family.athlete_names.push(athlete.name);
    family.paid_cents += counted;
    family.refunded_cents += adj.disputed ? 0 : Math.min(amount, wholeCents(adj.refunded_cents));
    if (adj.disputed) family.disputed = true;
    family.sent_cents += wholeCents(adj.cashback_sent_cents);
    family.payments.push({ row: p, counted });
    family.season_starts.push(seasonStartByTeam[athlete.team_id] || null);
  }

  return Object.values(families).map((f) => {
    const largest = f.payments.reduce((best, p) => (p.counted > best.counted ? p : best));
    const ready = f.season_starts.every((d) => typeof d === "string" && d <= today);
    const earned = familyCashbackCents(f.paid_cents);
    const sendBy = sendByDate(largest.row);
    return {
      parent_email: f.parent_email,
      athlete_names: f.athlete_names.sort(),
      paid_cents: f.paid_cents,
      refunded_cents: f.refunded_cents,
      disputed: f.disputed,
      cashback_cents: earned,
      sent_cents: f.sent_cents,
      left_cents: Math.max(0, earned - f.sent_cents),
      ready,
      send_by: sendBy,
      send_by_passed: sendBy !== null && today > sendBy,
      season_after_send_by: sendBy !== null && !f.season_starts.every((d) => typeof d === "string" && d <= sendBy),
      send_against: {
        payment_id: largest.row.id,
        processor_payment: largest.row.stripe_payment_intent || null,
        payment_method: largest.row.payment_method || null,
        amount_cents: largest.row.amount_cents
      }
    };
  }).filter((f) => f.cashback_cents > 0 || f.sent_cents > 0)
    .sort((a, b) => String(a.parent_email || "").localeCompare(String(b.parent_email || "")));
}
