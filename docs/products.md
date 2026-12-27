# Several products

## Two products on one Stripe account

Each product has its own webhook endpoint and records every sale of its
kind that the endpoint receives. Two products of the same kind of sale on
one Stripe account are both sent every sale, so each sale has to say which
product it is for:

- Give each product the same `stripeAccount: "main"` in the config. A
  product that is the only one of its kind on its account doesn't need it.
- Pass `product: "<id>"` to `checkoutReferral`. It sets
  `metadata.referral_product` beside the code: on the subscription for a
  subscription product, on the Checkout Session for a one-time one. For a
  Payment Link, set `referral_product` as metadata on the link itself in
  Stripe.
- Give each product a `STRIPE_KEY_<ID>` (Subscriptions read for a
  subscription product, Checkout Sessions read for a one-time one).

A sale is then recorded once, under the product it names. Each endpoint
skips a sale that names the other product. A sale that names no product, or
one that is not in the config, is logged and skipped.

When an event doesn't carry the product, the service uses the key to read
the subscription or session from Stripe. So subscriptions that were running
before you set `stripeAccount` need `referral_product` added to their
metadata in Stripe. To record a sale that was logged and skipped for lack of
one, set it in Stripe and resend the event.

## Retiring a product

To stop offering a product, set `unlisted: true` on it. Partners no longer
see its link or terms (those with sales of it still see their rate), and the welcome email no longer mentions it. Nothing
else changes: a sale that names a partner's code still earns, so links
already in circulation and subscriptions already running pay as promised,
and refunds still count. At least one product must stay listed.

To stop paying on it as well, set its `rateBps` to 0 (or each of its
`amounts`), and in admin clear the own rate or amount of any partner who has
one. A partner's own replaces the product's, even when the product's is 0.

A product removed from the config records no more sales. Keep its
`STRIPE_WEBHOOK_SECRET_<ID>` set for as long as its past sales can be
refunded, so its endpoint still handles refunds and disputes.

If the product shared a Stripe account with another, keep `stripeAccount`
on the one that remains. It must go on leaving the retired product's
renewals alone.

## Why a Stripe key needs Charges read

When a customer disputes part of a payment, the event doesn't say what the
whole payment was, and one payment can pay several invoices. When a refund and
a failed refund on one charge share a second, the events don't say which total
is right. In both cases the service reads the charge from Stripe.

Without that permission it goes by its best guess, which can take back too much
commission. It logs a warning and asks again on each daily run, so a
permission added later still corrects it. While a refund total is a guess, what
that sale earns stays held.
