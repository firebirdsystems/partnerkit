# Changelog

Notable changes to partnerkit. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Before 1.0, a minor version may
include breaking changes; each one is called out here.

A release that changes the database adds a file to `schema/`. Deploying with
the template's `npm run deploy` applies it before the new code goes up.

## 0.10.0

- **Import partners.** The admin can add many partners at once from a CSV, with their
  codes and their own rates or amounts, after a review. Nobody is emailed until you
  choose to. See [Importing partners](docs/importing.md).
- **From Lemon Squeezy.** `npx partnerkit lemonsqueezy` writes a store's active
  affiliates to a CSV for that page, with rates worked out from past orders. See
  [From Lemon Squeezy](docs/importing.md#from-lemon-squeezy).
- No database changes.

## 0.9.0

- **Results by partner and product.** The admin's Campaigns page is now called
  Results, and shows new customers, sales, sales value and commissions by partner,
  by product or by both, with totals for each currency and a CSV of each view.
  Results by campaign are still there, under "Group by". The address is the same.
  See [Results](docs/payouts.md#results).
- **Record several payouts at once.** From the Payouts page, tick the partners you
  have paid, by PayPal or any other way, give the batch a reference, review it and
  record them all. The payments of a PayPal file can be recorded together too.
  Adds two tables, in `schema/0010_payout_batches.sql`.
  See [Recording several at once](docs/payouts.md#recording-several-at-once).
- **`emailsPerRun`** sets how many partners are emailed at a time, about payouts
  recorded together or for an email you write to them all. It was always 20, and
  still is unless you set it. See
  [Sending more at a time](docs/agreement.md#sending-more-at-a-time).
- The portal's Payouts page says "Reference", not "PayPal reference", as a payment
  may not have gone through PayPal. The CSV's columns are the same.
- Fixed: a small sale refunded in part could drop out of the sales and customers
  counted in the portal, the feed and results by campaign, when what was left of
  its commission rounded to nothing. Now only a sale whose whole payment was
  refunded or disputed is left out. No amounts owed change.
- Fixed: "Record payout" on the Payouts page could take a new balance for the one
  you had paid, if someone else recorded that payment first and the same amount
  came due again. It now records nothing, and shows what was recorded since the
  page loaded.
- Fixed: the currency box under "Record a payment already sent", on a partner's
  page in the admin, had no label for screen readers.

## 0.8.0

- **Turnstile on the application form.** Set `TURNSTILE_SECRET` and every
  application must pass Cloudflare Turnstile's check before it is stored or
  emailed to you. The built-in program page shows the widget once
  `TURNSTILE_SITEKEY` is set. Off by default. If the form is on your own site,
  add the widget there before you set the secret, or applications are refused.
  See [Turnstile](docs/turnstile.md).
- **Misspelled settings are refused.** A name in `program.config.ts` that isn't a
  setting now stops the deploy, in products and their `terms` too. It used to be
  ignored: `stripeAcount` could credit a sale to the wrong product. **If your
  config has a stray name, remove it before you deploy.**
- **Withdraw a new sign-in email.** A partner who mistyped it can cancel the
  change on the Account page. Until now its link worked for 24 hours regardless.
  Cancelling also stops a link whose email hasn't gone out yet.
- **Emails to all partners wait when the email service refuses everything**, such
  as when a quota is used up, instead of listing everyone as failed. The weekly email
  tells you if that lasts more than two days. A notice
  whose last group was cut off can be retried from its page straight away.
- Fixed: a partial refund could leave a commission one cent too low, when the
  exact amount ended in half a cent. A later event about such a sale corrects it.
- Fixed: the end of a long application could be cut off, at one character for
  each line break.
- Fixed: an end date of 9999-12-31 matched nothing.
- PayPal email changes in the portal are limited to a few a minute, as each sends
  two emails.
- New guides: [the fields a form on your own site
  needs](docs/customizing.md#the-form-on-your-own-site) and [deleting someone's
  details](docs/deleting.md).

## 0.7.0

- **Partner terms.** `agreement: { url, version }` in the program config names
  your own terms. Applicants must accept them, the portal asks partners who
  haven't accepted the current version, and the admin shows who accepted what,
  and when. Off by default. If the application form is on your own site, add
  the checkbox there before you deploy the setting, or applications are
  refused. See [Partner terms](docs/agreement.md), which has
  [sample terms](docs/sample-partner-terms.md) to start from.
- **Email partners.** The admin can email every active partner, or those who
  haven't accepted the current terms, with a preview first. See
  [Emailing your partners](docs/agreement.md#emailing-your-partners).
- **Final payouts.** The minimum no longer applies to the last balance of a
  partner you have disabled, once nothing of theirs is held. The Payouts page
  offers to record it, and the weekly email mentions it once.
- `resend()` tries again when Resend says to slow down, for up to 10 seconds.
- **Database:** adds `0009_agreements_and_notices.sql`. `npm run deploy`
  applies it. If you deploy another way, apply it first: without it the weekly
  email stops, and so do Email partners and `agreement`.

## 0.6.0

- **Fixed amounts.** A product's terms can pay `amounts: { usd: 1500 }` for
  each payment in place of a percentage, with an amount for each currency you
  sell in. A partner can have amounts of their own, set where their own rate
  is.
- **First payment only.** `payments: 1` in place of `months` pays on a
  customer's first payment and none after it.
- For both, a payment is a subscription's first invoice or a renewal. An
  invoice between them, for an added seat or a change of plan, earns nothing
  and isn't the first payment. A percentage for some months pays its share of
  every invoice, as before.
- See [Commission terms](docs/terms.md). Every existing config works as it
  is. **Moving a running product from `months` to `payments: 1` ends the
  commission on its running subscriptions at their next renewal**, as
  shortening `months` always has.
- A program that uses either publishes its description as `spec: 2`. A site
  that lists programs must read spec 2 before it can show yours;
  partnerkit.net does. Other programs still publish spec 1.
- The feed has `GET /feed/v1/terms`, with a partner's terms in full. The
  summary's `terms` keeps its fields: a fixed amount shows as `rate_bps: 0`,
  and first payment only as `months: 1`.
- **Database:** adds `0008_terms.sql`. `npm run deploy` applies it. If you
  deploy another way, apply it first: without it no sale is recorded (Stripe
  retries them for up to three days), and partners' pages in the admin fail.

## 0.5.0

- **Campaigns.** Partners can make a link for each place they post, such as
  `?ref=sarah-spring`, and see the new customers, sales and earnings it brings.
  The admin has the same for every partner, with a CSV. See
  [Campaigns](docs/campaigns.md).
- **Click counts.** `countClicks: true` on a product adds clicks and conversion
  to those pages. Off by default. Your product's site has to report each visit.
  See [Counting clicks](docs/campaigns.md#counting-clicks).
- The feed has `GET /feed/v1/campaigns`. A connected site can read it if it asks
  for `scope: "campaigns"` and the partner approves. Existing grants still read
  totals only.
- The portal's referrals CSV has a `campaign` column at the end.
- **Database:** adds `0007_campaigns.sql`. `npm run deploy` applies it. If you
  deploy another way, apply it first: without it the portal's Your links and
  Campaigns pages, the admin's partner list and connected sites fail.
- The template's README now covers setup only. The reference sections are in
  `docs/`, which ships with the package.

## 0.4.0

- **PayPal files.** The Payouts page makes a file for PayPal Payouts, so you can
  send every payable balance in a currency at once. See
  [Payouts](docs/payouts.md#payouts).
- **Test page.** The admin can test a referral from link to commission, in
  production, without touching the ledger. See
  [Testing a referral](docs/testing.md).
- Codes shaped like a test's (`test-` and ten letters or digits) can no longer be
  given to a partner. A partner who already has one keeps it.
- Tables scroll sideways with the keyboard on narrow screens, two unlabelled
  boxes in the portal have labels, and the Account page fits a phone.
- **Database:** adds `0005_test_referrals.sql` and `0006_paypal_files.sql`.
  `npm run deploy` applies them. If you deploy another way, apply them first:
  without `0006`, no payout can be recorded, and without `0005` the Test page
  doesn't work.

## 0.3.0

- **Connected sites.** `connect` names sites that may show partners their
  earnings, once the partner approves. Off by default. See
  [Connected sites](docs/connected-sites.md).
- **Promotion codes.** `promotionCodes: true` on a product credits a partner when
  the customer pays with their Stripe promotion code. Off by default. Set the
  Stripe key first: a discounted sale it can't read is retried, not recorded.
  See [Promotion codes](docs/promotion-codes.md).
- **Weekly email** to `ADMIN_EMAIL` when applications, payouts or unrecorded
  sales are waiting. `weeklySummary: false` turns it off.
- New admin pages: "Not recorded" lists sales that named a partner or a product
  and earned nothing, and "By year" totals payouts for tax reporting, with a CSV.
- The portal shows how each commission was worked out, and splits subscription
  earnings between new customers and renewals.
- `materials` and `samples` in the config add files and wording to the portal's
  links page.
- `checkoutReferral` now sets `referral_product` whenever you pass `product`, with
  or without a code. Before, a sale credited by a promotion code couldn't be
  recorded on a shared Stripe account.
- Approving a connection whose grant id is already in use now says the link has
  expired, instead of failing.
- The template has an `AGENTS.md` for coding agents.
- **Database:** adds `0002_grants.sql`, `0003_promotion_codes.sql` and
  `0004_owner_summary.sql`. `npm run deploy` applies them. If you deploy another
  way, apply them first: without `0003`, no sale is recorded, and without `0004`
  the weekly email and the "Not recorded" page don't work.

## 0.2.0

- `look` in the program config sets the colors, logo and CSS of the portal,
  the admin and the built-in program page. Without it, they look as before.
  Emails take the logo and accent color too.
- `showTotals` in the program config shows the public how many partners have
  been paid and about how much, on the built-in program page and in the
  program description. Off by default.
- Partners now get an email when you record a payout.
- A web address typed into an application is no longer made a link in the
  email about it.
- `minimumPayout` in the program config changes the smallest balance you pay
  out, which was always 25.

## 0.1.0

First release.

- Commission ledger driven by Stripe webhooks: subscriptions and one-time
  sales, refunds and disputes, several products and Stripe accounts.
- Partner portal: sign-in by emailed link, referral links, commissions,
  payouts, CSV export, and tokens for a JSON feed.
- Admin behind Cloudflare Access: applications, partners, per-partner rates
  and payouts.
- Built-in program page with an application form, for a company whose site is
  the service itself.
- `partnerkit/site`: helpers that carry a partner's code from a `?ref=` link
  to the Stripe checkout.
- Email through Cloudflare, Resend (`resend`) or a service of your own, with
  the `email` option of `createProgram`.
- Public program description and status documents, and the versioned partner
  feed, specified in `spec/`.
- Starter template in `template/`.
