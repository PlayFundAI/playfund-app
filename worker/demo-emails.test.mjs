// Checks that the email the demo shows is the email the Worker sends.
//
// The demo's guide shows a family's payment link email in a stand-in card.
// The email is kept as a block in public/app/demo.js, made by
// demo/emails.mjs, which asks this Worker to send payment links with every
// outside service replaced by a stand-in. If the Worker's email changes and
// the block is not made again, the first test here fails.
//
// Nothing here touches a real service. A request the stand-in does not
// expect is refused. All keys, ids and addresses are made-up placeholders.
//
//   node --test                              from the repo root
//   node demo/emails.mjs --write             makes the block again
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildDemoEmails, blockFor, blockIn, DEMO_JS, CLUB_MARK, CODE_MARK, DUES_MARK, QUARTER_MARK, FEE_MARK } from "../demo/emails.mjs";

const demoSource = readFileSync(DEMO_JS, "utf8");
const emails = await buildDemoEmails();

test("the email in demo.js is the one the Worker sends", () => {
  const have = blockIn(demoSource);
  assert.notEqual(have, null, "public/app/demo.js has no DEMO-EMAILS block");
  assert.equal(have, blockFor(emails), "The Worker's payment link email has changed. Run: node demo/emails.mjs --write");
});

test("the payment link email is addressed and titled as the demo expects", () => {
  const mail = emails.paymentLink;
  assert.equal(mail.to, "ana.bell@example.com");
  assert.equal(mail.subject, `Marcus Bell is confirmed, you can now pay for ${CLUB_MARK}`);
  assert.equal(mail.from, `${CLUB_MARK} via PlayFund <admin@playfundai.com>`);
});

test("demo.js fills in every marker the email holds, and no other", () => {
  // What demo.js replaces, read from its own feeRows and fillMarks.
  const fill = demoSource.slice(demoSource.indexOf("function feeRows("), demoSource.indexOf("function hideEmail("));
  const filled = [...fill.matchAll(/\.split\('([^']+)'\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(filled, [CLUB_MARK, CODE_MARK, DUES_MARK, QUARTER_MARK, FEE_MARK].sort());
  // Once they are filled in, nothing of a marker is left in the email.
  let html = emails.paymentLink.html;
  for (const mark of filled) html = html.split(mark).join("");
  assert.equal(/PFDEMO|8,888,888|2,222,222/.test(html), false, "a marker is left in the email after demo.js has filled it in");
});

test("the block cannot end the script tag the one-file demo puts it in", () => {
  assert.equal(blockFor(emails).includes("<"), false);
});
