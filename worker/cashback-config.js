// Cash back for the founding clubs and their families.
//
// These are the only numbers to change when an offer changes. The arithmetic
// lives in cashback.js. Setting a percentage to 0 switches that offer off:
// the Worker then reports no offer and the page shows nothing.
//
// The same numbers are written out in the home page, the app's FAQ and the
// Terms of Service. Change them all together.
//
// Percentages are fractions (0.01 is 1%). Amounts are in cents.

// PlayFund Cash, for families: a percentage of what a family paid for
// registration through PlayFund, however they paid, up to a cap per family.
export const FAMILY_CASHBACK_PERCENT = 0.01;
export const FAMILY_CASHBACK_CAP_CENTS = 1000;

// Founding Club Cash Back: a percentage of the dues a club's families paid
// in installments, sent to the club after its first season.
export const FOUNDING_CLUB_CASHBACK_PERCENT = 0.01;

// How long a club's first season lasts for Founding Club Cash Back, counted
// in months from the club's first payment through PlayFund. Installment
// payments made after that earn the club nothing.
export const FOUNDING_SEASON_MONTHS = 12;

// Family cash back is sent as a partial refund, and the processor refuses a
// refund on a bank or installment payment more than REFUND_WINDOW_DAYS after
// the payment. The staff list shows a send-by date SEND_BY_MARGIN_DAYS
// before that, on every payment: the method on record does not reliably
// tell a bank payment from a card one.
export const REFUND_WINDOW_DAYS = 180;
export const SEND_BY_MARGIN_DAYS = 30;

// The label put on a refund or transfer at the processor once a person has
// sent it as cash back. The processor is the record of what was sent: the
// staff list reads these labels back and keeps no record of its own.
export const CASHBACK_LABEL = "playfund_cashback";

// Which wording of the offers a payment was made under. It rides along on
// the payment at the processor, so a promise can be reconstructed later.
// Change the numbers or the published terms and this together.
export const CASHBACK_OFFER_VERSION = "2026-12-03";
