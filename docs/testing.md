# Testing a referral

A mistake between the link and the commission makes no noise: the customer
pays, and no partner is credited. The admin's **Test** page looks for one.
Choose a product and start a test, and it gives you the link of a made-up
partner. Open the link in a private window and buy as a customer would, then
reload the page. Each step says whether it worked, and what to fix if not:

| Step                         | What it can find                                                               |
| ---------------------------- | ------------------------------------------------------------------------------ |
| Settings                     | No signing secret, or a Stripe key without the access this product needs       |
| Your site knows the code     | Whether your site asked this service about it, with the `PARTNERS` binding     |
| Your site keeps the code     | Whether opening the link sets a cookie that holds it                           |
| Stripe reaches this service  | A wrong signing secret, a missing event, a purchase in the wrong mode          |
| The sale carries the code    | A checkout that doesn't pass the code on                                       |
| The sale is this product's   | A missing or wrong `referral_product`, or two products taking one sale         |
| The commission is worked out | A payment that can't be read. Shows the amount, and what the partner would see |

- **In production it takes a live purchase.** Stripe's test mode has signing
  secrets of its own. To test in test mode, use a staging deploy with a
  database of its own and `ALLOW_TEST_EVENTS` set to `1`.
- **It needn't cost anything.** A free trial that Stripe runs, or a promotion
  code for 100% off, tests everything but the commission. To test that too,
  pay, then refund the payment. Cancel a subscription you bought.
- **Don't use a partner's promotion code,** if the product has
  `promotionCodes`. It counts ahead of the link, as in a real sale, so the test
  can't say what the link earns. The page tells you if you did.
- **Nothing is added to the ledger,** to a balance or to a total. So a test
  can't show that the ledger takes a sale, only what it would be given.
- **The first two steps about your site are hints.** A site that isn't a
  Worker on this account never asks, and one that asks visitors about cookies
  first won't set one for us. The sale settles both.
- A test ends when you end it, when you start another, or after 7 days. If it
  finds a sale it can't take, fix the cause while the test is still open. After
  a change to the config or a key, resend the event from Stripe. After a change
  to the checkout, buy again: a resent event still carries what it did.
