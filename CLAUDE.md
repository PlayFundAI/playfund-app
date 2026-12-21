# PlayFund — project context

Read this before making changes. It captures decisions already made so they don't get re-litigated in code.

## What this is

A payments platform for youth sports clubs. Clubs get registration money upfront; parents can pay in full or in installments. Where a club has it turned on, a family the installment provider does not approve can pay in four payments on a plan we run for the club. Currently pre-pilot.

## Locked decisions for the pilot

- **Klarna carries the credit risk on its own installments.** Klarna approves, funds, and carries non-payment on them. We do not underwrite or fund them, and we do not cover a default on them.
- **The 4-payment plan is the club's plan, and we run it.** Decided 2026-12-11. It is for a family Klarna does not approve, at a club that has it on. It is off for every club until staff turn it on for that club. Always 4 payments, counting the first at registration. No fee of any kind to the parent, ever, and the same price as paying in full. The parent owes the club and we collect for the club. We do no credit scoring and no approval step, and copy never says "no credit check". Charges are automatic, with a reminder before every one, and the parent can always pay by the link instead. When a payment stays missed, we pay the club its share of it, up to the limit per club in `worker/plan-config.js`. We never take over the family's debt. Copy never mentions collections, credit reporting or legal action, and never claims anything about credit. The numbers live in `worker/plan-config.js`, and the app, its FAQ, the Terms of Service and the plan emails repeat them: change all of them together, along with the terms version when the published plan terms change. What we pay a club for a missed payment is sent by a person at the payment processor, like cash back. Code works out what is owed and never moves money.
- **A club can be paid in full at the start of a 4-payment plan.** Decided 2026-12-21. Off for every club until staff turn it on for that club (`clubs.plan_upfront_enabled`), and it only changes plans started while it is on. When the parent makes the first payment, the club is also sent its share of the other three from our balance at the payment processor. Those three payments are then owed to us, not the club, and we keep them as the parent makes them. We carry the loss if one is never made, and the club does not pay it back. The parent is told who the later payments are owed to before agreeing. This is the one place code moves money: a single transfer per plan, made by the Worker. If it cannot be made, the club is paid as each payment is made, as on any other plan, and staff are emailed. The three rules above still hold without exception: 4 payments, no fee to the parent, same price. What is unpaid across every plan stays under the ceiling in `worker/plan-config.js`. What happens to that money when an athlete leaves is in the club's own agreement and is not decided in code.
- **A refund follows the club's policy, and our fee follows the season start date.** Decided 2026-12-13. Whether a family gets a refund, and how much, follows the club's own cancellation and refund policy. The club decides and tells us the amount; we process it, back to the payment method the family used. A family asks its club, or emails admin@playfundai.com and we pass it to the club. If the family cancels before the team's season start date, we return our fee on the refunded amount, so the club gives back no more than it was paid. If the cancellation is on or after the season start date, we keep our fee, and the whole refunded amount, including the part that was our fee, comes out of the club's share. Three points were settled on 2026-12-18. The cancellation date is the day the club and PlayFund agree the cancellation, and that is the date compared with the season start date. A team with no season start date set is treated as already started, so we keep our fee. If an athlete leaves after we have paid the club its share of a missed plan payment, the club returns that amount to us, and we ask the club for it. On a 4-payment plan, cancelling stops the automatic charges still to come, payments already made are refunded or not under the same rule as any other payment, and payments not yet made are no longer owed once the club agrees the athlete has left. Refunded and disputed amounts are still recovered from the club as section 7 of the Terms describes, with the one exception for a missed plan payment. Section 7, the plan's two sections of the Terms, the plan agreement screen, the checkout screen and the app's FAQ repeat this: change all of them together. A refund is made by a person at the payment processor. Code never refunds.
- **Club-adopting go-to-market.** Clubs onboard, we run registration and payments for them.
- **Any ticket size accepted** ($250–$2,000+). Segment learning is a pilot output, not a precondition.
- **The parent is always the named borrower. Never the child.** No financing agreement is ever in a minor's name.
- **Clubs are paid out daily and automatically by the payment processor.** Decided 2026-11-26. Copy may say a club is paid up front. It never states a number of days or uses the word guarantee about payout timing; use "expected" or "typically". A payout date shown to a club is the processor's own, never one we work out. The numbers that place deadlines and notes live in `worker/timing-config.js`.
- **Every family gets cash back, and founding clubs get a bonus at the start.** Family cash back decided 2026-12-03, and since 2026-12-19 it is for families at every club on PlayFund, not only founding clubs; the Founding Club Bonus decided 2026-12-11, replacing the earlier 1% of installment dues after the first season. A family gets 1% of its registration back, up to $10 per family, however it pays. A founding club gets one Founding Club Bonus: 1% of its projected installment dues for its first season, up to $750. Projected installment dues are 20% of the dues the club expects to collect in that season, so a club expecting $130,000 gets $260. PlayFund staff set the projection on the club (`clubs.projected_dues_cents`). The bonus is sent once the club's payouts are connected and its first family payment has succeeded, and it is not taken back if the projection turns out high. Copy never states a number of days or uses the word guarantee about when it is sent. The standard club rate on installments is 10%. The numbers live in `worker/cashback-config.js`, and the home page, the app's FAQ and the Terms of Service repeat them: change all of them together. The bonus and cash back are sent by a person at the payment processor. Code works out what is owed and never moves money. The processor is the only record of what was sent: a person sends it there, then marks it sent in the staff screen, which labels it at the processor. Refunds and disputes are read from the processor too.

