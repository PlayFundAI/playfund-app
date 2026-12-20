#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════════════════════════
   The email a family gets with its payment link, for the demo's preview.

     node demo/emails.mjs            says whether public/app/demo.js is current
     node demo/emails.mjs --write    rewrites the block in public/app/demo.js

   The demo shows this email in a stand-in card. The words must be the real
   ones, so they are not typed here or in demo.js. This script asks the
   Worker itself to send payment links, with every outside service replaced
   by a stand-in on this computer, and keeps the email the Worker hands to
   its mail service. Nothing is sent and nothing leaves this computer: a
   request the stand-in does not expect is refused.

   The club's name and the dues are different in every demo, so the email is
   made with markers in their place. demo.js puts the demo club's name and
   dues where the markers are. The family, the team and the athlete are the
   demo's own made-up ones.

   worker/demo-emails.test.mjs fails when the block in demo.js is not what
   this script makes, so a change to the Worker's email cannot go unnoticed.
   ═══════════════════════════════════════════════════════════════════════════ */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEMO_JS = path.join(here, '..', 'public', 'app', 'demo.js');

// Markers. Letters only, so the Worker's own escaping leaves them alone, and
// dues that no real team has, so the two figures made from them are unique.
// The team has one fee line, named by FEE_MARK, which demo.js repeats once
// for each line of the demo club's own dues.
export const CLUB_MARK = 'PFDEMOCLUBNAME';
export const CODE_MARK = 'PFDEMOCODE';
const DUES_CENTS = 888888800;
export const DUES_MARK = '$8,888,888';
export const QUARTER_MARK = '$2,222,222';
export const FEE_MARK = 'PFDEMOFEELABEL';

export const BEGIN = '  /* DEMO-EMAILS:BEGIN made by demo/emails.mjs from the Worker. Do not edit by hand. */';
export const END = '  /* DEMO-EMAILS:END */';

const ENV = {
  SUPABASE_URL: 'https://database.invalid',
  SUPABASE_ANON_KEY: 'placeholder-not-a-key',
  SUPABASE_SERVICE_KEY: 'placeholder-not-a-key',
  STRIPE_SECRET_KEY: 'placeholder-not-a-key',
  RESEND_API_KEY: 'placeholder-not-a-key',
  APP_URL: 'https://app.invalid/app/'
};

// Asks the Worker to send payment links for a club with one unpaid athlete,
// and returns the one email it tried to send.
export async function buildDemoEmails() {
  const { default: worker } = await import('../worker/index.js');
  const sent = [];
  const refused = [];
  const DB = ENV.SUPABASE_URL + '/rest/v1';
  const answers = [
    [ENV.SUPABASE_URL + '/auth/v1/user', () => ({ id: 'u-demo-club-admin' })],
    [DB + '/user_profiles', () => [{ role: 'club_admin', club_id: 'c-demo' }]],
    [DB + '/clubs', () => [{ id: 'c-demo', name: CLUB_MARK, code: CODE_MARK, fee_agreed_at: '2026-11-01T00:00:00.000Z', stripe_account_id: 'acct_placeholder' }]],
    ['https://api.stripe.com/v1/accounts/acct_placeholder', () => ({ charges_enabled: true })],
    [DB + '/teams', () => [{ id: 't-14u', name: '14U Select', dues_cents: DUES_CENTS, fees: [{ label: FEE_MARK, amount: DUES_CENTS / 100 }] }]],
    [DB + '/athletes', () => [{ id: 'a-marcus-bell', name: 'Marcus Bell', parent_email: 'ana.bell@example.com', payment_status: 'unpaid' }]],
    [DB + '/suppressed_emails', () => []],
    [DB + '/events', () => [{}]],
    ['https://api.resend.com/emails', (init) => { sent.push(JSON.parse(init.body)); return { id: 'email_placeholder' }; }]
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    for (const [prefix, answer] of answers) {
      if (url.startsWith(prefix)) {
        return new Response(JSON.stringify(answer(init)), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    refused.push(url);
    throw new Error('refused: ' + url);
  };
  let status;
  try {
    const res = await worker.fetch(new Request('https://worker.invalid/club/c-demo/send-payment-links', {
      method: 'POST',
      headers: { Authorization: 'Bearer placeholder-not-a-token' }
    }), ENV, { waitUntil() {} });
    status = res.status;
  } finally {
    globalThis.fetch = realFetch;
  }
  if (refused.length) throw new Error('The Worker tried to reach something this script does not answer: ' + refused.join(', '));
  if (status !== 200 || sent.length !== 1) throw new Error(`Expected one email from the Worker, got ${sent.length} (status ${status}).`);
  const mail = sent[0];
  for (const mark of [CLUB_MARK, DUES_MARK, QUARTER_MARK, FEE_MARK]) {
    if (!mail.html.includes(mark)) throw new Error(`The payment link email no longer holds ${mark}. Fix the markers in demo/emails.mjs and where demo.js fills them in.`);
  }
  return { paymentLink: { from: mail.from, to: mail.to[0], subject: mail.subject, html: mail.html } };
}

// The block as it stands in demo.js: one statement between two marker
// comments. "<" is written as an escape so the one-file build, which puts
// demo.js inside a script tag, never meets a closing tag in it.
export function blockFor(emails) {
  return BEGIN + '\n  var DEMO_EMAILS = ' + JSON.stringify(emails).replace(/</g, '\\u003C') + ';\n' + END;
}
export function blockIn(source) {
  const from = source.indexOf(BEGIN);
  const to = source.indexOf(END);
  if (from === -1 || to === -1 || to < from) return null;
  return source.slice(from, to + END.length);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const source = await readFile(DEMO_JS, 'utf8');
  const have = blockIn(source);
  if (have == null) { console.error('public/app/demo.js has no DEMO-EMAILS block.'); process.exit(1); }
  const want = blockFor(await buildDemoEmails());
  if (have === want) { console.log('public/app/demo.js already holds the Worker\'s email.'); process.exit(0); }
  if (!process.argv.includes('--write')) { console.error('The email in public/app/demo.js is not the Worker\'s. Run: node demo/emails.mjs --write'); process.exit(1); }
  await writeFile(DEMO_JS, source.replace(have, () => want), 'utf8');
  console.log('public/app/demo.js now holds the Worker\'s email.');
}
