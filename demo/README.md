# PlayFund demo

Demo mode shows the real app screens on made-up data. Nothing done in it is
saved, and nothing is sent to PlayFund's servers.

## Start the demo

From the repository root:

```bash
npx -y serve -c ../demo/serve.json -l 4173 public
```

Then open:

```
http://localhost:4173/app/?demo=1&guide=1
```

Start the server with `demo/serve.json` as shown. It keeps every address
exactly as typed, so the `demo` part of the address always reaches the page.

With `&guide=1` a panel in the corner walks through thirty-three steps, one
season in order:

1. The club sets itself up: the registration form, the email link and
   password, signing in, and handing its bank details to our payment partner.
2. It adds a team, with season dates, a payment deadline and the lines the
   dues consist of.
3. It adds an athlete with a parent email, then pastes in the rest of the
   roster from a sheet.
4. It sends payment links to its families.
5. The email a family gets (see below).
6. The family opens its link, sees what the dues cover and its PlayFund Cash,
   and pays in full or in installments.
7. The club's dashboard mid-season: the payout, who has paid, the Founding
   Club Bonus, an athlete waiting for approval, the roster, reminders and
   inviting a coach.
8. A family that is not approved, and the club's 4-payment plan.
9. The app's FAQ.

The set-up steps show the demo club as a new club: no bank connected, no team
and no athlete until the steps add them. From the mid-season dashboard on it
is the same club with its full roster. The team and athlete the new club adds
are the ones the family steps then use.

### The email preview

The guide shows the payment link email in a card marked as a stand-in for a
family's inbox. The words are the Worker's own, not a copy typed for the
demo. `demo/emails.mjs` asks the Worker to send payment links, with every
outside service replaced by a stand-in on this computer, and keeps the email
the Worker hands to its mail service. That email sits in a marked block in
`public/app/demo.js`, with markers where the club's name and dues go, so the
served demo and the one-file build both show it with no build step. The links
in the preview cannot be clicked, and no email is sent.

`worker/demo-emails.test.mjs` runs with `node --test` and fails when the block
is not what the Worker sends. When it fails, make the block again:

```
node demo/emails.mjs --write
```

| Key | Does |
|---|---|
| `→` or space | Next step |
| `←` | Back |
| `R` | Start again |
| `G` | Hide or show the panel |
| `1` to `9` | Jump to one of the first nine steps |
| `S` | Open or close the section guide, a list of the sections to jump to. The ☰ button on the panel does the same |
| `I` | Show or hide each step's longer lines |

The panel shows the step number, one line and back and next arrows, which
can be clicked. Press `I` for each step's supporting line, a line naming what
is on screen and the list of keys. `&guide=full` in place of `&guide=1` opens
the demo with those showing.

If a button has focus, space presses that button, so use `→` after clicking
one.

Leave `&guide=1` off to click around without the panel. Reloading the page
starts the demo again from the beginning.

To show a club's own name and numbers:

```
http://localhost:4173/app/?demo=1&guide=1&club=Northside+Select&city=Charlotte,+NC&dues=1200&athletes=64
```

The full list of options is at the top of `public/app/demo.js`.

Two options work only on a server on this computer: `&chrome=0`, which hides
the badge for screenshots, and `&fee=`, which changes the club's rate (the
one-file demo below takes `--fee` too). On any other address the badge always
shows and the rate is the default.

## Check it is really demo mode

Look for both of these before touching anything:

- A dark green badge in the top left corner that reads "DEMO · NO LIVE DATA".
- A browser tab titled "PlayFund · demo".

If either is missing, stop and open the address above again, in a new tab.
Adding `demo` to the address of a tab that already has the app open does
nothing until the page reloads.

If demo mode cannot start, the page shows one line, "Demo mode could not
start, so nothing was loaded.", and the app does not open. A demo that has
not started after 15 seconds shows the same line. Reload to try again.

## What leaves the page in demo mode

- Calls to PlayFund's servers and database are answered on the page from
  made-up data. None are sent.
- The payment processor's code does not run. The page's security policy
  blocks it, and stand-in sheets marked "STAND-IN" are shown in its place. No
  card is charged.
- The served demo can still ask the processor's servers for its two script
  files, because the browser looks ahead for files before the policy is in
  place. The files are not run. The request names the site but not the page
  address, so it carries no club name and no figures. The one-file demo below
  does not make this request.
- Fonts are loaded from Google Fonts.

Where the real app would send an email, the demo shows a short notice saying
that none was sent and nothing was saved.

## Build the deck

With the server above running:

```bash
node demo/capture.mjs
node demo/capture.mjs --club "Northside Select" --city "Charlotte, NC" --dues 1200 --athletes 64
```

This writes one PNG per screen and `playfund-demo.pdf` into `demo/out/`, which
is not committed. `--deck-only` rebuilds the PDF from the PNGs already there.
`--only club-send` re-shoots one slide.

## Build the one-file demo

```bash
node demo/build-walkthrough.mjs
node demo/build-walkthrough.mjs --club "Northside Select" --city "Charlotte, NC" --dues 1200 --athletes 64 --out northside.html
```

This writes `demo/out/playfund-walkthrough.html`, the whole demo in one file
that opens with a double-click. No server is needed. Demo mode is always on
in this file, and the same check applies: look for the badge.
