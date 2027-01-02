# Your partner program

A Cloudflare Worker that runs a partner (affiliate) program on your own
account. It listens for your Stripe sales, keeps the commission ledger, and
gives partners a portal and you an admin. This folder holds the parts that
are yours:

| File                | What it is                                     |
| ------------------- | ---------------------------------------------- |
| `program.config.ts` | Your company, your products and what each pays |
| `wrangler.jsonc`    | Your hostname, database and email addresses    |
| `worker.ts`         | Four lines that hand the config to the package |

You need a Cloudflare account with a domain on it, and a Stripe account.
Sending email through Cloudflare takes the Workers Paid plan: on the Free
plan, it sends only to addresses verified on your account, so partners would
never get their sign-in links. To send through another service, see
[Another email service](https://github.com/firebirdsystems/partnerkit/blob/main/docs/email.md).

## Set up with a coding agent

[`AGENTS.md`](AGENTS.md) tells a coding agent what to ask you, what to leave
to you, and how to check its work. Open the agent in this folder and give it
this:

```text
Read AGENTS.md and README.md in this folder, then help me set up my partner
program. Ask me what you need to know before you change anything.
```

Your product's site is usually another project. Run `npm install partnerkit`
there, open the agent in it, and give it this:

```text
Read AGENTS.md and README.md in node_modules/partnerkit/template. Then make
this site carry a partner's code from ?ref= to the Stripe checkout. Show me
where the checkout is made and what you plan to change first.
```

Or do it yourself, with the steps below.

## Set up

1. **Install.** Rename `gitignore` to `.gitignore`, so secrets you put in
   `.dev.vars` later are never committed. Then `npm install` and
   `npx wrangler login`.
2. **Describe your program** in `program.config.ts`. Product ids are
   permanent, so choose them before the first sale. Your editor checks the
   config against `ProgramConfig`. To typecheck the project yourself, add
   `typescript`, run `npx wrangler types`, and include the
   `worker-configuration.d.ts` it writes in your `tsconfig.json`. The package
   needs the Workers types in it.
3. **Create the database.** `npx wrangler d1 create partner-program`, and
   paste the id it prints into `wrangler.jsonc`. Set your hostname under
   `routes` there too.
4. **Guard admin.** In Cloudflare Zero Trust, add a self-hosted Access
   application for `<your hostname>/admin` that allows only you. Put your
   team domain in `ACCESS_TEAM_DOMAIN`, and run
   `npx wrangler secret put ACCESS_AUD` with the application's AUD tag.
   Admin answers 503 until both are set, and 403 to anyone Access has not
   let in.
5. **Turn on email.** `npx wrangler email sending enable <your domain>`, then
   set `EMAIL_FROM` and `ADMIN_EMAIL` in `wrangler.jsonc`. Partners sign in
   by emailed link, so the portal needs this. It takes the Workers Paid plan
   to email anyone but yourself. (Or use [another email service](https://github.com/firebirdsystems/partnerkit/blob/main/docs/email.md).)
6. **Deploy.** `npm run deploy` creates the tables and deploys the Worker.
7. **Connect Stripe.** For each product, add a webhook endpoint at
   `https://<your hostname>/webhooks/<product id>` and run
   `npx wrangler secret put STRIPE_WEBHOOK_SECRET_<ID>` with its signing
   secret.

   | Kind of sale   | Events to send                                                                               | Also needed                                                             |
   | -------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
   | `subscription` | `invoice.paid` and the seven below                                                           | `STRIPE_KEY_<ID>`: a restricted key with Invoices read and Charges read |
   | `one_time`     | `checkout.session.completed`, `checkout.session.async_payment_succeeded` and the seven below | nothing                                                                 |

   The seven, for refunds and disputes: `charge.refunded`,
   `refund.updated`, `refund.failed`, `charge.refund.updated`,
   `charge.dispute.created`, `charge.dispute.updated`,
   `charge.dispute.closed`. Without the `refund.` ones, a partner can lose
   the commission on a sale whose refund failed.

   Charges read is what makes partial disputes exact:
   [why](https://github.com/firebirdsystems/partnerkit/blob/main/docs/products.md#why-a-stripe-key-needs-charges-read).

8. **Carry the code to the checkout.** A partner's link is any page of your
   product's site with `?ref=<code>`. The site has to remember the code and
   put it on the sale, or nothing is credited. See "Your product's site"
   below. If you have no site of your own for the program page, see
   [The program page](https://github.com/firebirdsystems/partnerkit/blob/main/docs/customizing.md#the-program-page).
9. **Try it.** Open `/admin`, add yourself as a partner, and sign in at
   `/portal` with the emailed link. Then test each product on the admin's
   Test page: see "Testing a referral" below.

## Your product's site

The package has a helper for this, which runs on any server that uses the
standard `Request` and `Response`:

```ts
import { captureKnownReferral, checkoutReferral, readReferral, withReferral } from "partnerkit/site"

// On every page: remember the code from a partner's link (a 60-day cookie).
// (For a response you keep and send again, pass response.clone().)
// The lookup keeps another site's ?ref=producthunt from replacing a partner's code.
const referral = await captureKnownReferral(request, (code) => env.PARTNERS.partner(code))
return withReferral(response, referral)

// When creating the Stripe Checkout Session: put the code on the sale.
// Hand it the parameters you would send anyway; yours are kept.
const session = await stripe.checkout.sessions.create(
  checkoutReferral(
    { sale: "subscription", code: readReferral(request) },
    {
      mode: "subscription",
      line_items,
      subscription_data: { trial_period_days: 30 },
    },
  ),
)
```

For a Payment Link, a checkout on another host, a site that isn't a Worker, or
a checkout that sets its own `client_reference_id`, see
[Carrying the code to the checkout](https://github.com/firebirdsystems/partnerkit/blob/main/docs/product-site.md).

`env.PARTNERS` is a binding from your site's Worker to this one:

```jsonc
"services": [{ "binding": "PARTNERS", "service": "partner-program", "entrypoint": "PartnerLookup" }]
```

The helper doesn't decide whether a visitor must be asked before the cookie is
set. That depends on where your visitors are.

## Testing a referral

If the code gets lost between the link and the checkout, the customer pays and
no partner is credited, with no error anywhere. The admin's **Test** page checks
for that: it gives you a made-up partner's link, you buy through it, and it shows
which steps worked and what to fix.

In production it takes a live purchase, which can be a free trial, a 100% off
promotion code, or a payment you refund. Nothing is added to the ledger.
[More on testing](https://github.com/firebirdsystems/partnerkit/blob/main/docs/testing.md).

## More

- [Commission terms](https://github.com/firebirdsystems/partnerkit/blob/main/docs/terms.md): a percentage or a fixed amount, for some
  months or the first payment only
- [Payouts and what needs you](https://github.com/firebirdsystems/partnerkit/blob/main/docs/payouts.md): the weekly email, sales that
  weren't recorded, PayPal files, and public totals
- [Importing partners](https://github.com/firebirdsystems/partnerkit/blob/main/docs/importing.md) from Lemon Squeezy or
  another tool
- [Partner terms](https://github.com/firebirdsystems/partnerkit/blob/main/docs/agreement.md): having partners accept your terms, sample terms
  to start from, and emailing your partners
- [Deleting someone's details](https://github.com/firebirdsystems/partnerkit/blob/main/docs/deleting.md) when they ask
- [Keeping bots off the application form](https://github.com/firebirdsystems/partnerkit/blob/main/docs/turnstile.md) with Cloudflare Turnstile
- [The program page, colors and wording](https://github.com/firebirdsystems/partnerkit/blob/main/docs/customizing.md)
- [Promotion codes](https://github.com/firebirdsystems/partnerkit/blob/main/docs/promotion-codes.md): crediting a partner without a link
- [Campaigns and click counts](https://github.com/firebirdsystems/partnerkit/blob/main/docs/campaigns.md): which of a partner's links
  brings sales
- [Several products](https://github.com/firebirdsystems/partnerkit/blob/main/docs/products.md): sharing a Stripe account, and retiring a
  product
- [Another email service](https://github.com/firebirdsystems/partnerkit/blob/main/docs/email.md), such as Resend
- [Sites that show partners their earnings](https://github.com/firebirdsystems/partnerkit/blob/main/docs/connected-sites.md)

These pages are also in `node_modules/partnerkit/docs`.

## Upgrading

`npm install partnerkit@latest`, then `npm run deploy`, which applies any
new database migrations before the new code is deployed. (`npm update` is not
enough: before 1.0 it stays on the minor version you have, so it would go
from 0.1.0 to 0.1.1 but never to 0.2.0.) Read the release notes first: a
release that needs two steps says so.
