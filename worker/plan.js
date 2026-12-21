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
// attempt_state, last_attempt_at, reminder_sent_at, failed_email_sent_at,
// retry_email_sent_at, shortfall_sent_cents.
//
// attempt_state says how the latest automatic charge ended:
//   null        none has been made since the payment was last scheduled
//   "open"      one was started and its outcome is not on record
//   "declined"  the card was declined, or there was no card to charge
//   "error"     the charge could not be made for a reason that is not the
//               family's, such as the processor being unreachable
//
// last_error is text about the latest automatic charge. Besides the reason a
// charge could not be made, it holds one of two notes on a declined payment:
//   "card_not_retried:<card>"   the processor said this saved card must not
//                               be tried again for the payment. <card> is
//                               the processor's reference to the saved card,
//                               the same one the plan row holds.
//   "card_changed:YYYY-MM-DD"   the parent saved a different card on that
//                               day, after a note of the first kind.
// and one of two notes on a payment that was paid and then disputed:
//   "dispute_open:<dispute>"             the payment is under dispute.
//   "dispute_closed:<dispute>:<status>"  the dispute is over, with the
//                                        processor's status for how it ended.
// <dispute> is the processor's reference to the dispute. While any payment
// of a plan carries either note the plan is on hold (planHeldForDispute).
// Staff take the note off to resume it.
//
// The first payment is only ever paid in checkout or by a link, never by an
// automatic charge.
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
  PLAN_DATE_MOVE_MAX_DAYS,
  PLAN_PENDING_HOLD_MINUTES,
  PLAN_REDATE_WITHIN_DAYS,
  PLAN_NEVER_RETRY_ADVICE_CODES,
  PLAN_NEVER_RETRY_DECLINE_CODES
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

// The day the retry days and the grace period are counted from: the day
// the charge was first tried, which is the due date unless the charge had
// to wait. Before any try, the due date.
export function countFromDay(installment) {
  const at = installment.first_attempt_at ? new Date(installment.first_attempt_at) : null;
  return at && !isNaN(at) ? todayInUS(at) : installment.due_date;
}

