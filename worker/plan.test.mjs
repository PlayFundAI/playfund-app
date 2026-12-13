// Checks the arithmetic and the calendar of the four-payment plan.
//
// Nothing here reads a clock or reaches a service: every function under test
// takes today's date and the rows it works from.
//
//   node --test            from the repo root, runs every *.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  splitInstallments, installmentDueDates, planSchedule, planAmountAllowed,
  installmentFeeCents, clubShareCents, daysBetween, lastGraceDay, isPastGrace,
  planOutstandingCents, totalOutstandingCents, planFitsUnderCeiling,
  installmentsToCharge, installmentsToRemind, heldBack, chargeDay, countFromDay, laterToRedate, retryDue, installmentsToRetry,
  installmentsToReplay, installmentsToMarkMissed, redatedInstallments,
  pendingHoldCents, secondNoticeDue, planStatusAfterPayment,
  clubShortfall, familyBlocked, inContactWindow, planContactTimes,
  familyContactTimes, contactAllowed, dateMoveCheck, planRunPriority,
  neverRetryDecline, cardNotRetriedNote, cardChangedNote, retryStoppedForCard,
  disputeOpenNote, disputeClosedNote, disputeNote, disputedInstallments, planHeldForDispute
} from "./plan.js";
import {
  PLAN_PAYMENTS, PLAN_SPACING_DAYS, PLAN_RETRY_DAYS, PLAN_REMINDER_LEAD_DAYS,
  PLAN_GRACE_DAYS, PLAN_TOTAL_OUTSTANDING_CEILING_CENTS,
  PLAN_SHORTFALL_CAP_PER_CLUB_CENTS, PLAN_MAX_AMOUNT_CENTS,
  PLAN_CONTACT_START_HOUR, PLAN_CONTACT_END_HOUR, PLAN_TERMS_VERSION,
  PLAN_NEVER_RETRY_ADVICE_CODES, PLAN_NEVER_RETRY_DECLINE_CODES, PLAN_DISPUTE_CLOSED_STATUSES
} from "./plan-config.js";
import { KLARNA_MAX_AMOUNT_CENTS } from "./fee-config.js";
import { addDays } from "./timing.js";

const plan = (over = {}) => ({ id: "plan_1", status: "active", parent_email: "parent@family.invalid", total_cents: 65000, ...over });
const inst = (number, over = {}) => ({
  id: `inst_${number}`, plan_id: "plan_1", number, amount_cents: 16250, due_date: "2026-03-01",
  status: "due", attempts: 0, attempt_state: null, last_attempt_at: null, reminder_sent_at: null, shortfall_sent_cents: 0, ...over
});
// Noon US Eastern on a given date, as the timestamp the database would hold.
const noonEastern = (date) => `${date}T17:00:00Z`;

test("the numbers are the ones the plan was agreed with", () => {
  assert.equal(PLAN_PAYMENTS, 4);
  assert.equal(PLAN_SPACING_DAYS, 14);
  assert.deepEqual(PLAN_RETRY_DAYS, [3, 7, 10, 14]);
  assert.equal(PLAN_REMINDER_LEAD_DAYS, 2);
  assert.equal(PLAN_GRACE_DAYS, 14);
  assert.equal(PLAN_TOTAL_OUTSTANDING_CEILING_CENTS, 500000);
  assert.equal(PLAN_SHORTFALL_CAP_PER_CLUB_CENTS, 250000);
  assert.equal(PLAN_MAX_AMOUNT_CENTS, KLARNA_MAX_AMOUNT_CENTS);
  assert.equal(PLAN_CONTACT_START_HOUR, 8);
  assert.equal(PLAN_CONTACT_END_HOUR, 21);
  assert.match(PLAN_TERMS_VERSION, /^\d{4}-\d{2}-\d{2}$/);
});

test("dues split into four whole-cent parts that add up", () => {
  assert.deepEqual(splitInstallments(65000), [16250, 16250, 16250, 16250]);
  assert.deepEqual(splitInstallments(200000), [50000, 50000, 50000, 50000]);
});

test("odd cents go on the first payment", () => {
  assert.deepEqual(splitInstallments(65001), [16251, 16250, 16250, 16250]);
  assert.deepEqual(splitInstallments(65002), [16252, 16250, 16250, 16250]);
  assert.deepEqual(splitInstallments(65003), [16253, 16250, 16250, 16250]);
  assert.deepEqual(splitInstallments(7), [4, 1, 1, 1]);
  for (const total of [1, 3, 99, 25001, 199999, 200000]) {
    const parts = splitInstallments(total);
    assert.equal(parts.length, 4);
    assert.equal(parts.reduce((a, b) => a + b, 0), total, `parts of ${total} add up`);
    assert.ok(parts.every(Number.isInteger));
    assert.ok(parts[1] === parts[2] && parts[2] === parts[3]);
  }
});

test("a split is refused for anything that is not a positive whole number of cents", () => {
  for (const bad of [0, -100, 650.5, "65000", null, undefined, NaN]) {
    assert.throws(() => splitInstallments(bad), RangeError, String(bad));
  }
});

test("due dates are day 0, 14, 28 and 42", () => {
  assert.deepEqual(installmentDueDates("2026-03-01"), ["2026-03-01", "2026-03-15", "2026-03-29", "2026-04-12"]);
});

test("due dates cross month ends, a leap day and a year end", () => {
  assert.deepEqual(installmentDueDates("2026-01-20"), ["2026-01-20", "2026-02-03", "2026-02-17", "2026-03-03"]);
  assert.deepEqual(installmentDueDates("2028-02-15"), ["2028-02-15", "2028-02-29", "2028-03-14", "2028-03-28"]);
  assert.deepEqual(installmentDueDates("2026-12-11"), ["2026-12-11", "2026-12-25", "2027-01-08", "2027-01-22"]);
  // Across the clocks changing in March and November: still whole days.
  assert.deepEqual(installmentDueDates("2026-03-01")[1], "2026-03-15");
  assert.deepEqual(installmentDueDates("2026-10-25")[1], "2026-11-08");
});

test("due dates are refused for something that is not a date", () => {
  for (const bad of ["2026-02-30", "03/01/2026", "", null]) assert.throws(() => installmentDueDates(bad), RangeError);
});

test("the schedule pairs each amount with its date", () => {
  assert.deepEqual(planSchedule(65001, "2026-12-11"), [
    { number: 1, amount_cents: 16251, due_date: "2026-12-11" },
    { number: 2, amount_cents: 16250, due_date: "2026-12-25" },
    { number: 3, amount_cents: 16250, due_date: "2027-01-08" },
    { number: 4, amount_cents: 16250, due_date: "2027-01-22" }
  ]);
});

