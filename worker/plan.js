// The arithmetic and the calendar of the four-payment plan.
//
// Nothing here reads a clock, a database or the processor, and nothing here
// moves money. The caller passes today's date and the rows it has read.
// Numbers live in plan-config.js.
//
// A date is a calendar date as text, "YYYY-MM-DD", in US Eastern time, the
// same shape the database stores.
//
// A plan row has: id, status ("pending", "active", "paused", "complete",
// "cancelled"), parent_email, total_cents, date_moved_at,
// paused_email_sent_at.
//
// An installment row has: id, plan_id, number (1 to 4), amount_cents,
// due_date, status ("due", "paid", "failed_retrying", "missed"), attempts,
// last_attempt_at, reminder_sent_at, failed_email_sent_at,
// retry_email_sent_at, shortfall_sent_cents.
import {
  PLAN_PAYMENTS,
  PLAN_SPACING_DAYS,
  PLAN_MAX_AMOUNT_CENTS,
  PLAN_MIN_PAYMENT_CENTS,
  PLAN_REMINDER_LEAD_DAYS,
  PLAN_RETRY_DAYS,
  PLAN_SECOND_NOTICE_DAY,
  PLAN_GRACE_DAYS,
  PLAN_TOTAL_OUTSTANDING_CEILING_CENTS,
  PLAN_SHORTFALL_CAP_PER_CLUB_CENTS,
  PLAN_CONTACT_START_HOUR,
  PLAN_CONTACT_END_HOUR,
  PLAN_MAX_CONTACTS,
  PLAN_CONTACT_PERIOD_DAYS,
  PLAN_DATE_MOVE_MAX_DAYS
} from "./plan-config.js";
import { isDate, addDays, todayInUS } from "./timing.js";
import { applicationFeeCents } from "./fees.js";
import { familyKey } from "./cashback.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function wholeCents(n) {
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// Dues split into the plan's payments, in whole cents. Any cents left over
// go on the first payment, so the parts always add up to the dues.
export function splitInstallments(totalCents) {
  if (!Number.isInteger(totalCents) || totalCents <= 0) {
    throw new RangeError("totalCents must be a positive whole number of cents");
  }
  const each = Math.floor(totalCents / PLAN_PAYMENTS);
  const parts = new Array(PLAN_PAYMENTS).fill(each);
  parts[0] += totalCents - each * PLAN_PAYMENTS;
  return parts;
}

// The date of each payment for a plan that starts on `startDate`: that day,
// then every PLAN_SPACING_DAYS after it.
export function installmentDueDates(startDate) {
  if (!isDate(startDate)) throw new RangeError("startDate must be a calendar date, YYYY-MM-DD");
  const dates = [];
  for (let i = 0; i < PLAN_PAYMENTS; i++) dates.push(addDays(startDate, i * PLAN_SPACING_DAYS));
  return dates;
}

// The whole schedule: number, amount and date of each payment.
export function planSchedule(totalCents, startDate) {
  const amounts = splitInstallments(totalCents);
  const dates = installmentDueDates(startDate);
  return amounts.map((amount_cents, i) => ({ number: i + 1, amount_cents, due_date: dates[i] }));
}

// Whether the plan can be offered for dues of this size at all.
export function planAmountAllowed(totalCents) {
  if (!Number.isInteger(totalCents) || totalCents <= 0) return false;
  if (totalCents > PLAN_MAX_AMOUNT_CENTS) return false;
  return Math.floor(totalCents / PLAN_PAYMENTS) >= PLAN_MIN_PAYMENT_CENTS;
}

// What PlayFund keeps from one payment: the club's own rate, in basis
// points, the same rate the club pays on installments. The parent pays the
// payment amount and nothing more.
export function installmentFeeCents(amountCents, feeBps) {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10000) {
    throw new RangeError("feeBps must be a whole number of basis points between 0 and 10000");
  }
  return applicationFeeCents(amountCents, "klarna", { klarnaPercent: feeBps / 1e4 });
}

// What the club receives from one payment.
export function clubShareCents(amountCents, feeBps) {
  return amountCents - installmentFeeCents(amountCents, feeBps);
}

// Whole days from one date to another. Negative when `to` is earlier.
export function daysBetween(from, to) {
  if (!isDate(from) || !isDate(to)) return null;
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / DAY_MS);
}

export function isUnpaid(installment) {
  return !!installment && installment.status !== "paid";
}

