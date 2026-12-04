// What a family and a club have earned in cash back.
//
// Two limits, both left to the person who sends the money: a payment that was
// later refunded or disputed still counts here, because the Worker is never
// told about refunds, and every succeeded payment counts, with no notion of
// which season it belongs to.
//
// Nothing here moves money. It works out amounts from payments that have
// already succeeded, so a person can send them. Rates live in
// cashback-config.js.
import {
  FAMILY_CASHBACK_PERCENT,
  FAMILY_CASHBACK_CAP_CENTS,
  FOUNDING_CLUB_CASHBACK_PERCENT
} from "./cashback-config.js";

// The payment method name the processor reports for an installment payment.
const INSTALLMENT_METHOD = "klarna";

function wholeCents(n) {
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// Cash back on an amount a family paid. The cap is per family, so pass the
// family's total, not one payment at a time.
export function familyCashbackCents(paidCents) {
  const paid = wholeCents(paidCents);
  if (!paid || !(FAMILY_CASHBACK_PERCENT > 0)) return 0;
  const earned = Math.round(Math.round(paid * FAMILY_CASHBACK_PERCENT * 1e6) / 1e6);
  return Math.min(earned, FAMILY_CASHBACK_CAP_CENTS);
}

// What the page needs to describe the family offer, or null when it is off.
export function familyCashbackOffer() {
  if (!(FAMILY_CASHBACK_PERCENT > 0)) return null;
  return {
    percent: Math.round(FAMILY_CASHBACK_PERCENT * 1e4) / 100,
    cap_cents: FAMILY_CASHBACK_CAP_CENTS
  };
}

// Founding Club Cash Back on a club's payments: a percentage of the
// succeeded installment payments. Payments made in full earn the club none.
export function clubCashback(payments) {
  if (!(FOUNDING_CLUB_CASHBACK_PERCENT > 0)) return null;
  let installmentCents = 0;
  for (const p of payments || []) {
    if (p && p.status === "succeeded" && p.payment_method === INSTALLMENT_METHOD) {
      installmentCents += wholeCents(p.amount_cents);
    }
  }
  return {
    percent: Math.round(FOUNDING_CLUB_CASHBACK_PERCENT * 1e4) / 100,
    installment_cents: installmentCents,
    earned_cents: Math.round(Math.round(installmentCents * FOUNDING_CLUB_CASHBACK_PERCENT * 1e6) / 1e6)
  };
}

// One family is one parent email within a club. An athlete with no parent
// email on record is treated as a family of their own, so two such athletes
// are never merged by accident.
function familyKey(athlete) {
  const email = athlete && typeof athlete.parent_email === "string"
    ? athlete.parent_email.trim().toLowerCase() : "";
  return email ? `email:${email}` : `athlete:${athlete.id}`;
}

// Every family's cash back for one club, for the person who sends it.
//
// payments: the club's payment rows. Only succeeded ones count.
// athletes: rows with id, name, team_id, parent_email.
// teams: rows with id, season_start (YYYY-MM-DD or null).
// today: YYYY-MM-DD.
//
// Each family comes back with one payment to send the cash back against: the
// largest one they made. `ready` is true once every team the family paid for
// has started its season, because a registration cancelled before then earns
// nothing.
export function familyCashbackList(payments, athletes, teams, today) {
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
      payments: [],
      season_starts: []
    });
    if (!family.athlete_names.includes(athlete.name)) family.athlete_names.push(athlete.name);
    family.paid_cents += amount;
    family.payments.push(p);
    family.season_starts.push(seasonStartByTeam[athlete.team_id] || null);
  }

  return Object.values(families).map((f) => {
    const largest = f.payments.reduce((best, p) => (p.amount_cents > best.amount_cents ? p : best));
    const ready = f.season_starts.every((d) => typeof d === "string" && d <= today);
    return {
      parent_email: f.parent_email,
      athlete_names: f.athlete_names.sort(),
      paid_cents: f.paid_cents,
      cashback_cents: familyCashbackCents(f.paid_cents),
      ready,
      send_against: {
        payment_id: largest.id,
        processor_payment: largest.stripe_payment_intent || null,
        payment_method: largest.payment_method || null,
        amount_cents: largest.amount_cents
      }
    };
  }).filter((f) => f.cashback_cents > 0)
    .sort((a, b) => String(a.parent_email || "").localeCompare(String(b.parent_email || "")));
}