// The last day an unpaid payment can be paid before it counts as missed.
export function lastGraceDay(installment) {
  return addDays(countFromDay(installment), PLAN_GRACE_DAYS);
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

// A payment the daily run may act on by itself: any but the first.
function automatic(installment) {
  return installment.number > 1;
}

// Not yet tried since it was last scheduled.
function untried(installment) {
  return installment.status === "due" && !installment.attempt_state;
}

// Whether a payment waits on an earlier one of the same plan: one whose card
// was declined and is being retried, one that was missed, or one whose
// charge has no outcome on record or could not be made. While it waits it
// is not reminded, charged or marked missed, so a plan has one payment in
// trouble at a time.
export function heldBack(installment, installments) {
  return (installments || []).some((i) =>
    i && i.plan_id === installment.plan_id && i.number < installment.number &&
    (i.status === "failed_retrying" || i.status === "missed" ||
      (i.status === "due" && (i.attempt_state === "open" || i.attempt_state === "error")))
  );
}

const DISPUTE_OPEN = "dispute_open:";
const DISPUTE_CLOSED = "dispute_closed:";

// The notes kept on a paid payment (in last_error) while it is under
// dispute, and after the dispute is over.
export function disputeOpenNote(disputeId) {
  return `${DISPUTE_OPEN}${disputeId}`;
}
export function disputeClosedNote(disputeId, status) {
  return `${DISPUTE_CLOSED}${disputeId}:${typeof status === "string" && /^[a-z_]{1,40}$/.test(status) ? status : "closed"}`;
}

// What a payment's note says about a dispute: { open, id, status }, or null
// when it carries no such note. status is how a closed dispute ended.
export function disputeNote(installment) {
  const note = installment && typeof installment.last_error === "string" ? installment.last_error : "";
  if (note.startsWith(DISPUTE_OPEN)) return { open: true, id: note.slice(DISPUTE_OPEN.length), status: null };
  if (!note.startsWith(DISPUTE_CLOSED)) return null;
  const [id, status = null] = note.slice(DISPUTE_CLOSED.length).split(":");
  return { open: false, id, status };
}

// The payments of a plan that carry a dispute note, in order.
export function disputedInstallments(plan, installments) {
  return plan ? ofPlan(plan, installments).filter((i) => !!disputeNote(i)).sort((a, b) => a.number - b.number) : [];
}

// Whether a plan is on hold for a dispute: one of its payments is under
// dispute, or was and staff have not resumed the plan since. A plan on hold
// is not reminded, charged, retried or repeated by the daily run. Nothing
// else about it changes: a payment already being retried still becomes
// missed on its day, and the parent can still pay through the link.
export function planHeldForDispute(plan, installments) {
  return disputedInstallments(plan, installments).length > 0;
}

// Whether the daily run may remind and charge on a plan at all.
function chargeable(plan, installments) {
  return !!plan && plan.status === "active" && !planHeldForDispute(plan, installments);
}

// The day a payment not yet tried is charged: its due date, or
// PLAN_REMINDER_LEAD_DAYS after its reminder went out if that is later. A
// payment is never charged without a reminder that far ahead. Before the
// reminder has gone, this is the day it would be charged if the reminder
// went today.
export function chargeDay(installment, today) {
  const reminded = installment.reminder_sent_at ? new Date(installment.reminder_sent_at) : null;
  const from = reminded && !isNaN(reminded) ? todayInUS(reminded) : today;
  const earliest = addDays(from, PLAN_REMINDER_LEAD_DAYS);
  return earliest > installment.due_date ? earliest : installment.due_date;
}

// The payments to charge automatically today, on an active plan: not yet
// tried, reminded, and at their charge day or past it. A paused plan is
// never charged automatically, and neither is one on hold for a dispute. A
// day the run was missed is made up.
export function installmentsToCharge(plan, installments, today) {
  if (!chargeable(plan, installments)) return [];
  return ofPlan(plan, installments).filter((i) =>
    automatic(i) && untried(i) && !heldBack(i, installments) &&
    !!i.reminder_sent_at && chargeDay(i, today) <= today
  );
}

// The payments to send a reminder for today: within the reminder lead of
// their due date, or past it, and not reminded yet. A reminder that could
// not go on its day goes on the next day it can, and the charge waits for
// it.
//
// A reminder is first claimed (reminder_claimed_at) and counts as sent
// (reminder_sent_at) only once the email service has taken it. One claimed
// today and not sent is left alone until tomorrow: another run has it in
// hand, or there was nobody to send it to.
export function installmentsToRemind(plan, installments, today) {
  if (!chargeable(plan, installments)) return [];
  return ofPlan(plan, installments).filter((i) =>
    automatic(i) && untried(i) && !heldBack(i, installments) && !i.reminder_sent_at &&
    !claimedToday(i, today) &&
    addDays(i.due_date, -PLAN_REMINDER_LEAD_DAYS) <= today
  );
}

function claimedToday(installment, today) {
  const at = installment.reminder_claimed_at ? new Date(installment.reminder_claimed_at) : null;
  return !!at && !isNaN(at) && todayInUS(at) >= today;
}

function lastAttemptDay(installment) {
  return installment.last_attempt_at ? todayInUS(new Date(installment.last_attempt_at)) : null;
}

// Whether the processor's answer to a declined charge says the card must
// not be tried again for it. `error` is the error the processor returned
// with the decline, or the payment's last_payment_error.
export function neverRetryDecline(error) {
  if (!error || typeof error !== "object") return false;
  return PLAN_NEVER_RETRY_ADVICE_CODES.includes(error.advice_code) ||
    PLAN_NEVER_RETRY_DECLINE_CODES.includes(error.decline_code);
}

const CARD_NOT_RETRIED = "card_not_retried:";
const CARD_CHANGED = "card_changed:";

// The note kept on a declined payment (in last_error) when its card must
// not be tried again. It names the saved card, so it stops counting the
// moment the plan holds a different one.
export function cardNotRetriedNote(paymentMethod) {
  return `${CARD_NOT_RETRIED}${paymentMethod || ""}`;
}

// The note that takes its place when the parent saves a different card.
export function cardChangedNote(day) {
  return `${CARD_CHANGED}${day}`;
}

// Whether automatic retries of a declined payment are stopped: the
// processor said the card must not be tried again, and the plan still holds
// that card. A payment through the link is not an automatic retry and is
// never stopped.
export function retryStoppedForCard(plan, installment) {
  if (!plan || !installment || installment.status !== "failed_retrying") return false;
  const note = typeof installment.last_error === "string" ? installment.last_error : "";
  if (!note.startsWith(CARD_NOT_RETRIED)) return false;
  return note.slice(CARD_NOT_RETRIED.length) === (plan.stripe_payment_method || "");
}

// The day the parent saved a different card after one that must not be
// tried again, or null.
function cardChangedDay(installment) {
  const note = typeof installment.last_error === "string" ? installment.last_error : "";
  const day = note.startsWith(CARD_CHANGED) ? note.slice(CARD_CHANGED.length) : "";
  return isDate(day) ? day : null;
}

// Whether a payment whose card was declined should be tried again today. It
// is tried once for each retry day that has arrived since the last try, so
// a day the run was missed is made up the next day. A retry day that passed
// while the card could not be tried is not made up: after the parent saves
// a different card, only the retry days from that day on count.
export function retryDue(installment, today) {
  if (!installment || installment.status !== "failed_retrying") return false;
  if (installment.attempt_state === "open" || installment.attempt_state === "error") return false;
  if (isPastGrace(installment, today)) return false;
  const last = lastAttemptDay(installment);
  const from = countFromDay(installment);
  const changed = cardChangedDay(installment);
  return PLAN_RETRY_DAYS.some((days) => {
    const day = addDays(from, days);
    return day <= today && (!last || last < day) && (!changed || changed <= day);
  });
}

// The payments to try again today, on an active plan. None whose card must
// not be tried again.
export function installmentsToRetry(plan, installments, today) {
  if (!chargeable(plan, installments)) return [];
  return ofPlan(plan, installments).filter((i) => automatic(i) && retryDue(i, today) && !retryStoppedForCard(plan, i));
}

// The payments whose latest charge has no outcome on record, or could not
// be made for a reason that is not the family's. The same attempt is made
// again, on a later day than the last try. It does not use up a retry day.
export function installmentsToReplay(plan, installments, today) {
  if (!chargeable(plan, installments)) return [];
  return ofPlan(plan, installments).filter((i) => {
    if (!automatic(i) || i.status === "paid" || i.status === "missed") return false;
    if (i.attempt_state !== "open" && i.attempt_state !== "error") return false;
    const last = lastAttemptDay(i);
    return !last || last < today;
  });
}

// The payments that become missed today: the card was declined and the
// grace period is over. A payment that was never tried is never missed, so
// nothing new becomes missed on a paused plan except what was already being
// retried when it paused.
export function installmentsToMarkMissed(plan, installments, today) {
  if (!plan || (plan.status !== "active" && plan.status !== "paused")) return [];
  return ofPlan(plan, installments).filter((i) =>
    i.status === "failed_retrying" && isPastGrace(i, today) && !heldBack(i, installments)
  );
}

// The new dates for the payments after one that was paid while it was being
// retried. If the next of them is due within PLAN_REDATE_WITHIN_DAYS of the
// day it was paid, or is already past, they all move: the next is due
// PLAN_SPACING_DAYS after that day, and each one after it the same distance
// on. Otherwise nothing moves. Returns [{ id, number, due_date }].
export function laterToRedate(plan, installments, paid, paidOn) {
  if (!isDate(paidOn) || !paid) return [];
  const later = ofPlan(plan, installments)
    .filter((i) => i.status !== "paid" && i.number > paid.number)
    .sort((a, b) => a.number - b.number);
  if (!later.some((i) => i.due_date < addDays(paidOn, PLAN_REDATE_WITHIN_DAYS))) return [];
  return later.map((i, n) => ({ id: i.id, number: i.number, due_date: addDays(paidOn, (n + 1) * PLAN_SPACING_DAYS) }));
}

// The new dates for what is left of a plan that picks up again after a
// pause: the next payment is due PLAN_SPACING_DAYS after the day the missed
// one was paid, and each one after it the same distance on. Returns
// [{ id, number, due_date }] for every payment not yet paid, in order.
export function redatedInstallments(plan, installments, paidOn) {
  if (!isDate(paidOn)) return [];
  return ofPlan(plan, installments)
    .filter((i) => i.status !== "paid")
    .sort((a, b) => a.number - b.number)
    .map((i, n) => ({ id: i.id, number: i.number, due_date: addDays(paidOn, (n + 1) * PLAN_SPACING_DAYS) }));
}

// What is held against the ceiling for plans that have not started: the
// later payments of every pending plan whose first checkout was opened in
// the last PLAN_PENDING_HOLD_MINUTES, because that checkout can still be
// paid. `now` is a Date.
export function pendingHoldCents(plans, installments, now) {
  const since = now.getTime() - PLAN_PENDING_HOLD_MINUTES * 60 * 1000;
  let total = 0;
  for (const p of plans || []) {
    if (!p || p.status !== "pending") continue;
    const opened = Date.parse(p.checkout_started_at || p.created_at);
    if (!Number.isFinite(opened) || opened <= since) continue;
    for (const i of ofPlan(p, installments)) {
      if (i.number > 1 && isUnpaid(i)) total += wholeCents(i.amount_cents);
    }
  }
  return total;
}

// Whether a second email is due about a payment that did not go through:
// once, on the first day at or after PLAN_SECOND_NOTICE_DAY days from the
// first try. It needs a first email on an earlier day.
export function secondNoticeDue(installment, today) {
  if (!installment || installment.status !== "failed_retrying") return false;
  if (!installment.failed_email_sent_at || installment.retry_email_sent_at) return false;
  if (today < addDays(countFromDay(installment), PLAN_SECOND_NOTICE_DAY)) return false;
  return todayInUS(new Date(installment.failed_email_sent_at)) < today;
}

// How soon a run should get to a plan, when one run cannot get to them all:
//   1  a charge to make today: one that is due, a retry, or one to repeat
//   2  a payment to mark missed, a plan to pause or to tell the parent is
//      paused, or a plan to stop because the registration was paid another
//      way (paidAnotherWay)
//   3  a reminder, or an email about a declined charge
//   0  nothing to do today
// What the run then does for a plan is decided by the run. This only
// orders the plans, and a plan with nothing to do costs the run nothing.
export function planRunPriority(plan, installments, today, paidAnotherWay) {
  if (!plan || (plan.status !== "active" && plan.status !== "paused")) return 0;
  if (paidAnotherWay) return 2;
  if (installmentsToCharge(plan, installments, today).length ||
      installmentsToRetry(plan, installments, today).length ||
      installmentsToReplay(plan, installments, today).length) return 1;
  const own = ofPlan(plan, installments);
  const missed = own.some((i) => i.status === "missed");
  if (installmentsToMarkMissed(plan, installments, today).length) return 2;
  if (missed && (plan.status === "active" || !plan.paused_email_sent_at)) return 2;
  if (plan.status !== "active") return 0;
  if (installmentsToRemind(plan, installments, today).length) return 3;
  if (own.some((i) => i.status === "failed_retrying" && (!i.failed_email_sent_at || secondNoticeDue(i, today)))) return 3;
  return 0;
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
// feeBps: the club's rate, or a function from a plan's id to the rate that
//   plan was started at.
//
// The club is owed its share of each missed payment: the amount less the
// rate. All that has ever been sent to the club counts toward the cap per
// club, including for a payment the parent has since made.
//
// Each missed payment comes back with `owed_cents`, the exact amount to send
// for it now: what is left of its share, or what is left under the cap if
// that is less.
//
// When the cap cut short what was sent for a payment and the parent later
// made that payment, the payment stayed with PlayFund and the club is still
// owed the rest of its share. Those are listed under `late`, and
// `owed_after_late_payment_cents` is their total. It is not held to the
// cap, and what is sent for it (shortfall_late_cents) does not count toward
// the cap either: it is the club's own share of a payment that was made.
// The payments of a plan a club is paid for ahead of time, where the club
// is paid in full at the start: each payment after the first that is still
// unpaid, that nothing was sent for as a shortfall, and that the club has
// not been sent already. `claimed` is true for one that was set aside on an
// earlier try that did not finish.
export function advanceShares(plan, installments, feeBps) {
  return ofPlan(plan, installments)
    .filter((i) => i.number > 1 && i.status !== "paid" && !(i.shortfall_sent_cents > 0) && !i.advance_transfer_id)
    .map((i) => ({ id: i.id, number: i.number, cents: clubShareCents(i.amount_cents, feeBps), claimed: wholeCents(i.advance_cents) > 0 }));
}

// What a club has been sent ahead of time across these payments.
export function advancedCents(installments) {
  return (installments || []).reduce((sum, i) => sum + (i && i.advance_transfer_id ? wholeCents(i.advance_cents) : 0), 0);
}

export function clubShortfall(installments, feeBps) {
  const rate = typeof feeBps === "function" ? feeBps : () => feeBps;
  const rows = [];
  const late = [];
  let sent = 0;
  let open = 0;
  let owedLate = 0;
  for (const i of installments || []) {
    if (!i) continue;
    // A payment the club was paid for at the start is owed nothing more.
    if (wholeCents(i.advance_cents) > 0) continue;
    const already = wholeCents(i.shortfall_sent_cents);
    sent += already;
    const share = clubShareCents(i.amount_cents, rate(i.plan_id));
    const row = {
      installment_id: i.id,
      plan_id: i.plan_id,
      number: i.number,
      amount_cents: i.amount_cents,
      due_date: i.due_date,
      club_share_cents: share,
      sent_cents: already,
      left_cents: Math.max(0, share - already - wholeCents(i.shortfall_late_cents))
    };
    if (i.status === "missed") {
      open += row.left_cents;
      rows.push(row);
    } else if (i.status === "paid" && already > 0 && row.left_cents > 0) {
      owedLate += row.left_cents;
      late.push({ ...row, late_sent_cents: wholeCents(i.shortfall_late_cents), owed_cents: row.left_cents });
    }
  }
  const capLeft = Math.max(0, PLAN_SHORTFALL_CAP_PER_CLUB_CENTS - sent);
  return {
    cap_cents: PLAN_SHORTFALL_CAP_PER_CLUB_CENTS,
    sent_cents: sent,
    left_cents: Math.min(open, capLeft),
    capped: open > capLeft,
    installments: rows.map((r) => ({ ...r, owed_cents: r.sent_cents > 0 ? 0 : Math.min(r.left_cents, capLeft) })),
    owed_after_late_payment_cents: owedLate,
    late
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

// The same across every plan of one family: the plans given whose parent
// email is the same as this plan's. The limit on emails is per family.
export function familyContactTimes(plan, plans, installments) {
  if (!plan) return [];
  const own = typeof plan.parent_email === "string" && plan.parent_email.trim()
    ? familyKey({ parent_email: plan.parent_email }) : null;
  const times = [];
  for (const p of plans || []) {
    if (!p) continue;
    const same = p.id === plan.id || (own && typeof p.parent_email === "string" && p.parent_email.trim() &&
      familyKey({ parent_email: p.parent_email }) === own);
    if (same) times.push(...planContactTimes(p, installments));
  }
  if (!(plans || []).some((p) => p && p.id === plan.id)) times.push(...planContactTimes(plan, installments));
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
// that has not been tried, later than it was, by no more than the limit,
// and to a day before the next payment's date.
// Returns { ok: true } or { error }.
export function dateMoveCheck(plan, installment, newDate, installments) {
  if (!plan || plan.status !== "active") return { error: "Only an active plan can have a date moved." };
  if (plan.date_moved_at) return { error: "This plan has already had its one date move." };
  if (!installment || installment.plan_id !== plan.id) return { error: "That payment is not part of this plan." };
  if (!untried(installment)) {
    return { error: "Only a payment that has not been tried yet can be moved." };
  }
  if (!isDate(newDate)) return { error: "The new date is not a valid date." };
  if (newDate <= installment.due_date) return { error: "The new date must be later than the current one." };
  if (newDate > addDays(installment.due_date, PLAN_DATE_MOVE_MAX_DAYS)) {
    return { error: `A payment can be moved by ${PLAN_DATE_MOVE_MAX_DAYS} days at most.` };
  }
  const next = ofPlan(plan, installments).find((i) => i.number === installment.number + 1);
  if (next && newDate >= next.due_date) {
    return { error: "The new date must be before the next payment's date." };
  }
  return { ok: true };
}
