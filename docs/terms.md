# Commission terms

Each product's `terms` in `program.config.ts` say how much a partner earns,
for how long, and how long a commission is held. Give one way of saying how
much and one of saying how long:

```ts
// 20% of each payment for a customer's first 12 months
terms: { rateBps: 2000, months: 12, holdDays: 60 }

// 20% of each customer's first payment, and nothing after
terms: { rateBps: 2000, payments: 1, holdDays: 60 }

// $15 or €14 for each new subscriber
terms: { amounts: { usd: 1500, eur: 1400 }, payments: 1, holdDays: 60 }

// $5 a payment for 12 months
terms: { amounts: { usd: 500 }, months: 12, holdDays: 60 }
```

|              | Setting                  | Means                                               |
| ------------ | ------------------------ | --------------------------------------------------- |
| **How much** | `rateBps: 2000`          | 20% of what the customer pays, before tax           |
|              | `amounts: { usd: 1500 }` | $15 for each payment that earns, whatever was paid  |
| **How long** | `months: 12`             | payments in the 12 months from the customer's first |
|              | `months: null`           | every payment; a one-time product always has this   |
|              | `payments: 1`            | the customer's first payment only (subscriptions)   |
| **Held**     | `holdDays: 60`           | days before a commission can be paid out            |

The portal, the program page and the welcome email put the terms into words
for partners, so there is nothing else to write.

## Fixed amounts

An amount is in the currency's smallest unit, as Stripe counts it: `1500` is
$15.00, and for a currency with no cents, `{ jpy: 1500 }` is ¥1500.

- **List every currency you sell in.** A payment in a currency with no
  amount earns nothing. It is listed under **Not recorded** in the admin, so
  you find out. To record it, add the currency to `amounts`, deploy, and
  resend the event from Stripe.
- **The amount isn't capped at what the customer paid.** $20 for a customer
  whose first month costs $10 is a normal offer. It also means a first
  payment discounted to $1 earns the full $20, so keep `holdDays` longer than
  your refund period, and think before pairing a fixed amount with steep
  coupons. A payment of nothing (a free trial, a 100% off code) earns
  nothing and doesn't count as the first payment.
- **Which invoices are a payment.** A subscription's first invoice and each
  renewal earn the amount, and so does the first paid invoice of a trial the
  customer ended early. An invoice between them earns nothing: for an
  added seat, a change of plan, a one-off item, or usage billed early for
  passing a threshold. It would otherwise earn the whole amount for a few
  cents, and Stripe marks a change of plan that starts a new billing period
  exactly as it does an added seat. (With `rateBps` such an invoice earns its
  share, unless you pay on the first payment only: there it earns nothing and
  doesn't count as the first payment.)
- **When the first money comes between renewals.** A customer who starts on a
  free plan and upgrades pays on a change of plan, so the fixed amount, or
  the first payment, waits for their next renewal. That is a year away if
  they upgrade to a yearly plan. A free trial is not affected, whether it runs out or is
  ended early. If your customers usually start free and upgrade,
  pay by `rateBps` and `months`. The same goes for usage billing that
  restarts the period at each threshold (`reset_billing_cycle_anchor`), which
  may never have a renewal.
- **Refunds** take back the same share of the amount as of the payment: half
  the payment refunded takes back half.
- **An invoice settled by several payments** earns the amount once.

## First payment only

`payments: 1` pays on a customer's first commissioned payment for the
product and on none after it, whatever the billing period.

`months: 1` is close but not the same: it also pays a second payment that
falls inside the month, such as a weekly plan's, or an upgrade a week after
signing up.

- The first payment is counted for each customer and product, as `months`
  is. A customer who cancels and comes back doesn't count again.
- If the first payment is refunded, the second doesn't take its place.
- "First" goes by the billing period a payment is for, then by when it was
  paid.
- Stripe can deliver payments out of order. If a later payment is recorded
  first, it is reversed when the first one arrives. If it was already paid
  out, the next payout is reduced by it.

## A partner's own terms

On a partner's page in the admin, **Rates** sets what that partner earns in
place of the product's terms: a percentage for a product that pays
`rateBps`, or an amount in each currency for one that pays `amounts`. How
long payments earn is the same for every partner.

A partner's own rate or amount counts only while the product pays that way.
If you move a product from `rateBps` to `amounts`, a partner's own rate on
it is set aside, and they earn the product's amounts until you give them
their own. The partner's page lists what was set aside, and it counts again
if the product goes back.

## Changing terms on a running program

Terms are read when each payment is recorded, and a recorded commission
keeps the terms it was recorded with. So a change applies to payments from
the deploy on, including those of subscriptions that were already running:

- A new rate or amount applies to their next payment.
- **Shortening `months`, or moving from `months` to `payments: 1`, ends the
  commission on running subscriptions** at their next payment that the new
  terms leave out. With `payments: 1`, that is every renewal. Partners were
  promised the old terms for those customers, so tell them before you
  deploy, or keep the product's terms and add the new offer as another
  product.

## What other software sees

A program with fixed amounts or `payments` publishes its description as
`spec: 2`, which older software may not read. A site that lists programs has
to know spec 2 before it can show yours. [partnerkit.net](https://partnerkit.net)
does.

The partner feed keeps its `v1` fields: a fixed amount shows there as
`rate_bps: 0` and first payment only as `months: 1`. `GET /feed/v1/terms`
gives a partner's terms in full. See the [spec](../spec/README.md).
