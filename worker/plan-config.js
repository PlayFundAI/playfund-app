// The four-payment plan run by PlayFund for a club.
//
// These are the only numbers to change when the plan changes. The arithmetic
// lives in plan.js, and the routes and the daily sweep in index.js read both.
//
// The plan is off for every club until staff switch it on for that club
// (clubs.playfund_plan_enabled).
//
// Amounts are in cents. Days are calendar days in US Eastern time.
import { KLARNA_MAX_AMOUNT_CENTS } from "./fee-config.js";

// A plan is always this many payments, counting the first, which is taken
// when the parent registers.
export const PLAN_PAYMENTS = 4;

// Days between one payment and the next.
export const PLAN_SPACING_DAYS = 14;

// The plan is not offered for dues above this amount.
export const PLAN_MAX_AMOUNT_CENTS = KLARNA_MAX_AMOUNT_CENTS;

// The smallest single payment the processor will take.
export const PLAN_MIN_PAYMENT_CENTS = 50;

// A reminder goes out this many days before each automatic charge.
export const PLAN_REMINDER_LEAD_DAYS = 2;

// When an automatic charge does not go through, it is tried again this many
// days after the due date.
export const PLAN_RETRY_DAYS = [3, 7, 10, 14];

// A declined charge is not tried again on the same saved card when the
// processor's answer says the card must not be used again for it. Its error
// carries advice_code and decline_code. Either one being listed here is
// enough. The retry days above then pass without a charge, until the parent
// saves a different card or pays through the link.
export const PLAN_NEVER_RETRY_ADVICE_CODES = ["do_not_try_again"];
export const PLAN_NEVER_RETRY_DECLINE_CODES = [
  "lost_card",
  "stolen_card",
  "pickup_card",
  "restricted_card",
  "revocation_of_authorization",
  "revocation_of_all_authorizations",
  "stop_payment_order",
  "transaction_not_allowed",
  "incorrect_number",
  "invalid_account",
  "card_not_supported",
  // The same card number and expiry cannot succeed later.
  "expired_card",
  "invalid_number",
  // The processor's own next step for this one is another card.
  "pin_try_exceeded",
  // An older spelling of the advice, sent as a decline code.
  "do_not_try_again"
];

// While a payment of a plan is under dispute at the processor, the plan is
// on hold: no reminder goes out and nothing is charged or retried on it
// automatically. A dispute with one of these statuses is over. The hold
// outlasts it, until staff resume the plan.
export const PLAN_DISPUTE_CLOSED_STATUSES = ["won", "lost", "warning_closed", "prevented"];

// The card brands the pay link's checkout page does not take for a payment
// that is missed. The names are the processor's.
export const PLAN_MISSED_PAYMENT_BRANDS_BLOCKED = ["american_express"];

// A second email about a payment that did not go through is sent on this day
// after the due date, and on no other.
export const PLAN_SECOND_NOTICE_DAY = 7;

// A payment still unpaid this many days after its due date is missed, and
// the plan is paused.
export const PLAN_GRACE_DAYS = 14;

// The most that can be unpaid across every plan at every club. A new plan is
// refused if its later payments would take the total over this.
export const PLAN_TOTAL_OUTSTANDING_CEILING_CENTS = 500000;

// The most PlayFund sends one club to make up for missed payments.
export const PLAN_SHORTFALL_CAP_PER_CLUB_CENTS = 250000;

// A checkout page for a plan payment stays open this long, the shortest the
// processor allows plus a minute to spare. A plan whose first checkout was
// opened within PLAN_PENDING_HOLD_MINUTES still counts toward the ceiling
// above, because that checkout can still be paid.
export const PLAN_CHECKOUT_SECONDS = 31 * 60;

// When a payment that was being retried is paid, a later payment due within
// this many days (or already past) is moved on, so two payments never land
// together.
export const PLAN_REDATE_WITHIN_DAYS = 3;

// A payment whose charge could not be made, or whose outcome could not be
// checked, on this many daily runs in a row is listed for staff.
export const PLAN_STUCK_RUNS = 3;
export const PLAN_PENDING_HOLD_MINUTES = 35;

// The platform limits how many outgoing requests one run of the Worker may
// make. The plan's run counts its own (database, processor, email) and
// stops starting new plans before the limit, leaving the rest for the next
// run that day. The default fits the platform's smallest limit; the
// PLAN_RUN_REQUEST_BUDGET setting raises it where the limit is higher.
export const PLAN_RUN_REQUEST_BUDGET_DEFAULT = 45;
// Kept free before a plan is started: the most one plan is expected to need.
export const PLAN_RUN_PLAN_RESERVE = 15;
// Kept free for reading which families were emailed lately, until that has
// been read.
export const PLAN_RUN_HISTORY_RESERVE = 3;
// Kept free to the end, for the email to staff about the run.
export const PLAN_RUN_ALERT_RESERVE = 2;

// Emails about a plan are sent only between these hours, US Eastern time
// (from 8 a.m. up to 9 p.m.), and at most PLAN_MAX_CONTACTS of them to one
// family in any PLAN_CONTACT_PERIOD_DAYS days. Receipts are not counted.
export const PLAN_CONTACT_START_HOUR = 8;
export const PLAN_CONTACT_END_HOUR = 21;
export const PLAN_MAX_CONTACTS = 2;
export const PLAN_CONTACT_PERIOD_DAYS = 7;

// Staff can move one unpaid payment's date later, once per plan, by up to
// this many days. The amounts never change.
export const PLAN_DATE_MOVE_MAX_DAYS = 14;

// Which wording of the plan terms a parent agreed to. It is stored on the
// plan. Change the published terms and this together.
export const PLAN_TERMS_VERSION = "2026-12-21";

// The label put on a transfer at the processor once a person has sent it to
// a club to make up for a missed payment.
export const PLAN_SHORTFALL_LABEL = "playfund_plan_shortfall";

// Paying a club in full at the start. For a club with this switched on
// (clubs.plan_upfront_enabled, off for every club until staff turn it on),
// the club's share of the three later payments is sent to it when the
// parent makes the first. Those payments then stay with PlayFund as the
// parent makes them, and PlayFund carries the loss if one is never made.
// What is unpaid across every plan is already held under
// PLAN_TOTAL_OUTSTANDING_CEILING_CENTS, which is the most that can be at
// risk this way. This is the label put on that transfer at the processor.
export const PLAN_ADVANCE_LABEL = "playfund_plan_advance";
