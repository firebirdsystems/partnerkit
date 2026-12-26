# Setting up this partner program

For a coding agent helping someone set up partnerkit. `README.md` beside this
file has the steps, commands, Stripe events and permissions: read all of it
first and follow it in order. This file covers what the README leaves to
judgment. The pages the README links to are in
`node_modules/partnerkit/docs`.

There are two parts, usually in two codebases:

1. **The partner service**: this folder, deployed as a Cloudflare Worker.
2. **The product's site**: wherever the Stripe checkout is made. It has to put
   the partner's code on each sale (step 8). Without that, everything looks
   healthy and no partner is ever credited.

If you can only reach one of them, say plainly that the other is still to do.

## Ask first

Don't guess these, and don't keep the example's values without asking:

- The company's name, the service's hostname, and where the program page will
  be: on a site of their own, or served by this service.
- For each product: its name, address and id. An id is permanent once it has
  a sale.
- What each product pays: a rate or a fixed amount, for how many months or
  on the first payment only, and how long a commission is held (`terms.md`).
  These are promises to partners. Changing them on a running program can end
  commissions partners were promised: read "Changing terms on a running
  program" there first.
- Whether they have terms for partners to accept (`agreement.md`). The sample
  is only a starting point: don't publish it, or fill in its choices, without
  them, and tell them to have a lawyer review it.
- Whether each sale is a subscription or a one-time purchase, and which
  products share a Stripe account.
- Whether email goes through Cloudflare (Workers Paid plan) or another service.

## Leave to the person

- Signing in to Cloudflare and Stripe, and any change of plan.
- The Access application for `/admin`, the Stripe webhook endpoints and the
  restricted keys, unless they have given you a way to make them. Tell them
  exactly what to create, with the events and permissions from the README.
- Secrets. Have them run each `npx wrangler secret put <NAME>` and paste the
  value at its prompt. Don't ask for a secret in chat, put one on a command
  line, or write one to a file that is committed.
- The decision to deploy. Ask before the first `npm run deploy`, and before
  deploying a change to the product's site.

## On the product's site

Find where the checkout is made before changing anything, then choose:

| If                                                      | Then                                                   |
| ------------------------------------------------------- | ------------------------------------------------------ |
| The server creates Checkout Sessions                    | `checkoutReferral`                                     |
| It sells a one-time product by Payment Link             | `paymentLinkWithReferral`                              |
| It is a Worker on the same Cloudflare account           | `captureKnownReferral`, with the `PARTNERS` binding    |
| It runs anywhere else                                   | `captureReferral`                                      |
| Links land on one host and the checkout is on another   | pass `domain` to the capture function                  |
| A one-time checkout already sets `client_reference_id`  | `codeIn: "metadata"` on that product, in the config    |
| Two products of one kind of sale share a Stripe account | "Two products on one Stripe account" in `products.md`  |
| The config sets `cookieDays`                            | pass the same number as `days` to the capture function |
| A product has `countClicks`                             | "Counting clicks" in `campaigns.md`                    |

Keep the checkout parameters the site already sends. Tell the person that this
sets a cookie, and that whether to ask visitors first is their decision.

## Check each part

- **Config**: a mistake in `program.config.ts` stops the Worker as it starts,
  with a message that names the field. `npx wrangler dev` shows it.
- **Admin**: opened in a private window, `/admin` must lead to the Access
  sign-in. A 503 means `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` isn't set. A 403
  means the request reached the Worker without a valid Access sign-in: check
  the application's path, and that the AUD tag is its own.
- **Stripe**: in `/.well-known/partner-program-status.json`, `database` should
  be `ok`. A product's webhook is `not_configured` without its signing secret,
  `never` until Stripe has sent it a signed event, then `ok`.
- **The site**: a page opened with `?ref=<a real partner's code>` sets the
  cookie, and the subscription or session then made in Stripe has
  `referral_code` in its metadata (a Payment Link has `client_reference_id`).
- **The whole path**: the admin's Test page, for each product ("Testing a
  referral" in the README). The person starts the test and buys, since both
  need their sign-ins; the page says what to fix. Until it says "It works",
  don't say so. "Tracking works" means the commission is still untested.

On production the test takes a live purchase, free or refunded afterwards.
Ask before suggesting one that costs money. For purchases in Stripe's test
mode, use a staging deploy with a database of its own and
`ALLOW_TEST_EVENTS`: test mode has its own webhook endpoints, signing secrets
and keys.

## Don't

- Set `ALLOW_TEST_EVENTS` in production.
- Work around a 503 or 403 on `/admin`, or turn on `workers_dev` or
  `preview_urls`. Access guards only the hostname it was set up for.
- Edit anything in `node_modules/partnerkit`, or change the database by hand.
- Rename a product id that has a sale.

## When you finish

List what is deployed, what you saw working, what you couldn't check, and what
the person still has to do.
