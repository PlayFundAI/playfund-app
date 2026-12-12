// Checks that the Terms of Service and the privacy policy say what the
// 4-payment plan does, with the numbers in plan-config.js, and keep to the
// rules for how the plan is written about.
//
//   node --test                               from the repo root
//   node --test worker/plan-documents.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PLAN_PAYMENTS, PLAN_SPACING_DAYS, PLAN_GRACE_DAYS, PLAN_REMINDER_LEAD_DAYS,
  PLAN_DATE_MOVE_MAX_DAYS, PLAN_SHORTFALL_CAP_PER_CLUB_CENTS, PLAN_TERMS_VERSION
} from "./plan-config.js";

const read = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8");
const terms = read("terms-of-service.html");
const privacy = read("privacy-policy.html");

// The words of a document, without its markup or its style rules.
const words = (html) => html
  .slice(Math.max(0, html.indexOf("<body")))
  .replace(/<[^>]+>/g, " ")
  .replace(/&middot;/g, "·")
  .replace(/\s+/g, " ");
const sentences = (html) => words(html).split(/(?<=[.?!])\s+/);

// One section of the Terms: from its heading to the next one.
const section = (id) => {
  const start = terms.indexOf(`<h2 id="${id}">`);
  assert.ok(start > 0, `the Terms have a section with id ${id}`);
  const end = terms.indexOf("<h2", start + 4);
  return words(terms.slice(start, end));
};

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six"];
const dollars = (cents) => "$" + (cents / 100).toLocaleString("en-US");

test("the Terms have the plan's section for parents and its section for clubs", () => {
  const parent = section("payment-plan");
  const club = section("payment-plan-clubs");
  assert.match(parent, /^\s*\d+\. The 4-payment plan /);
  assert.match(club, /^\s*\d+\. The 4-payment plan: terms for clubs /);
  for (const said of [
    "The payments are owed to your club",
    "you authorize PlayFund to charge the card",
    "Withdrawing your authorization",
    "There is no interest and there are no fees",
    "You can always pay in full"
  ]) assert.ok(parent.includes(said), `parents are told: ${said}`);
  for (const said of [
    "Your club appoints PlayFund as its agent to collect them",
    "Your club is paid as each payment is made",
    "it is not insurance",
    "PlayFund does not take over the family's debt",
    "Plans already running continue"
  ]) assert.ok(club.includes(said), `clubs are told: ${said}`);
});

test("the headings are numbered in order, and the links other pages use still land", () => {
  const numbers = [...terms.matchAll(/<h2[^>]*>(\d+)\. /g)].map((m) => Number(m[1]));
  assert.deepEqual(numbers, numbers.map((_, i) => i + 1));
  assert.match(terms, /<h2 id="cash-back">\d+\. Founding club offers<\/h2>/);
  // Every "section N" names the section it means.
  const heading = (n) => (terms.match(new RegExp(`<h2[^>]*>${n}\\. ([^<]+)</h2>`)) || [])[1];
  const refs = [...words(terms).matchAll(/[Ss]ection (\d+)/g)].map((m) => Number(m[1]));
  assert.ok(refs.length > 0);
  for (const n of refs) assert.ok([6, 7, 10].includes(n), `section ${n} is one the plan's wording points at`);
  assert.equal(heading(6), "The 4-payment plan");
  assert.equal(heading(7), "Refunds and cancellations");
  assert.equal(heading(10), "The 4-payment plan: terms for clubs");
});

