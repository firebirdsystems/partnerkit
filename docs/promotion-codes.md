# Promotion codes

Some partners are heard, not clicked: a podcast host says "use code SARAH"
and nobody follows a link. Set `promotionCodes: true` on a product, and a
sale paid with a partner's Stripe promotion code is credited to that
partner.

- **Which promotion codes are a partner's.** One whose text is the
  partner's code: the promotion code `SARAH` for the partner with the code
  `sarah`. It has to be the code the partner uses now, not one you have
  replaced. Or one whose metadata in Stripe has `referral_code` set to the
  partner's code, for a promotion code that reads differently:
  `stripe promotion_codes update promo_... -d "metadata[referral_code]=sarah"`.
  You make the promotion codes in Stripe, with whatever discount you choose,
  and tell the partner theirs.
- **A partner you have disabled is credited by nothing,** their promotion
  code included. A new sale paid with it goes to the partner whose link the
  customer followed, if any. A subscription they brought before earns
  nothing while they are disabled, for them or anyone else, and is theirs
  again if you enable them. Archive the promotion code in Stripe if it
  should stop giving the discount too.
- **A credit kept by mistake** is removed in the database. That covers a
  promotion code whose metadata named the wrong partner, and one of your
  own that spelled a partner's code. Resending the first invoice from
  Stripe rarely helps: it does nothing once that invoice recorded a sale,
  an invoice that lists no discount leaves the credit as it was, and
  a partner keeps a subscription credited by a code you have since
  replaced. Remove the credit with
  `npx wrangler d1 execute <database> --remote --command "DELETE FROM promotion_credits WHERE subscription = 'sub_...'"`,
  and later invoices go by the link.
- **Any other promotion code credits nobody,** so a sale with your own
  `WELCOME10` still goes to the partner whose link the customer followed.
  Don't give a promotion code of your own the same text as a partner's
  code, and don't approve a partner's code that one of yours already spells.
- **A partner's promotion code counts ahead of a link.** A customer who
  followed one partner's link and then typed another's code is the second
  partner's.
- **On a subscription, the code counts when the subscription starts,** on
  its first invoice. One added to a subscription that is already running
  (in the customer portal, or by you) gives its discount and credits nobody:
  the customer was yours already.
- **A subscription stays with that partner** for its later payments, also
  when the discount applied only to the first, and when that first invoice
  was for nothing (a free month). The code isn't looked up again for those
  payments, but keep the key: finding which payment paid an invoice still
  needs it. A new subscription by the same customer
  starts afresh.
- **The key.** `STRIPE_KEY_<ID>` needs Promotion Codes read. A subscription
  product also needs Invoices read, which it has already if you followed
  the template's README. A one-time product also needs Checkout Sessions read, and needs
  the key for this even though it needs none otherwise.
- **While the key can't read a discounted sale,** that sale's event is
  answered with an error and Stripe sends it again, for up to three days.
  That holds for every sale with a discount, a link's too: the service
  can't tell whose the promotion code is. So set the key before the config.
- **A sale Stripe retried in vain has to be sent again by hand.** If the
  key was fixed after Stripe gave up on an invoice, resend its event from
  Stripe. Later invoices of that subscription that recorded nothing are
  picked up by resending theirs too. One already credited to a link's
  partner stays there: a recorded sale isn't moved.
- **A missing key shows.** While a product with `promotionCodes` has no
  `STRIPE_KEY_<ID>`, its webhook reads `not_configured` in the public
  status. A key without the access it needs doesn't show there, only in the
  Worker's logs.
- **Other things you sell on the same Stripe account.** A product without
  `stripeAccount` takes every sale its endpoint is sent, so a partner's
  promotion code typed at the checkout of something outside the program
  would earn too. In Stripe, limit the coupon behind each partner's
  promotion code to the program's products. Or give the product a
  `stripeAccount`, so that only a sale that names it is recorded.
- **With `stripeAccount`** ([two products on one account](products.md)), every checkout has to name its product,
  not only those that carry a link's code. `checkoutReferral` does so when
  you pass it `product`. On a Payment Link, set `referral_product` as
  metadata on the link.
- **Your checkout has to take promotion codes.** Set
  `allow_promotion_codes: true` on the Checkout Session, or the same option
  on a Payment Link.

The commission is on what the customer paid, so a discount lowers it.