test("the plan is offered up to the maximum and not above it", () => {
  assert.equal(planAmountAllowed(PLAN_MAX_AMOUNT_CENTS), true);
  assert.equal(planAmountAllowed(PLAN_MAX_AMOUNT_CENTS + 1), false);
  assert.equal(planAmountAllowed(65000), true);
  // Each payment has to be one the processor will take.
  assert.equal(planAmountAllowed(200), true);
  assert.equal(planAmountAllowed(199), false);
  assert.equal(planAmountAllowed(0), false);
  assert.equal(planAmountAllowed(650.5), false);
});

test("the fee on a payment is the club's rate, and the club gets the rest", () => {
  assert.equal(installmentFeeCents(16250, 1000), 1625);
  assert.equal(installmentFeeCents(16250, 800), 1300);
  assert.equal(clubShareCents(16250, 1000), 14625);
  // Rounded to the nearest cent, half up.
  assert.equal(installmentFeeCents(16251, 1000), 1625);
  assert.equal(installmentFeeCents(16255, 1000), 1626);
  assert.equal(installmentFeeCents(16250, 0), 0);
  assert.throws(() => installmentFeeCents(16250, 10001), RangeError);
  assert.throws(() => installmentFeeCents(16250, 8.5), RangeError);
});

test("days between two dates", () => {
  assert.equal(daysBetween("2026-03-01", "2026-03-15"), 14);
  assert.equal(daysBetween("2026-03-15", "2026-03-01"), -14);
  assert.equal(daysBetween("2026-12-25", "2027-01-08"), 14);
  assert.equal(daysBetween("2026-03-01", "nonsense"), null);
});

test("an unpaid payment becomes missed the day after the grace period ends", () => {
  const i = inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1 });
  assert.equal(lastGraceDay(i), "2026-03-15");
  assert.equal(isPastGrace(i, "2026-03-14"), false);
  assert.equal(isPastGrace(i, "2026-03-15"), false);
  assert.equal(isPastGrace(i, "2026-03-16"), true);
  assert.equal(isPastGrace({ ...i, status: "paid" }, "2026-06-01"), false);
});

test("what is outstanding is the unpaid payments of active and paused plans", () => {
  const rows = [inst(1, { status: "paid" }), inst(2), inst(3, { status: "failed_retrying" }), inst(4, { status: "missed" })];
  assert.equal(planOutstandingCents(plan(), rows), 48750);
  assert.equal(planOutstandingCents(plan({ status: "paused" }), rows), 48750);
  for (const status of ["pending", "complete", "cancelled"]) {
    assert.equal(planOutstandingCents(plan({ status }), rows), 0, status);
  }
  const other = [inst(2, { plan_id: "plan_2", amount_cents: 1000 })];
  assert.equal(totalOutstandingCents([plan(), plan({ id: "plan_2" }), plan({ id: "plan_3", status: "pending" })], [...rows, ...other]), 49750);
  assert.equal(totalOutstandingCents([], rows), 0);
});

test("a new plan fits when its three later payments stay within the ceiling", () => {
  // $650 in four: the later three come to $487.50.
  assert.equal(planFitsUnderCeiling(65000, 0), true);
  assert.equal(planFitsUnderCeiling(65000, PLAN_TOTAL_OUTSTANDING_CEILING_CENTS - 48750), true, "exactly at the ceiling");
  assert.equal(planFitsUnderCeiling(65000, PLAN_TOTAL_OUTSTANDING_CEILING_CENTS - 48749), false, "one cent over");
  assert.equal(planFitsUnderCeiling(65000, PLAN_TOTAL_OUTSTANDING_CEILING_CENTS), false);
  // Odd cents sit on the first payment, which is taken at once and not counted.
  assert.equal(planFitsUnderCeiling(65003, PLAN_TOTAL_OUTSTANDING_CEILING_CENTS - 48750), true);
});

test("a payment is charged on its date, once, and only on an active plan", () => {
  const reminded = (n, due_date, over = {}) => inst(n, { due_date, reminder_sent_at: noonEastern(addDays(due_date, -2)), ...over });
  const rows = [inst(1, { status: "paid" }), reminded(2, "2026-03-15"), reminded(3, "2026-03-29")];
  assert.deepEqual(installmentsToCharge(plan(), rows, "2026-03-14"), []);
  assert.deepEqual(installmentsToCharge(plan(), rows, "2026-03-15").map((i) => i.number), [2]);
  // A day the sweep did not run is made up.
  assert.deepEqual(installmentsToCharge(plan(), rows, "2026-03-17").map((i) => i.number), [2]);
  // Tried already: it is a retry or a repeat now, not a first charge.
  for (const attempt_state of ["open", "declined", "error"]) {
    assert.deepEqual(installmentsToCharge(plan(), [reminded(2, "2026-03-15", { attempts: 1, attempt_state })], "2026-03-15"), [], attempt_state);
  }
  for (const status of ["paused", "pending", "complete", "cancelled"]) {
    assert.deepEqual(installmentsToCharge(plan({ status }), rows, "2026-03-15"), [], status);
  }
  // Another plan's payments are not this plan's.
  assert.deepEqual(installmentsToCharge(plan({ id: "plan_2" }), rows, "2026-03-15"), []);
  // A payment that was never tried is charged however late it is. It is
  // never missed without a try.
  assert.deepEqual(installmentsToCharge(plan(), rows, "2026-03-30").map((i) => i.number), [2, 3]);
});

test("a payment is never charged without a reminder two days ahead", () => {
  const due = "2026-03-15";
  // No reminder: not charged on its date, or ever, until one has gone.
  assert.deepEqual(installmentsToCharge(plan(), [inst(2, { due_date: due })], "2026-03-15"), []);
  assert.deepEqual(installmentsToCharge(plan(), [inst(2, { due_date: due })], "2026-04-30"), []);
  // The reminder went a day late, on the 14th: the charge moves to the 16th.
  const late = inst(2, { due_date: due, reminder_sent_at: noonEastern("2026-03-14") });
  assert.equal(chargeDay(late, "2026-03-15"), "2026-03-16");
  assert.deepEqual(installmentsToCharge(plan(), [late], "2026-03-15"), []);
  assert.deepEqual(installmentsToCharge(plan(), [late], "2026-03-16").map((i) => i.number), [2]);
  // It went on the due date itself: two days after that.
  const later = inst(2, { due_date: due, reminder_sent_at: noonEastern("2026-03-15") });
  assert.deepEqual(installmentsToCharge(plan(), [later], "2026-03-16"), []);
  assert.deepEqual(installmentsToCharge(plan(), [later], "2026-03-17").map((i) => i.number), [2]);
  // It went early: the charge is still on the due date, not before.
  const early = inst(2, { due_date: due, reminder_sent_at: noonEastern("2026-03-10") });
  assert.equal(chargeDay(early, "2026-03-12"), due);
  assert.deepEqual(installmentsToCharge(plan(), [early], "2026-03-14"), []);
  // Before any reminder, the day it would be charged if one went today.
  assert.equal(chargeDay(inst(2, { due_date: due }), "2026-03-13"), "2026-03-15");
  assert.equal(chargeDay(inst(2, { due_date: due }), "2026-03-20"), "2026-03-22");
  // The due date is not changed by any of this.
  assert.equal(late.due_date, due);
});