// The last day an unpaid payment can be paid before it counts as missed.
export function lastGraceDay(installment) {
  return addDays(installment.due_date, PLAN_GRACE_DAYS);
}

// True once an unpaid payment is past its last grace day. This is when it
// becomes missed.
export function isPastGrace(installment, today) {
  return isUnpaid(installment) && today > lastGraceDay(installment);
}

// What is still unpaid on one plan. Only a plan that is active or paused
// counts: one that never started, finished, or was cancelled owes nothing.
export function planOutstandingCents(plan, installments) {
  if (!plan || (plan.status !== "active" && plan.status !== "paused")) return 0;
  let total = 0;
  for (const i of installments || []) {
    if (i && i.plan_id === plan.id && isUnpaid(i)) total += wholeCents(i.amount_cents);
  }
  return total;
}

// What is still unpaid across every plan given.
export function totalOutstandingCents(plans, installments) {
  let total = 0;
  for (const p of plans || []) total += planOutstandingCents(p, installments);
  return total;
}

// Whether a new plan for these dues fits. The first payment is taken at
// once, so it is the later payments that are added to what is already
// unpaid elsewhere.
export function planFitsUnderCeiling(totalCents, outstandingCents) {
  const later = splitInstallments(totalCents).slice(1).reduce((sum, n) => sum + n, 0);
  return wholeCents(outstandingCents) + later <= PLAN_TOTAL_OUTSTANDING_CEILING_CENTS;
}

function ofPlan(plan, installments) {
  return (installments || []).filter((i) => i && i.plan_id === plan.id);
}

// The payments to charge automatically today: due today or earlier, never
// tried, on an active plan. A paused plan is never charged automatically.
export function installmentsToCharge(plan, installments, today) {
  if (!plan || plan.status !== "active") return [];
  return ofPlan(plan, installments).filter((i) =>
    i.status === "due" && !(i.attempts > 0) && i.due_date <= today && !isPastGrace(i, today)
  );
}

// The payments to send a reminder for today: coming up within the reminder
// lead, not yet due, and not reminded already.
export function installmentsToRemind(plan, installments, today) {
  if (!plan || plan.status !== "active") return [];
  return ofPlan(plan, installments).filter((i) =>
    i.status === "due" && !(i.attempts > 0) && !i.reminder_sent_at &&
    i.due_date > today && addDays(i.due_date, -PLAN_REMINDER_LEAD_DAYS) <= today
  );
}

// Whether a payment that was tried and did not go through should be tried
// again today. It is tried once for each retry day that has arrived since
// the last try, so a day the sweep did not run is made up the next day.
export function retryDue(installment, today) {
  if (!isUnpaid(installment) || installment.status === "missed") return false;
  if (!(installment.attempts > 0)) return false;
  if (isPastGrace(installment, today)) return false;
  const last = installment.last_attempt_at ? todayInUS(new Date(installment.last_attempt_at)) : null;
  return PLAN_RETRY_DAYS.some((days) => {
    const day = addDays(installment.due_date, days);
    return day <= today && (!last || last < day);
  });
}

// The payments to try again today, on an active plan.
export function installmentsToRetry(plan, installments, today) {
  if (!plan || plan.status !== "active") return [];
  return ofPlan(plan, installments).filter((i) => retryDue(i, today));
}

// The payments that become missed today: unpaid and past the grace period,
// on a plan that is active or paused.
export function installmentsToMarkMissed(plan, installments, today) {
  if (!plan || (plan.status !== "active" && plan.status !== "paused")) return [];
  return ofPlan(plan, installments).filter((i) => i.status !== "missed" && isPastGrace(i, today));
}

// Whether today is the one day a second email goes out about a payment that
// did not go through. It needs a first email on an earlier day.
export function secondNoticeDue(installment, today) {
  if (!installment || installment.status !== "failed_retrying") return false;
  if (!installment.failed_email_sent_at || installment.retry_email_sent_at) return false;
  if (today !== addDays(installment.due_date, PLAN_SECOND_NOTICE_DAY)) return false;
  return todayInUS(new Date(installment.failed_email_sent_at)) < today;
}

// What a plan's status is once a payment has been recorded on it. Pass the
// installments as they stand after that payment.
//   every payment made           "complete"
//   a missed payment still open  "paused"
//   otherwise                    "active"
export function planStatusAfterPayment(plan, installments) {
  const own = ofPlan(plan, installments);
  if (own.length && own.every((i) => i.status === "paid")) return "complete";
  if (own.some((i) => i.status === "missed")) return "paused";
  return "active";
}