test("the plan's numbers in the Terms are the ones in plan-config.js", () => {
  const parent = section("payment-plan");
  const club = section("payment-plan-clubs");

  assert.equal(PLAN_PAYMENTS, 4, "the documents call it the 4-payment plan");
  assert.ok(parent.includes(`split into ${NUMBER_WORDS[PLAN_PAYMENTS]} payments`));
  assert.ok(parent.includes(`The other ${NUMBER_WORDS[PLAN_PAYMENTS - 1]} follow ${PLAN_SPACING_DAYS} days apart`));
  const later = Array.from({ length: PLAN_PAYMENTS - 1 }, (_, i) => (i + 1) * PLAN_SPACING_DAYS);
  assert.ok(parent.includes(`${later.slice(0, -1).join(", ")} and ${later.at(-1)} days after the first`));

  assert.ok(parent.includes(`a reminder ${NUMBER_WORDS[PLAN_REMINDER_LEAD_DAYS]} days before each automatic charge`));
  assert.ok(parent.includes(`try the card again during the ${PLAN_GRACE_DAYS} days after that date`));
  assert.ok(parent.includes(`try the card again over the following ${PLAN_GRACE_DAYS} days`));
  assert.ok(club.includes(`try the card again over the following ${PLAN_GRACE_DAYS} days`));
  assert.ok(parent.includes(`once per plan, by up to ${PLAN_DATE_MOVE_MAX_DAYS} days`));
  assert.ok(parent.includes(`These plan terms are version ${PLAN_TERMS_VERSION}.`));

  const cap = dollars(PLAN_SHORTFALL_CAP_PER_CLUB_CENTS);
  assert.equal(cap, "$2,500");
  assert.ok(club.includes(`The most we pay one club this way is ${cap} in total.`));
  // No other dollar figure is given for the plan.
  for (const part of [parent, club]) {
    for (const m of part.matchAll(/\$[\d,]+/g)) assert.equal(m[0], cap);
  }
});

test("neither document promises a payout, mentions a credit check, or talks of collections", () => {
  // The only uses of the word guarantee: PlayFund does not guarantee a
  // club's season or program. Neither is about a payout.
  const GUARANTEE = [
    /does not lend money, charge interest, or guarantee a club's season or program\./,
    /We do not guarantee that a club's program will run as described/
  ];
  // The only use of the word collections: we don't pass a family on to one.
  const COLLECTIONS = [/we don't pass their details to a collections agency\./];

  for (const [name, html] of [["Terms", terms], ["privacy policy", privacy]]) {
    for (const s of sentences(html)) {
      if (/guarantee/i.test(s)) assert.ok(GUARANTEE.some((re) => re.test(s)), `${name}: "${s}"`);
      if (/collections|debt collect/i.test(s)) assert.ok(COLLECTIONS.some((re) => re.test(s)), `${name}: "${s}"`);
      assert.ok(!/credit check|credit bureau|credit report|credit scor/i.test(s), `${name}: "${s}"`);
      assert.ok(!/legal action|lawsuit/i.test(s), `${name}: "${s}"`);
    }
  }
  assert.equal((words(terms).match(/guarantee/gi) || []).length, 2);
  assert.equal((words(terms).match(/collections/gi) || []).length, 1);
  assert.ok(!/guarantee|collections/i.test(words(privacy)));

  // The plan's own sections say nothing about credit, and state no number
  // of days for a payout.
  for (const id of ["payment-plan", "payment-plan-clubs"]) {
    const part = section(id);
    assert.ok(!/credit/i.test(part), `${id} says nothing about credit`);
    assert.ok(!part.includes("—"), `${id} has no em dash`);
    for (const s of part.split(/(?<=[.?!])\s+/)) {
      if (/\bpaid\b.*\bclub\b|\bclub\b.*\bpaid\b|payout/i.test(s)) assert.ok(!/\d+\s+(business\s+)?days?/i.test(s), `no number of days for a payout: "${s}"`);
    }
  }
});

test("the privacy policy says what is kept for a plan and which emails are always sent", () => {
  const text = words(privacy);
  for (const said of [
    "we keep the plan's schedule and the state of each payment, the time you agreed to the plan, and the version of the plan terms you agreed to",
    "We keep Stripe's reference to that saved card, never the card number",
    "even if they have unsubscribed from other reminders",
    "the club can see the plan's status"
  ]) assert.ok(text.includes(said), said);
  const dates = [...privacy.matchAll(/Last updated ([^<]+)</g)].map((m) => m[1]);
  assert.equal(dates.length, 2);
  assert.equal(dates[0], dates[1]);
  const termsDates = [...terms.matchAll(/Last updated ([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(termsDates, dates);
});