test("the retry days and the grace period count from the day the charge was first tried", () => {
  // Due on the 1st, first tried on the 4th because the reminder was late.
  const i = inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1, attempt_state: "declined", first_attempt_at: noonEastern("2026-03-04"), last_attempt_at: noonEastern("2026-03-04") });
  assert.equal(countFromDay(i), "2026-03-04");
  assert.equal(countFromDay(inst(2, { due_date: "2026-03-01" })), "2026-03-01");
  assert.equal(retryDue(i, "2026-03-06"), false);
  assert.equal(retryDue(i, "2026-03-07"), true, "day 3 after the first try");
  assert.equal(lastGraceDay(i), "2026-03-18");
  assert.equal(isPastGrace(i, "2026-03-18"), false);
  assert.equal(isPastGrace(i, "2026-03-19"), true);
  assert.deepEqual(installmentsToMarkMissed(plan(), [i], "2026-03-16"), []);
  assert.deepEqual(installmentsToMarkMissed(plan(), [i], "2026-03-19").map((x) => x.number), [2]);
});

test("while an earlier payment is being retried or is missed, a later one is not reminded, charged or marked missed", () => {
  for (const status of ["failed_retrying", "missed"]) {
    const earlier = inst(2, { due_date: "2026-03-01", status, attempts: 1, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-01") });
    const next = inst(3, { due_date: "2026-03-15" });
    const reminded = { ...next, reminder_sent_at: noonEastern("2026-03-13") };
    const failing = { ...next, status: "failed_retrying", attempts: 1, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-15") };
    assert.equal(heldBack(next, [earlier, next]), true, status);
    assert.deepEqual(installmentsToRemind(plan(), [earlier, next], "2026-03-13"), [], status);
    assert.deepEqual(installmentsToCharge(plan(), [earlier, reminded], "2026-03-15"), [], status);
    assert.deepEqual(installmentsToMarkMissed(plan(), [earlier, failing], "2026-04-30").map((i) => i.number), status === "missed" ? [] : [2], status);
    // Once the earlier one is paid, the later one goes on as usual.
    const paid = { ...earlier, status: "paid" };
    assert.equal(heldBack(next, [paid, next]), false);
    assert.deepEqual(installmentsToRemind(plan(), [paid, next], "2026-03-13").map((i) => i.number), [3]);
    assert.deepEqual(installmentsToCharge(plan(), [paid, reminded], "2026-03-15").map((i) => i.number), [3]);
  }
  // A later payment does not hold an earlier one, and another plan's does not count.
  assert.equal(heldBack(inst(2), [inst(2), inst(3, { status: "missed" })]), false);
  assert.equal(heldBack(inst(3), [inst(2, { plan_id: "plan_2", status: "missed" }), inst(3)]), false);
});

test("a payment made during its retries moves the next ones on when they would land within three days", () => {
  const retried = inst(2, { due_date: "2026-03-01", status: "failed_retrying" });
  const rows = [inst(1, { status: "paid" }), retried, inst(3, { due_date: "2026-03-15" }), inst(4, { due_date: "2026-03-29" })];
  // Paid on the 8th: payment 3 is a week away, so nothing moves.
  assert.deepEqual(laterToRedate(plan(), rows, retried, "2026-03-08"), []);
  assert.deepEqual(laterToRedate(plan(), rows, retried, "2026-03-12"), [], "three days away is far enough");
  // Paid on the 13th: payment 3 is two days away. Both move.
  assert.deepEqual(laterToRedate(plan(), rows, retried, "2026-03-13"), [
    { id: "inst_3", number: 3, due_date: "2026-03-27" },
    { id: "inst_4", number: 4, due_date: "2026-04-10" }
  ]);
  // Paid on the 15th, the last day of grace, with payment 3 already due.
  assert.deepEqual(laterToRedate(plan(), rows, retried, "2026-03-15").map((r) => r.due_date), ["2026-03-29", "2026-04-12"]);
  // The last payment has none after it.
  assert.deepEqual(laterToRedate(plan(), rows, rows[3], "2026-03-29"), []);
  // Payments already made are left alone.
  const third = { ...rows[2], status: "paid" };
  assert.deepEqual(laterToRedate(plan(), [rows[0], retried, third, rows[3]], retried, "2026-03-28").map((r) => r.number), [4]);
});

test("the first payment is never charged, reminded, retried or repeated automatically", () => {
  const first = (over) => [inst(1, { due_date: "2026-03-01", ...over })];
  assert.deepEqual(installmentsToCharge(plan(), first(), "2026-03-01"), []);
  assert.deepEqual(installmentsToRemind(plan(), first({ due_date: "2026-03-03" }), "2026-03-01"), []);
  assert.deepEqual(installmentsToRetry(plan(), first({ status: "failed_retrying", attempts: 1, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-01") }), "2026-03-04"), []);
  assert.deepEqual(installmentsToReplay(plan(), first({ attempts: 1, attempt_state: "open", last_attempt_at: noonEastern("2026-03-01") }), "2026-03-02"), []);
});

test("a reminder goes out two days before, once, and late if it could not go on its day", () => {
  const rows = [inst(1, { status: "paid" }), inst(2, { due_date: "2026-03-15" })];
  assert.deepEqual(installmentsToRemind(plan(), rows, "2026-03-12"), []);
  assert.deepEqual(installmentsToRemind(plan(), rows, "2026-03-13").map((i) => i.number), [2]);
  // It could not go on its day: it goes on the next day it can, on the
  // due date or after it too, and the charge waits for it.
  for (const day of ["2026-03-14", "2026-03-15", "2026-03-20"]) {
    assert.deepEqual(installmentsToRemind(plan(), rows, day).map((i) => i.number), [2], day);
  }
  assert.deepEqual(installmentsToRemind(plan(), [inst(2, { due_date: "2026-03-15", reminder_sent_at: noonEastern("2026-03-13") })], "2026-03-13"), []);
  assert.deepEqual(installmentsToRemind(plan({ status: "paused" }), rows, "2026-03-13"), []);
  // Across a month end.
  assert.deepEqual(installmentsToRemind(plan(), [inst(2, { due_date: "2026-03-01" })], "2026-02-27").map((i) => i.number), [2]);
});

test("a failed payment is retried on day 3, 7, 10 and 14 and on no other day", () => {
  const failed = (lastDay, attempts) => inst(2, {
    due_date: "2026-03-01", status: "failed_retrying", attempts, last_attempt_at: noonEastern(lastDay)
  });
  assert.equal(retryDue(failed("2026-03-01", 1), "2026-03-01"), false);
  assert.equal(retryDue(failed("2026-03-01", 1), "2026-03-03"), false);
  assert.equal(retryDue(failed("2026-03-01", 1), "2026-03-04"), true, "day 3");
  assert.equal(retryDue(failed("2026-03-04", 2), "2026-03-04"), false, "not twice on the same day");
  assert.equal(retryDue(failed("2026-03-04", 2), "2026-03-07"), false);
  assert.equal(retryDue(failed("2026-03-04", 2), "2026-03-08"), true, "day 7");
  assert.equal(retryDue(failed("2026-03-08", 3), "2026-03-10"), false);
  assert.equal(retryDue(failed("2026-03-08", 3), "2026-03-11"), true, "day 10");
  assert.equal(retryDue(failed("2026-03-11", 4), "2026-03-15"), true, "day 14");
  assert.equal(retryDue(failed("2026-03-15", 5), "2026-03-15"), false);
  assert.equal(retryDue(failed("2026-03-15", 5), "2026-03-16"), false, "past the grace period");
});

test("a retry day the sweep did not run on is made up the next day", () => {
  const i = inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1, last_attempt_at: noonEastern("2026-03-01") });
  assert.equal(retryDue(i, "2026-03-05"), true);
});

test("a charge with no outcome on record, or that could not be made, is repeated the next day and uses no retry day", () => {
  for (const attempt_state of ["open", "error"]) {
    const i = inst(2, { due_date: "2026-03-01", status: "due", attempts: 1, attempt_state, last_attempt_at: noonEastern("2026-03-01") });
    assert.equal(retryDue(i, "2026-03-04"), false, attempt_state);
    assert.deepEqual(installmentsToReplay(plan(), [i], "2026-03-01"), [], `${attempt_state}: not the same day`);
    assert.deepEqual(installmentsToReplay(plan(), [i], "2026-03-02").map((x) => x.number), [2], attempt_state);
    assert.deepEqual(installmentsToReplay(plan({ status: "paused" }), [i], "2026-03-02"), [], `${attempt_state}: not on a paused plan`);
    // The same after an earlier decline.
    const later = { ...i, status: "failed_retrying", attempts: 2, last_attempt_at: noonEastern("2026-03-04") };
    assert.equal(retryDue(later, "2026-03-08"), false);
    assert.deepEqual(installmentsToReplay(plan(), [later], "2026-03-05").map((x) => x.number), [2]);
  }
  assert.deepEqual(installmentsToReplay(plan(), [inst(2, { status: "failed_retrying", attempts: 1, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-01") })], "2026-03-02"), []);
  assert.deepEqual(installmentsToReplay(plan(), [inst(2, { status: "paid", attempts: 1, attempt_state: "open" })], "2026-03-02"), []);
});

test("nothing is retried that was never tried, is paid, or is missed", () => {
  assert.equal(retryDue(inst(2, { due_date: "2026-03-01" }), "2026-03-04"), false);
  assert.equal(retryDue(inst(2, { due_date: "2026-03-01", status: "paid", attempts: 1 }), "2026-03-04"), false);
  assert.equal(retryDue(inst(2, { due_date: "2026-03-01", status: "missed", attempts: 5 }), "2026-03-04"), false);
});

test("the last attempt is read as a US Eastern date", () => {
  // 2026-03-04 02:00 UTC is still the evening of March 3 in New York.
  const i = inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1, last_attempt_at: "2026-03-04T02:00:00Z" });
  assert.equal(retryDue(i, "2026-03-04"), true);
});

test("retries stop when the plan is not active", () => {
  const rows = [inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1, last_attempt_at: noonEastern("2026-03-01") })];
  assert.equal(installmentsToRetry(plan(), rows, "2026-03-04").length, 1);
  assert.equal(installmentsToRetry(plan({ status: "paused" }), rows, "2026-03-04").length, 0);
});

test("a payment past the grace period is marked missed, and only one at a time", () => {
  const rows = [
    inst(1, { status: "paid" }),
    inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 5 }),
    inst(3, { due_date: "2026-03-15" }),
    inst(4, { due_date: "2026-03-29" })
  ];
  assert.deepEqual(installmentsToMarkMissed(plan(), rows, "2026-03-15"), []);
  assert.deepEqual(installmentsToMarkMissed(plan(), rows, "2026-03-16").map((i) => i.number), [2]);
  // On a paused plan the payments after the missed one were never tried
  // and wait for it: nothing more becomes missed.
  const paused = rows.map((i) => (i.number === 2 ? { ...i, status: "missed" } : i));
  assert.deepEqual(installmentsToMarkMissed(plan({ status: "paused" }), paused, "2026-06-01"), []);
  assert.deepEqual(installmentsToMarkMissed(plan({ status: "complete" }), rows, "2026-06-01"), []);
});

test("a plan that picks up again is re-dated from the day the missed payment was paid", () => {
  const rows = [inst(1, { status: "paid" }), inst(2, { status: "paid" }), inst(3, { due_date: "2026-03-29" }), inst(4, { due_date: "2026-04-12" })];
  assert.deepEqual(redatedInstallments(plan(), rows, "2026-05-20"), [
    { id: "inst_3", number: 3, due_date: "2026-06-03" },
    { id: "inst_4", number: 4, due_date: "2026-06-17" }
  ]);
  assert.deepEqual(redatedInstallments(plan(), [inst(4, { due_date: "2026-04-12" })], "2026-12-25"), [{ id: "inst_4", number: 4, due_date: "2027-01-08" }]);
  assert.deepEqual(redatedInstallments(plan(), rows.map((i) => ({ ...i, status: "paid" })), "2026-05-20"), []);
  assert.deepEqual(redatedInstallments(plan(), rows, "not a date"), []);
});

test("a plan still in checkout is held against the ceiling for 35 minutes", () => {
  const now = new Date("2026-03-01T15:00:00Z");
  const pending = (id, minutesAgo, over = {}) => plan({ id, status: "pending", checkout_started_at: new Date(now.getTime() - minutesAgo * 60000).toISOString(), ...over });
  const parts = (id) => [1, 2, 3, 4].map((n) => inst(n, { id: `${id}_${n}`, plan_id: id }));
  const rows = [...parts("a"), ...parts("b"), ...parts("c"), ...parts("d")];
  // The later three payments of each plan opened in the last 35 minutes.
  assert.equal(pendingHoldCents([pending("a", 1)], rows, now), 48750);
  assert.equal(pendingHoldCents([pending("a", 34), pending("b", 35), pending("c", 600)], rows, now), 48750);
  assert.equal(pendingHoldCents([pending("a", 1), plan({ id: "d" }), plan({ id: "b", status: "cancelled" })], rows, now), 48750, "only pending plans");
  // With no checkout time on record, the time the plan was made stands in.
  assert.equal(pendingHoldCents([pending("a", 0, { checkout_started_at: null, created_at: now.toISOString() })], rows, now), 48750);
  assert.equal(pendingHoldCents([], rows, now), 0);
});

test("a second email about a failed payment goes once, on day 7 or the first day after it", () => {
  const i = inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 2, failed_email_sent_at: noonEastern("2026-03-01") });
  assert.equal(secondNoticeDue(i, "2026-03-07"), false);
  assert.equal(secondNoticeDue(i, "2026-03-08"), true);
  // If it could not go on day 7 it goes on the next day it can.
  assert.equal(secondNoticeDue(i, "2026-03-09"), true);
  assert.equal(secondNoticeDue(i, "2026-03-14"), true);
  assert.equal(secondNoticeDue({ ...i, retry_email_sent_at: noonEastern("2026-03-08") }, "2026-03-09"), false, "once");
  assert.equal(secondNoticeDue({ ...i, failed_email_sent_at: null }, "2026-03-08"), false, "needs a first email");
  assert.equal(secondNoticeDue({ ...i, failed_email_sent_at: noonEastern("2026-03-08") }, "2026-03-08"), false, "not the same day as the first");
  assert.equal(secondNoticeDue({ ...i, status: "paid" }, "2026-03-08"), false);
  // Counted from the first try when the charge had to wait.
  const waited = { ...i, first_attempt_at: noonEastern("2026-03-03"), failed_email_sent_at: noonEastern("2026-03-03") };
  assert.equal(secondNoticeDue(waited, "2026-03-09"), false);
  assert.equal(secondNoticeDue(waited, "2026-03-10"), true);
});

test("a plan's status after a payment", () => {
  const paid = (n) => inst(n, { status: "paid" });
  assert.equal(planStatusAfterPayment(plan({ status: "pending" }), [paid(1), inst(2), inst(3), inst(4)]), "active");
  assert.equal(planStatusAfterPayment(plan(), [paid(1), paid(2), paid(3), inst(4)]), "active");
  assert.equal(planStatusAfterPayment(plan(), [paid(1), paid(2), paid(3), paid(4)]), "complete");
  // A paused plan picks up again when no missed payment is left.
  assert.equal(planStatusAfterPayment(plan({ status: "paused" }), [paid(1), paid(2), inst(3), inst(4)]), "active");
  assert.equal(planStatusAfterPayment(plan({ status: "paused" }), [paid(1), paid(2), inst(3, { status: "missed" }), inst(4)]), "paused");
  assert.equal(planStatusAfterPayment(plan(), []), "active");
});

test("a club's shortfall is its share of each missed payment", () => {
  const rows = [
    inst(1, { status: "paid" }),
    inst(2, { status: "missed" }),
    inst(3, { status: "missed", amount_cents: 16251 }),
    inst(4)
  ];
  const s = clubShortfall(rows, 1000);
  assert.equal(s.cap_cents, PLAN_SHORTFALL_CAP_PER_CLUB_CENTS);
  assert.equal(s.sent_cents, 0);
  // 162.50 less 10% is 146.25, and 162.51 less 10% (16.25) is 146.26.
  assert.equal(s.left_cents, 14625 + 14626);
  assert.equal(s.capped, false);
  assert.deepEqual(s.installments.map((i) => [i.number, i.club_share_cents, i.left_cents, i.owed_cents]), [[2, 14625, 14625, 14625], [3, 14626, 14626, 14626]]);
});

test("each plan's share uses the rate that plan was started at", () => {
  const rows = [inst(2, { status: "missed" }), inst(2, { id: "other", plan_id: "plan_2", status: "missed" })];
  const s = clubShortfall(rows, (planId) => (planId === "plan_2" ? 800 : 1000));
  assert.deepEqual(s.installments.map((i) => i.club_share_cents), [14625, 14950]);
});

test("the amount to send for one payment stops at what is left under the cap", () => {
  const rows = [inst(2, { status: "paid", shortfall_sent_cents: 240000 }), inst(3, { status: "missed", amount_cents: 50000 })];
  // Its share is $450, and $100 is left under the cap.
  assert.equal(clubShortfall(rows, 1000).installments[0].owed_cents, 10000);
});

test("a payment the parent made after a cut-short shortfall leaves the club owed the rest", () => {
  const rows = [
    // $450 share, $100 sent because of the cap, then the parent paid.
    inst(2, { status: "paid", amount_cents: 50000, shortfall_sent_cents: 10000 }),
    // Sent in full, then paid: nothing more is owed.
    inst(3, { status: "paid", amount_cents: 50000, shortfall_sent_cents: 45000 }),
    // Paid in the ordinary way.
    inst(4, { status: "paid", amount_cents: 50000 })
  ];
  const s = clubShortfall(rows, 1000);
  assert.equal(s.owed_after_late_payment_cents, 35000);
  assert.deepEqual(s.late.map((i) => [i.number, i.left_cents]), [[2, 35000]]);
  assert.equal(s.left_cents, 0);
});

test("what was already sent comes off what is left", () => {
  const rows = [inst(2, { status: "missed", shortfall_sent_cents: 14625 }), inst(3, { status: "missed", shortfall_sent_cents: 5000 })];
  const s = clubShortfall(rows, 1000);
  assert.equal(s.sent_cents, 19625);
  assert.equal(s.left_cents, 9625);
  assert.deepEqual(s.installments.map((i) => i.left_cents), [0, 9625]);
});

test("the shortfall stops at the cap per club", () => {
  // Fourteen missed payments of $500 at 10%: $450 each, $6,300 in all.
  const rows = Array.from({ length: 14 }, (_, n) => inst(2, { id: `m${n}`, plan_id: `p${n}`, status: "missed", amount_cents: 50000 }));
  const s = clubShortfall(rows, 1000);
  assert.equal(s.left_cents, PLAN_SHORTFALL_CAP_PER_CLUB_CENTS);
  assert.equal(s.capped, true);
  // Exactly at the cap is not cut short.
  const exact = [inst(2, { status: "missed", amount_cents: 250000 })];
  assert.deepEqual([clubShortfall(exact, 0).left_cents, clubShortfall(exact, 0).capped], [250000, false]);
});

test("money sent for a payment the parent later made still counts toward the cap", () => {
  const rows = [
    inst(2, { status: "paid", shortfall_sent_cents: 240000 }),
    inst(3, { status: "missed", amount_cents: 50000 })
  ];
  const s = clubShortfall(rows, 1000);
  assert.equal(s.sent_cents, 240000);
  assert.equal(s.left_cents, 10000);
  assert.equal(s.capped, true);
  assert.equal(s.installments.length, 1);
});

test("no missed payments, nothing owed", () => {
  assert.deepEqual(clubShortfall([inst(1, { status: "paid" }), inst(2)], 1000), {
    cap_cents: PLAN_SHORTFALL_CAP_PER_CLUB_CENTS, sent_cents: 0, left_cents: 0, capped: false, installments: [],
    owed_after_late_payment_cents: 0, late: []
  });
  assert.equal(clubShortfall(null, 1000).left_cents, 0);
});

test("a family with a paused plan cannot start another, whatever the case of the address", () => {
  const plans = [plan({ status: "paused", parent_email: "Parent@Family.invalid " }), plan({ id: "p2", status: "active", parent_email: "other@family.invalid" })];
  assert.equal(familyBlocked("parent@family.invalid", plans), true);
  assert.equal(familyBlocked(" PARENT@family.invalid", plans), true);
  assert.equal(familyBlocked("other@family.invalid", plans), false, "an active plan does not block");
  assert.equal(familyBlocked("new@family.invalid", plans), false);
  assert.equal(familyBlocked("", plans), false);
  assert.equal(familyBlocked(null, plans), false);
  assert.equal(familyBlocked("parent@family.invalid", []), false);
  // Two plans with no address on record are never the same family.
  assert.equal(familyBlocked("", [plan({ status: "paused", parent_email: "" })]), false);
});

test("contact hours are 8 a.m. up to 9 p.m. US Eastern, summer and winter", () => {
  // Winter: Eastern is UTC-5.
  assert.equal(inContactWindow(new Date("2026-01-15T12:59:00Z")), false, "7:59 a.m.");
  assert.equal(inContactWindow(new Date("2026-01-15T13:00:00Z")), true, "8:00 a.m.");
  assert.equal(inContactWindow(new Date("2026-01-16T01:59:00Z")), true, "8:59 p.m.");
  assert.equal(inContactWindow(new Date("2026-01-16T02:00:00Z")), false, "9:00 p.m.");
  assert.equal(inContactWindow(new Date("2026-01-15T05:30:00Z")), false, "half past midnight");
  // Summer: Eastern is UTC-4.
  assert.equal(inContactWindow(new Date("2026-07-15T11:59:00Z")), false, "7:59 a.m.");
  assert.equal(inContactWindow(new Date("2026-07-15T13:00:00Z")), true, "9:00 a.m., when the daily sweep runs");
  assert.equal(inContactWindow(new Date("2026-07-16T01:00:00Z")), false, "9:00 p.m.");
});

test("at most two emails in seven days", () => {
  const now = new Date("2026-03-10T17:00:00Z");
  assert.equal(contactAllowed([], now), true);
  assert.equal(contactAllowed(["2026-03-09T17:00:00Z"], now), true);
  assert.equal(contactAllowed(["2026-03-09T17:00:00Z", "2026-03-05T17:00:00Z"], now), false);
  // One that is a full seven days old has dropped out.
  assert.equal(contactAllowed(["2026-03-09T17:00:00Z", "2026-03-03T17:00:00Z"], now), true);
  assert.equal(contactAllowed(["2026-03-09T17:00:00Z", "2026-03-03T17:00:01Z"], now), false);
  // Outside the hours, never.
  assert.equal(contactAllowed([], new Date("2026-03-10T03:00:00Z")), false);
});

test("the emails already sent about a plan", () => {
  const rows = [
    inst(2, { reminder_sent_at: "a", failed_email_sent_at: "b", retry_email_sent_at: "c" }),
    inst(3, { reminder_sent_at: "d" }),
    inst(2, { plan_id: "plan_2", reminder_sent_at: "not this plan" })
  ];
  assert.deepEqual(planContactTimes(plan({ paused_email_sent_at: "e" }), rows).sort(), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(planContactTimes(plan(), []), []);
});

test("the emails a family has had are counted across all of its plans", () => {
  const mine = plan({ id: "plan_1" });
  const sibling = plan({ id: "plan_2", parent_email: " PARENT@family.invalid" });
  const stranger = plan({ id: "plan_3", parent_email: "other@family.invalid" });
  const rows = [
    inst(2, { reminder_sent_at: "a" }),
    inst(2, { plan_id: "plan_2", failed_email_sent_at: "b" }),
    inst(2, { plan_id: "plan_3", reminder_sent_at: "not this family" })
  ];
  assert.deepEqual(familyContactTimes(mine, [mine, sibling, stranger], rows).sort(), ["a", "b"]);
  assert.deepEqual(familyContactTimes(mine, [], rows), ["a"]);
  // Plans with no address on record are not one family.
  const blank = plan({ id: "plan_4", parent_email: "" });
  assert.deepEqual(familyContactTimes(blank, [blank, plan({ id: "plan_2", parent_email: "" })], rows), []);
});

test("staff can move one untried payment later, once, by up to 14 days and not past the next one", () => {
  const i = inst(3, { due_date: "2026-03-29" });
  const all = [inst(2, { due_date: "2026-03-15" }), i, inst(4, { due_date: "2026-04-12" })];
  assert.deepEqual(dateMoveCheck(plan(), i, "2026-04-05", all), { ok: true });
  assert.deepEqual(dateMoveCheck(plan(), i, "2026-04-11", all), { ok: true });
  assert.ok(dateMoveCheck(plan(), i, "2026-04-12", all).error, "not onto the next payment's date");
  // The last payment has none after it: 14 days is allowed, 15 is not.
  const last = inst(4, { due_date: "2026-04-12" });
  assert.deepEqual(dateMoveCheck(plan(), last, "2026-04-26", [last]), { ok: true });
  assert.ok(dateMoveCheck(plan(), last, "2026-04-27", [last]).error, "15 days is not");
  assert.ok(dateMoveCheck(plan(), { ...i, attempts: 1, attempt_state: "open" }, "2026-04-05", all).error);
  assert.ok(dateMoveCheck(plan(), i, "2026-03-29").error, "the same date is not a move");
  assert.ok(dateMoveCheck(plan(), i, "2026-03-20").error, "never earlier");
  assert.ok(dateMoveCheck(plan(), i, "2026-02-30").error, "a real date");
  assert.ok(dateMoveCheck(plan({ date_moved_at: "2026-03-01T00:00:00Z" }), i, "2026-04-05").error, "one move per plan");
  assert.ok(dateMoveCheck(plan({ status: "paused" }), i, "2026-04-05").error);
  assert.ok(dateMoveCheck(plan(), { ...i, status: "paid" }, "2026-04-05").error);
  assert.ok(dateMoveCheck(plan(), { ...i, status: "failed_retrying", attempts: 1 }, "2026-04-05").error);
  assert.ok(dateMoveCheck(plan(), { ...i, status: "missed" }, "2026-04-05").error);
  assert.ok(dateMoveCheck(plan(), { ...i, plan_id: "plan_2" }, "2026-04-05").error);
});

test("a payment whose charge is not settled holds back the ones after it", () => {
  for (const state of ["open", "error"]) {
    const earlier = inst(2, { due_date: "2026-03-01", attempts: 1, attempt_state: state, last_attempt_at: noonEastern("2026-03-01"), reminder_sent_at: noonEastern("2026-02-27") });
    const next = inst(3, { due_date: "2026-03-15", reminder_sent_at: noonEastern("2026-03-13") });
    assert.equal(heldBack(next, [earlier, next]), true, state);
    assert.deepEqual(installmentsToCharge(plan(), [earlier, next], "2026-03-15"), [], state);
    assert.deepEqual(installmentsToRemind(plan(), [earlier, { ...next, reminder_sent_at: null }], "2026-03-13"), [], state);
    // The unsettled one itself is still made again.
    assert.deepEqual(installmentsToReplay(plan(), [earlier, next], "2026-03-15").map((i) => i.number), [2], state);
  }
  // One not yet tried holds nothing back.
  assert.equal(heldBack(inst(3), [inst(2), inst(3)]), false);
});

test("a reminder claimed today and not sent is left until tomorrow", () => {
  const claimed = inst(2, { due_date: "2026-03-15", reminder_claimed_at: noonEastern("2026-03-13") });
  assert.deepEqual(installmentsToRemind(plan(), [claimed], "2026-03-13"), []);
  assert.deepEqual(installmentsToRemind(plan(), [claimed], "2026-03-14").map((i) => i.number), [2]);
  // Claimed is not sent: it is never charged on a claim alone.
  assert.deepEqual(installmentsToCharge(plan(), [claimed], "2026-03-20"), []);
});

test("the order plans are taken in: charges, then missed payments and pauses, then emails", () => {
  const today = "2026-03-15";
  const reminded = { reminder_sent_at: noonEastern("2026-03-13") };
  assert.equal(planRunPriority(plan(), [inst(2, { due_date: today, ...reminded })], today, false), 1);
  assert.equal(planRunPriority(plan(), [inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-01"), failed_email_sent_at: noonEastern("2026-03-01"), retry_email_sent_at: noonEastern("2026-03-08") })], "2026-03-04", false), 1);
  assert.equal(planRunPriority(plan(), [inst(2, { due_date: "2026-03-14", attempts: 1, attempt_state: "open", last_attempt_at: noonEastern("2026-03-14") })], today, false), 1);
  // Past the grace period: to be marked missed.
  const late = inst(2, { due_date: "2026-02-20", status: "failed_retrying", attempts: 5, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-06"), failed_email_sent_at: noonEastern("2026-02-20"), retry_email_sent_at: noonEastern("2026-02-27") });
  assert.equal(planRunPriority(plan(), [late], today, false), 2);
  assert.equal(planRunPriority(plan(), [inst(2, { status: "missed" })], today, false), 2, "to be paused");
  assert.equal(planRunPriority(plan({ status: "paused" }), [inst(2, { status: "missed" })], today, false), 2, "paused, parent not yet told");
  assert.equal(planRunPriority(plan(), [inst(2, { due_date: "2026-04-01" })], today, true), 2, "paid another way");
  assert.equal(planRunPriority(plan(), [inst(2, { due_date: "2026-03-17" })], today, false), 3);
  assert.equal(planRunPriority(plan(), [inst(2, { due_date: "2026-03-14", status: "failed_retrying", attempts: 1, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-14") })], today, false), 3, "told about the decline");
  // Nothing to do.
  assert.equal(planRunPriority(plan(), [inst(2, { due_date: "2026-04-01" })], today, false), 0);
  assert.equal(planRunPriority(plan({ status: "paused", paused_email_sent_at: noonEastern("2026-03-10") }), [inst(2, { status: "missed" })], today, false), 0);
  assert.equal(planRunPriority(plan({ status: "complete" }), [inst(2, { due_date: today, ...reminded })], today, false), 0);
});

// --- Declines not to be tried again ------------------------------------------

test("the declines that are never tried again on the same card", () => {
  assert.deepEqual(PLAN_NEVER_RETRY_ADVICE_CODES, ["do_not_try_again"]);
  assert.deepEqual([...PLAN_NEVER_RETRY_DECLINE_CODES].sort(), [
    "card_not_supported", "do_not_try_again", "expired_card", "incorrect_number", "invalid_account", "invalid_number",
    "lost_card", "pickup_card", "pin_try_exceeded", "restricted_card", "revocation_of_all_authorizations", "revocation_of_authorization", "stolen_card",
    "stop_payment_order", "transaction_not_allowed"
  ]);
  for (const decline_code of PLAN_NEVER_RETRY_DECLINE_CODES) {
    assert.equal(neverRetryDecline({ type: "card_error", code: "card_declined", decline_code }), true, decline_code);
  }
  // The advice alone is enough, whatever the reason given with it.
  assert.equal(neverRetryDecline({ decline_code: "generic_decline", advice_code: "do_not_try_again" }), true);
  assert.equal(neverRetryDecline({ advice_code: "do_not_try_again" }), true);
  // Every other decline is retried as before.
  for (const decline_code of ["generic_decline", "insufficient_funds", "do_not_honor", "withdrawal_count_limit_exceeded", "processing_error", "issuer_not_available", undefined, null]) {
    assert.equal(neverRetryDecline({ decline_code }), false, String(decline_code));
  }
  for (const advice_code of ["try_again_later", "confirm_card_data", null]) {
    assert.equal(neverRetryDecline({ decline_code: "generic_decline", advice_code }), false, String(advice_code));
  }
  for (const nothing of [null, undefined, "lost_card", {}]) assert.equal(neverRetryDecline(nothing), false);
});

test("a card that must not be tried again is not retried while the plan holds it", () => {
  const card = { stripe_payment_method: "pm_card" };
  const stopped = (over = {}) => inst(2, {
    due_date: "2026-03-01", status: "failed_retrying", attempts: 1, attempt_state: "declined",
    last_attempt_at: noonEastern("2026-03-01"), last_error: cardNotRetriedNote("pm_card"), ...over
  });
  assert.equal(cardNotRetriedNote("pm_card"), "card_not_retried:pm_card");
  assert.equal(retryStoppedForCard(plan(card), stopped()), true);
  for (const day of ["2026-03-04", "2026-03-08", "2026-03-11", "2026-03-15"]) {
    assert.deepEqual(installmentsToRetry(plan(card), [stopped()], day), [], day);
  }
  // Nothing else about the payment changes: it is still past grace on the
  // same day, and the second email is due on the same day.
  assert.deepEqual(installmentsToMarkMissed(plan(card), [stopped()], "2026-03-15"), []);
  assert.deepEqual(installmentsToMarkMissed(plan(card), [stopped()], "2026-03-16").map((i) => i.number), [2]);
  assert.equal(secondNoticeDue(stopped({ failed_email_sent_at: noonEastern("2026-03-01") }), "2026-03-08"), true);
  // With nothing to charge, the plan is taken for its email, or not at all.
  assert.equal(planRunPriority(plan(card), [stopped()], "2026-03-04", false), 3);
  assert.equal(planRunPriority(plan(card), [stopped({ failed_email_sent_at: noonEastern("2026-03-01") })], "2026-03-04", false), 0);
  // The note names the card. A plan that holds another card is not stopped.
  assert.equal(retryStoppedForCard(plan({ stripe_payment_method: "pm_new" }), stopped()), false);
  assert.deepEqual(installmentsToRetry(plan({ stripe_payment_method: "pm_new" }), [stopped()], "2026-03-04").map((i) => i.number), [2]);
  // Any other text in last_error stops nothing.
  for (const last_error of [null, "", "http=500 stripe_type=api_error", cardChangedNote("2026-03-02")]) {
    assert.equal(retryStoppedForCard(plan(card), stopped({ last_error })), false, String(last_error));
  }
  // Only a payment being retried can be stopped.
  assert.equal(retryStoppedForCard(plan(card), stopped({ status: "missed" })), false);
});

test("after the card changes, the retry days still to come are tried and the ones that passed are not made up", () => {
  const changed = (day) => inst(2, {
    due_date: "2026-03-01", status: "failed_retrying", attempts: 1, attempt_state: "declined",
    last_attempt_at: noonEastern("2026-03-01"), last_error: cardChangedNote(day)
  });
  assert.equal(cardChangedNote("2026-03-09"), "card_changed:2026-03-09");
  // Changed on day 8, after day 3 and day 7 passed without a charge.
  assert.equal(retryDue(changed("2026-03-09"), "2026-03-09"), false, "day 3 and day 7 are not made up");
  assert.equal(retryDue(changed("2026-03-09"), "2026-03-10"), false);
  assert.equal(retryDue(changed("2026-03-09"), "2026-03-11"), true, "day 10");
  assert.equal(retryDue(changed("2026-03-09"), "2026-03-15"), true, "day 14");
  assert.equal(retryDue(changed("2026-03-09"), "2026-03-16"), false, "past the grace period");
  // Changed on a retry day itself: that day's retry is still to come.
  assert.equal(retryDue(changed("2026-03-08"), "2026-03-08"), true, "day 7");
  // Changed before any retry day: the schedule is as it always was.
  assert.equal(retryDue(changed("2026-03-02"), "2026-03-03"), false);
  assert.equal(retryDue(changed("2026-03-02"), "2026-03-04"), true, "day 3");
  // A note that is not a date changes nothing.
  assert.equal(retryDue(inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1, last_attempt_at: noonEastern("2026-03-01"), last_error: "card_changed:soon" }), "2026-03-05"), true);
});

// --- A plan on hold for a dispute ----------------------------------------------

test("the notes a disputed payment carries", () => {
  assert.deepEqual(PLAN_DISPUTE_CLOSED_STATUSES, ["won", "lost", "warning_closed", "prevented"]);
  assert.equal(disputeOpenNote("dp_1"), "dispute_open:dp_1");
  assert.equal(disputeClosedNote("dp_1", "lost"), "dispute_closed:dp_1:lost");
  assert.equal(disputeClosedNote("dp_1", "Not A Status"), "dispute_closed:dp_1:closed");
  assert.equal(disputeClosedNote("dp_1", undefined), "dispute_closed:dp_1:closed");
  assert.deepEqual(disputeNote({ last_error: "dispute_open:dp_1" }), { open: true, id: "dp_1", status: null });
  assert.deepEqual(disputeNote({ last_error: "dispute_closed:dp_1:warning_closed" }), { open: false, id: "dp_1", status: "warning_closed" });
  for (const last_error of [null, undefined, "", "card_not_retried:pm_card", "card_changed:2026-03-02", "http=500 stripe_type=api_error"]) {
    assert.equal(disputeNote({ last_error }), null, String(last_error));
  }
  assert.equal(disputeNote(null), null);
});

test("a plan with a disputed payment is not reminded, charged, retried or repeated, whether the dispute is open or over", () => {
  const today = "2026-03-15";
  for (const note of [disputeOpenNote("dp_1"), disputeClosedNote("dp_1", "won"), disputeClosedNote("dp_1", "lost")]) {
    const paid = inst(1, { status: "paid", last_error: note });
    const due = inst(2, { due_date: today, reminder_sent_at: noonEastern("2026-03-13") });
    const soon = inst(2, { due_date: "2026-03-17" });
    const retry = inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-01"), failed_email_sent_at: noonEastern("2026-03-01") });
    const open = inst(2, { due_date: "2026-03-14", attempts: 1, attempt_state: "open", last_attempt_at: noonEastern("2026-03-14") });
    assert.equal(planHeldForDispute(plan(), [paid, due]), true, note);
    assert.deepEqual(disputedInstallments(plan(), [due, paid]).map((i) => i.number), [1]);
    assert.deepEqual(installmentsToCharge(plan(), [paid, due], today), [], note);
    assert.deepEqual(installmentsToRemind(plan(), [paid, soon], today), [], note);
    assert.deepEqual(installmentsToRetry(plan(), [paid, retry], "2026-03-04"), [], note);
    assert.deepEqual(installmentsToReplay(plan(), [paid, open], today), [], note);
    // With nothing to charge or remind, the run has nothing to do for it.
    assert.equal(planRunPriority(plan(), [paid, due], today, false), 0);
    assert.equal(planRunPriority(plan(), [paid, soon], today, false), 0);
    assert.equal(planRunPriority(plan(), [paid, retry], "2026-03-04", false), 0);
    // The same payments on a plan with no dispute.
    const clear = inst(1, { status: "paid" });
    assert.deepEqual(installmentsToCharge(plan(), [clear, due], today).map((i) => i.number), [2]);
    assert.deepEqual(installmentsToRemind(plan(), [clear, soon], today).map((i) => i.number), [2]);
    assert.deepEqual(installmentsToRetry(plan(), [clear, retry], "2026-03-04").map((i) => i.number), [2]);
    assert.deepEqual(installmentsToReplay(plan(), [clear, open], today).map((i) => i.number), [2]);
  }
});

test("a hold for a dispute is for that plan only, and changes nothing else about it", () => {
  const paid = inst(1, { status: "paid", last_error: disputeOpenNote("dp_1") });
  // Another plan's dispute does not hold this one.
  const elsewhere = { ...paid, id: "other_1", plan_id: "plan_2" };
  assert.equal(planHeldForDispute(plan(), [elsewhere, inst(2)]), false);
  assert.equal(planHeldForDispute(plan(), [inst(1, { status: "paid" }), inst(2)]), false);
  assert.equal(planHeldForDispute(null, [paid]), false);
  // A payment that was already being retried still becomes missed on its
  // day, and the plan's status after a payment is worked out as ever.
  const late = inst(2, { due_date: "2026-03-01", status: "failed_retrying", attempts: 1, attempt_state: "declined", last_attempt_at: noonEastern("2026-03-01") });
  assert.deepEqual(installmentsToMarkMissed(plan(), [paid, late], "2026-03-16").map((i) => i.number), [2]);
  assert.equal(planRunPriority(plan(), [paid, late], "2026-03-16", false), 2);
  assert.equal(planStatusAfterPayment(plan(), [paid, inst(2, { status: "paid" }), inst(3, { status: "paid" }), inst(4, { status: "paid" })]), "complete");
  assert.equal(planOutstandingCents(plan(), [paid, inst(2), inst(3), inst(4)]), 48750);
});