// What a club is owed for missed payments, for the person who sends it.
//
// installments: every installment of the club's plans.
// feeBps: the club's rate.
//
// The club is owed its share of each missed payment: the amount less the
// club's rate. All that has ever been sent to the club counts toward the cap
// per club, including for a payment the parent has since made.
//
// Returns the cap, what has been sent, what is left to send, whether the
// cap cut it short, and the missed payments one by one.
export function clubShortfall(installments, feeBps) {
  const rows = [];
  let sent = 0;
  let open = 0;
  for (const i of installments || []) {
    if (!i) continue;
    const already = wholeCents(i.shortfall_sent_cents);
    sent += already;
    if (i.status !== "missed") continue;
    const share = clubShareCents(i.amount_cents, feeBps);
    const left = Math.max(0, share - already);
    open += left;
    rows.push({
      installment_id: i.id,
      plan_id: i.plan_id,
      number: i.number,
      amount_cents: i.amount_cents,
      due_date: i.due_date,
      club_share_cents: share,
      sent_cents: already,
      left_cents: left
    });
  }
  const capLeft = Math.max(0, PLAN_SHORTFALL_CAP_PER_CLUB_CENTS - sent);
  return {
    cap_cents: PLAN_SHORTFALL_CAP_PER_CLUB_CENTS,
    sent_cents: sent,
    left_cents: Math.min(open, capLeft),
    capped: open > capLeft,
    installments: rows
  };
}

// Whether a family, known by the parent's email, is held back from starting
// a new plan: it has a plan that is paused. Paying in full is always open.
export function familyBlocked(parentEmail, plans) {
  if (typeof parentEmail !== "string" || !parentEmail.trim()) return false;
  const key = familyKey({ parent_email: parentEmail });
  return (plans || []).some((p) =>
    p && p.status === "paused" && typeof p.parent_email === "string" && p.parent_email.trim() &&
    familyKey({ parent_email: p.parent_email }) === key
  );
}

// Whether `now` (a Date) is inside the hours a family may be emailed.
export function inContactWindow(now) {
  const hour = Number(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23"
  }).format(now));
  return hour >= PLAN_CONTACT_START_HOUR && hour < PLAN_CONTACT_END_HOUR;
}

// When a family was last emailed about a plan: every reminder and notice
// already sent, as timestamps.
export function planContactTimes(plan, installments) {
  const times = [];
  if (plan && plan.paused_email_sent_at) times.push(plan.paused_email_sent_at);
  for (const i of plan ? ofPlan(plan, installments) : []) {
    for (const field of ["reminder_sent_at", "failed_email_sent_at", "retry_email_sent_at"]) {
      if (i[field]) times.push(i[field]);
    }
  }
  return times;
}

// Whether one more email may go out now: inside the contact hours, and
// fewer than the limit sent in the days before.
export function contactAllowed(contactTimes, now) {
  if (!inContactWindow(now)) return false;
  const since = now.getTime() - PLAN_CONTACT_PERIOD_DAYS * DAY_MS;
  const recent = (contactTimes || []).filter((t) => {
    const at = Date.parse(t);
    return Number.isFinite(at) && at > since && at <= now.getTime();
  });
  return recent.length < PLAN_MAX_CONTACTS;
}

// Whether staff may move a payment's date. One move per plan, on a payment
// that has not been tried, later than it was and by no more than the limit.
// Returns { ok: true } or { error }.
export function dateMoveCheck(plan, installment, newDate) {
  if (!plan || plan.status !== "active") return { error: "Only an active plan can have a date moved." };
  if (plan.date_moved_at) return { error: "This plan has already had its one date move." };
  if (!installment || installment.plan_id !== plan.id) return { error: "That payment is not part of this plan." };
  if (installment.status !== "due" || installment.attempts > 0) {
    return { error: "Only a payment that has not been tried yet can be moved." };
  }
  if (!isDate(newDate)) return { error: "The new date is not a valid date." };
  if (newDate <= installment.due_date) return { error: "The new date must be later than the current one." };
  if (newDate > addDays(installment.due_date, PLAN_DATE_MOVE_MAX_DAYS)) {
    return { error: `A payment can be moved by ${PLAN_DATE_MOVE_MAX_DAYS} days at most.` };
  }
  return { ok: true };
}