## Design reference

`/design-reference/playfund-portal.html` is the source of truth for product design — what screens exist and why. It contains three sections:
1. Parent registration + payment flow (5 screens, including the declined-parent fork)
2. Club dashboard (payout amount, athlete ledger)
3. Club onboarding (5 screens, signup through sending the registration link)

**Flows, copy intent, and product decisions in that file still stand** — each traces to survey
data, an operator interview, or a competitor teardown, and the annotation panels explain why. What
screens exist, what they say, and in what order: match it, don't redesign it.

**Visual language is now set by `public/index.html`, the marketing site** — decided 2026-09-18,
superseding this file on appearance only. The app had drifted: 27 uppercase rules against the
marketing site's zero, green-tinted greys against its neutral ones, no spacing scale. A club that
arrives from playfundai.com and signs in should not feel like it moved to a different product.

So when the two disagree: **design reference wins on what and why, marketing site wins on how it
looks.**

Other reference files in the same folder document the flows and pilot structure.

## Non-negotiable constraints

- **Stripe handles all card data.** Never store, log, or transmit raw card numbers, CVVs, or bank details in our own code or database.
- **Stripe Connect handles club KYC and payouts.** Don't build custom KYC.
- **Minors' data is sensitive.** Store the minimum necessary about athletes (name, team, age group). No photos, no addresses, no birthdates unless genuinely required.
- **No hardcoded secrets.** API keys go in environment variables, never in committed code.
- **Never claim a BNPL product doesn't affect credit** in user-facing copy. That varies by product and provider and is unverified.

## Product principles from research

- **No forced account creation for parents.** Roughly a quarter of users abandon at forced registration, and it collides with the app-fatigue complaint that dominated our parent survey.
- **Multi-step checkout with a progress bar**, not one page. Best practice flips on ticket size, and ours are high.
- **Show the payment split at the price** ("$X/month" under the total), not buried behind a payment-method selector.
- **Multiple children register in one flow on one combined plan.** No caps, no minimums, nothing disappears when a second kid is added. 66% of surveyed parents have 2+ kids playing.
- **A Klarna decline is a fork, not a dead end.** Always offer alternatives: the 4-payment plan where the club has it on, split with another payer, smaller deposit, or the club's own plan.
- **Automated reminders before every charge.** Servicing is how default rate is controlled; it is not a nice-to-have.
- **Club onboarding must be completable in one sitting, and resumable.** Save state at every step; most volunteer treasurers won't have their EIN handy and will need to come back.
- **Show value before asking for friction.** The payout number appears before we ask for bank details.

## Known unresolved policies

Don't invent answers to these in code. Flag them instead:

- How parents return without an account. Settled for families on a 4-payment plan only: a signed link in every plan email. Still open for everyone else (magic link is the likely answer, not yet decided)
- Whether the club or PlayFund contacts declined families
- How scholarship/$0 athletes are handled

## This repo is public

Code only. Internal notes live in the private `PlayFundAI/playfund-ops` repo, normally cloned beside this one at `../playfund-ops` (from a worktree, `/Users/aj/playfund-ops`):

- `notes/pilot-prep-punchlist.md`: the running record of decisions, findings and open items. Code comments that say "see pilot-prep-punchlist.md" mean that file.
- `agent-system-blueprint.md`: the approved design for background agents. Read it before setting up any scheduled or unattended work.

Because this repo is public, keep out of its files, commit messages and pull request text: prospect and club names, internal weaknesses and open risks, account identifiers, pricing floors, and anything about leads or outreach. Write those in `playfund-ops`. If that repo is not available in a session, say so and ask, rather than writing the note here.

## Working agreement

- Work on a branch. Never commit directly to `main`.
- This is a payments application handling minors' data. Prefer asking over assuming.
- Small, reviewable commits.
- **Claude handles git — commit and push without asking each time.** The user has explicitly delegated this; don't stop to confirm routine commits/pushes to the current feature branch. This does not extend to anything higher-risk: never push to `main`, never force-push, never skip hooks, and still ask before anything genuinely destructive (rewriting history, deleting a branch, etc.).
