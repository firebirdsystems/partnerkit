# Payouts and what needs you

## What needs you

The admin's first page lists applications, and Payouts lists what is due.
Two things keep you from having to look:

- **A weekly email** to `ADMIN_EMAIL`, sent by the daily run: applications
  waiting, payouts at or above the minimum, and sales that weren't recorded
  since the last one. It comes at most once a week and not at all when there
  is nothing to do. The link in it goes to the address you last opened the
  admin at. `weeklySummary: false` in `program.config.ts` turns it off.
- **Not recorded**, in the admin: sales in the last 90 days that named a
  partner or a product and earned nobody a commission. That is a code no
  partner has (a typo in a link you made by hand, or a code you gave out
  before adding the partner), a code that an application you haven't
  approved yet asked for, a sale in a currency that the product's `amounts` leave
  out, or, on a Stripe account two products share, a sale with a partner's code
  that doesn't say which product it is for. Fix the
  cause, then resend the sale's event from Stripe (Developers → Events → the
  event → Resend): the sale is recorded and leaves the list. Each time a sale
  is sent again it is looked at afresh, so it also leaves the list if it is
  no longer refused for that reason.

  Not listed: a sale with no code at all, the sale of a partner you
  disabled, and a sale that carries only a discount and names no product,
  which may be your own coupon and nobody's sale.

  A subscription that started from a mistyped link is listed again at each
  renewal, since each payment is a sale you could still record. The weekly
  email tells you about a reason and code once, with how many sales it has
  refused, not every month. It tells you again only if every sale with that
  reason has left the list and one then comes back.

  If every sale of a one-time product shows up here with a code you don't
  recognise, your checkout is putting an id of its own in
  `client_reference_id`. Set `codeIn: "metadata"` on the product.

**By year**, in the admin, totals what you recorded as paid to each partner in
a calendar year, by currency, with a file to download. It is there for tax
reporting, such as deciding who needs a 1099 in the US; it counts a payout in
the year of its date in UTC, and it is a list of payments, not tax advice.

## Results

**Results**, in the admin, shows the new customers, sales, sales value and
commissions your partners brought. Group them by partner and product, by either
one, or by [campaign](campaigns.md), and choose dates to narrow them. Each view
downloads as a CSV.

- **Each currency is on its own row**, and none are added together.
- **Only payments that count for a commission are here.** Renewals after a
  product's `months`, or after the first payment with `payments: 1`, aren't
  recorded, so a customer may have paid you more than this shows.
- **Sales value** is what customers paid for those, before tax. A sale refunded in full is
  left out, whenever that happens, so an earlier month can go down. A partial
  refund isn't taken off, even one that leaves too little to earn a commission.
- **Commissions** are after refunds. A refund made after the commission was paid
  out counts on the day it was taken back, so a period can be negative.
- **New customers** are counted once for each partner, product and currency. One
  who buys two products is counted in both, and so twice in a partner's total.
- Self-referrals are left out.

## Payouts

A balance under $25 rolls over to the next month. `minimumPayout: 50` in
`program.config.ts` makes that $50; the portal and the program page show the
amount you set. Partners get an email each time you record a payout.

The minimum doesn't apply to a partner who has left. Once you have disabled
them and nothing of theirs in that currency is still held, the Payouts page
offers to record what is left, however small. It isn't put in a PayPal file:
pay it by hand. If you disabled someone for breaking your terms, decide what
you owe them before you pay.

### Recording several at once

Once you have paid several partners, by PayPal, bank transfer or any other way,
**Record USD payments together** on the Payouts page (one link for each
currency) records them in one go:

1. Tick the partners you paid. Balances below the minimum, on hold or in an open
   PayPal file aren't listed.
2. Give the batch a reference, such as `Wise March`. No two payouts can have the
   same one, so each is saved with the partner's number: `Wise March/partner-12`.
   Partners see it. You can type a payment's own reference, such as its
   transaction id, instead.
3. Review the amounts and the total, and record them.

All of them are recorded or none. If a balance has changed since you ticked it,
you are told which. If you paid someone something other than their balance, leave
them out and use "Record a payment already sent" on their page, which also asks
how you paid. A recorded payout can't be undone.

Up to 20 partners are emailed straight away, and the daily run emails up to 20
more each day, or every other day while a [notice to partners](agreement.md) is
waiting too. `emailsPerRun`
[raises that limit](agreement.md#sending-more-at-a-time). The Payouts page shows how
many are waiting, with a button to send the next, and names any whose email failed.

### PayPal files

To pay several partners at once, the Payouts page makes a file for each
currency that PayPal Payouts takes as an upload (PayPal has to turn Payouts on
for your account). It holds the balances you can pay now: at or above the
minimum, to a PayPal email that isn't on hold. PayPal gives each payment in
the file its own transaction id. Record the payments together with **Record its
payments together**, where they start ticked: untick any that failed or are
unclaimed. Or record each one by itself, with its transaction id.

The admin remembers a file until every payment in it is recorded:

- Each payment is recorded at the amount and to the address in the file. If
  the partner's balance has changed since, you are shown it before you confirm
  what was sent, and the difference carries over to their next payout.
- No other file is made in that currency meanwhile, so a balance can't be sent
  twice. A partner who becomes payable after the file waits for the next one,
  or you pay them by hand. One who is in the file can't be recorded as paid by
  hand on the Payouts page.
- Only recording a payment from its own row on the Payouts page, or with the
  file's others, marks it done.
  A separate payment you send the same partner by hand, recorded on their
  page, leaves the file's payment waiting.
- You can download the same file again. If you never uploaded it, forget it,
  and its balances go in a new one.
- If PayPal refuses a payment in the file, or one fails or comes back
  unclaimed, record the payments that did go, then forget the file. The
  balances not recorded go in the next one. Don't forget a file while a
  payment in it is still on its way: it would be sent again.

Two kinds of balance are left out of a file, to pay by hand; the page marks
them:

- a PayPal email that a spreadsheet would run as a formula if you opened the
  file in one;
- an amount with a fraction in Hungarian forint or New Taiwan dollars, which
  PayPal sends only whole.

PayPal takes 5,000 payments in a file; any past that wait for the next one.

The file writes euro and Brazilian real amounts with a decimal comma, as
PayPal asks, and every other currency with a period. If PayPal refuses a file
in another currency, pay those by hand and report it.

## Public totals

`showTotals: true` tells the public how many partners you have paid and about
how much in all. It appears on the built-in program page, and as `totals` in
`/.well-known/partner-program.json`, which your own site can read. So that it
never gives away what one partner earned, it:

- shows nothing until you have paid 5 partners
- changes only once 5 different partners have been paid since the last change,
  so a month with fewer payouts is added later, together with the next
- counts whole months, each from a day after it ends, so this month's payouts
  aren't in it yet
- rounds amounts down, to two figures
