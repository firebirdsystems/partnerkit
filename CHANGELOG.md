# Changelog

Notable changes to partnerkit. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Before 1.0, a minor version may
include breaking changes; each one is called out here.

A release that changes the database adds a file to `schema/`. Deploying with
the template's `npm run deploy` applies it before the new code goes up.

## Unreleased

## 0.4.0

- The Payouts page in the admin makes a file for PayPal Payouts, one for each
  currency, with every balance you can pay now. Upload it to PayPal to send the
  payments together, then record each one with its transaction id as before.
  The admin remembers the file until every payment in it is recorded: each is
  recorded at the amount and to the address in the file, and no second file is
  made in that currency meanwhile, so no balance is sent twice. The template's
  README has the details under "Payouts and public totals".
- A Test page in the admin shows whether a partner's sale would reach you. It
  gives you the link of a made-up partner; you open it and buy, and it shows
  which steps worked, from the link to the commission, and what to fix in one
  that didn't: a checkout that doesn't pass the code on, a wrong signing
  secret, an endpoint not sent the right event, a Stripe key without the access
  it needs, a sale that names another product. A free trial or a 100% off
  promotion code tests the tracking, and a payment you refund tests the
  commission too. It works in production, with live events, and adds nothing to
  the ledger or to any total. The admin's first page says which products have
  neither a sale nor a test that worked. The template's README has the details
  under "Testing a referral".
- A code shaped like a test referral's (`test-` and ten letters or digits) can
  no longer be given to a partner, whether or not a test has had it: a later
  test could be given the same code, and the partner's sales would then earn
  nothing. A partner who already has such a code keeps it, and no test is
  given it.
- Tables in the portal and the admin can be scrolled sideways with the keyboard
  on a narrow screen, and the email box on the portal's sign-in page and
  the box that shows a new feed token have labels.
- The portal's Account page is no longer wider than a phone when it lists a
  connected site or a feed token: those tables scroll sideways like the others.
- **Database:** `schema/0005_test_referrals.sql` adds the tables `test_runs`
  and `test_events`, and `schema/0006_paypal_files.sql` adds the table
  `paypal_file_rows`. The template's `npm run deploy` applies them. If you
  deploy another way, apply them before the new code: without `0006`, the
  Payouts page doesn't open and no payout can be recorded. Without `0005`,
  sales are recorded, and the Test page doesn't work.

## 0.3.0

- `connect` in the program config names sites that may ask your partners to
  show them their earnings, like `["https://partnerkit.net"]`. A site reads
  nothing until a partner approves it from an email your program sends, and
  then only that partner's `/feed/v1/summary`. Partners see and disconnect
  their sites on the portal's Account page. A change of sign-in email, and
  disabling a partner, end them as they do feed tokens. `spec/README.md` has
  the details under "Connect". Off unless you set it.
- With `connect` set, the portal's Account page links a partner to each
  allowed site they haven't connected, at
  `<the site>/connect/start?program=<your program's hostname>`, so they can
  start from your portal with your program already chosen. The link approves
  nothing: the email your program sends still does.
- Each row of the portal's Referrals page has a Details link to how that
  commission was worked out: what the customer paid after any discount and
  before tax, the partner's rate when it was recorded, the commission, each
  refund, dispute or other adjustment since, and what it earns now. For an
  invoice settled by several payments, it shows the commission on the whole
  invoice and this payment's share of it. It names no customer, and leaves
  out the tax they paid.
- The portal's Overview says how much of what a subscription earned came
  from new customers and how much from renewals, this month and in all. A
  renewal is a customer's payment after their first. The feed is unchanged.
- `promotionCodes: true` on a product credits a sale to a partner when the
  customer pays with that partner's Stripe promotion code: one whose text is
  the partner's code, or whose metadata has `referral_code` set to it. It
  counts ahead of a link's code, and a subscription's later payments stay
  with that partner once the discount has ended. It needs `STRIPE_KEY_<ID>`
  with Promotion Codes read, and with Invoices read (subscription) or
  Checkout Sessions read (one-time): set the key first, since a discounted
  sale it can't read is retried, not recorded. Off unless you set it. The template's README
  has the details under "Promotion codes".
- A weekly email to `ADMIN_EMAIL` says what is waiting for you: applications,
  payouts due, and sales that named a partner or a product and weren't
  recorded. The daily run sends it, at most once a week, and not at all when
  there is nothing to do. `weeklySummary: false` in the program config turns
  it off.
- Admin has a "Not recorded" page: sales in the last 90 days that carried a
  code no partner has, a code that an application still waiting asked for,
  or a partner's code and no product where one was needed. Before, these were only in
  the logs. Fixing the cause and resending the event from Stripe records the
  sale and takes it off the page.
- Admin has a "By year" page: what you recorded as paid to each partner in a
  calendar year, by currency, with a CSV download, for tax reporting.
- `materials` in the program config lists files partners may use (logos,
  screenshots, a brand guide) with a note on using them, and `samples` on a
  product adds up to 5 more pieces of wording to copy. Both appear on the
  portal's links page.
- `checkoutReferral` from `partnerkit/site` now sets `referral_product`
  whenever you pass it `product`, with or without a partner's code. Before,
  a checkout with no code named no product, so on a shared Stripe account a
  sale credited by a promotion code could not be recorded.
- Approving a connection whose grant id another site's grant already has now
  answers that the link has expired, not an error.
- **Database:** `schema/0002_grants.sql` adds the tables `grants` and
  `grant_requests`, `schema/0003_promotion_codes.sql` adds the column
  `commissions.promotion_code` and the table `promotion_credits`, and
  `schema/0004_owner_summary.sql` adds the tables `unrecorded`,
  `unrecorded_told` and `settings`. The template's `npm run deploy` applies them. If you deploy
  another way, apply them before the new code: without `0003`, no sale is
  recorded, whether or not you use promotion codes. Without `0004`, sales
  are recorded, and the weekly email, the "Not recorded" page and the
  admin's link in emails don't work.
- The template has an `AGENTS.md` for coding agents: what to ask, what to
  leave to you, and how to check each part. Its README has prompts to start
  one with.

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
