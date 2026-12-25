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
never get their sign-in links. To send through another service, see "Another
email service".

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
   to email anyone but yourself. (Or see "Another email service" below.)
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

   A `subscription` product's key needs Charges read for disputes. When a customer
   disputes part of a payment, the event doesn't say what the whole payment
   was, and one payment can pay several invoices, so the service reads it from
   Stripe. Without that permission, it can take back too much commission. It logs a
   warning and asks again on each daily run, so a permission added later
   still corrects it.

   Charges read has a second use, for either kind. When a
   refund and a failed refund on one charge share a second, the events don't
   say which total is right, and the service reads it from Stripe. Without
   the key it assumes the failed refund was counted and logs a warning, then
   checks again on each daily run, so a key added later still corrects it.
   Until Stripe has answered, what that sale earns stays held and is not in
   the payable balance.

8. **Carry the code to the checkout.** A partner's link is any page of your
   product's site with `?ref=<code>`. The site has to remember the code and
   put it on the sale, or nothing is credited. See "Your product's site"
   below. If the program has no page on a site of your own, see "The program
   page".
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

- For a one-time product sold by Payment Link, use
  `paymentLinkWithReferral(link, readReferral(request))`.
- `withReferral` marks the response it adds a cookie to as private. If a
  cache in front of your site answers `?ref=` links from a stored page
  without reaching your server, no cookie is set: key that cache on the
  query, or leave such requests uncached.
- If the link lands on one host and the checkout is made on another
  (`example.com` and `app.example.com`), pass `{ domain: "example.com" }` to
  the capture function, or the cookie is not sent to the checkout.
- For a one-time sale, `checkoutReferral` puts the code in the session's
  `metadata.referral_code` and leaves `client_reference_id` alone. The
  service reads the code from `metadata.referral_code` and, when that is
  missing, from `client_reference_id`, which is the only place a Payment
  Link's URL can put it. If your checkout sets `client_reference_id` to an
  id of your own, give that product `codeIn: "metadata"` in the config, or
  your id is read as a code on sales that have none. (Payment Links can't be
  used for such a product.)
- The helper ships as TypeScript. Wrangler, Vite, esbuild, Bun and Deno load
  it as it is. Plain Node does not load TypeScript from `node_modules`, so
  it needs a bundler.
- The helper does not decide whether a visitor must be asked before the
  cookie is set. That depends on where your visitors are, and the decision
  is yours.
- `env.PARTNERS` above is a binding from your site's Worker to this one.
  `env.PARTNERS.partner(code)` gives `{ code, name }` or `null`, so it can
  also show a visitor who referred them. A site that is not a Worker on the
  same account can use `captureReferral(request)`, which takes any value
  that could be a code. The service logs and ignores a sale whose code no
  partner owns.

  ```jsonc
  "services": [{ "binding": "PARTNERS", "service": "partner-program", "entrypoint": "PartnerLookup" }]
  ```

## Testing a referral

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

## The program page

`site` in the config is your company site's origin, and `programPath`
(default `/partners`) is the program page's path on it. That page carries
the application form, which posts to this service's `/apply`. Applicants
land on `<programPath>/thanks`.

With no site of your own, set `site` to this service's address, as the
example config does, and the service serves a built-in page at
`programPath`. In that case, don't choose a path the service already uses
(anything under `/admin`, `/portal`, `/feed/v1` or `/.well-known`). Those
routes take precedence, so the page is never shown, and the service logs a
warning when the page is requested. On a site elsewhere, any path is fine.

## Colors and logo

The portal, the admin and the built-in program page are dark with orange
unless the config says otherwise. `look` in `program.config.ts` changes them:

```ts
look: {
  scheme: "light",
  colors: { accent: "#1a5c3d" },
  logo: "https://example.com/logo.svg",
  emailLogo: "https://example.com/logo.png",
  payoutSignOff: "Thanks for spreading the word.",
  css: "h1, h2 { font-family: Georgia, serif }",
},
```

Every part is optional. The accent is used for links as well as buttons, so
choose one that reads well on the background.

Emails get the logo, or your company's name without one, and a button in the
accent color. They are always dark text on white. Many mail apps can't show an
SVG, so give `emailLogo` a PNG or JPEG if your logo is one. `payoutSignOff`
replaces the last line of the email a partner gets when you pay them. Without
`look`, emails stay plain.

## Wording and logos for partners

The portal's links page gives a partner their link for each product and the
product's `blurb` with the link after it, each with a Copy button. Two
settings in `program.config.ts` add to it:

```ts
materials: {
  note: "Use the logo as it is, on a white or black background.",
  files: [
    { label: "Logo (SVG)", url: "https://example.com/press/logo.svg" },
    { label: "Screenshots (ZIP)", url: "https://example.com/press/screens.zip" },
  ],
},
products: {
  notes: {
    // ...
    samples: ["I've kept my team's notes in Example Notes for a year. A free month:"],
  },
},
```

`samples` is up to 5 more pieces of wording for a product, each shown with
the partner's link after it, as the blurb is. `materials.files` is up to 20
https addresses of files you host; the portal links to them and does not
copy or show them. Either part of `materials` can be left out.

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
  approved yet asked for, or, on a Stripe account two products share, a sale
  with a partner's code that doesn't say which product it is for. Fix the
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

## Payouts and public totals

A balance under $25 rolls over to the next month. `minimumPayout: 50` in
`program.config.ts` makes that $50; the portal and the program page show the
amount you set. Partners get an email each time you record a payout.

To pay several partners at once, the Payouts page makes a file for each
currency that PayPal Payouts takes as an upload (PayPal has to turn Payouts on
for your account). It holds the balances you can pay now: at or above the
minimum, to a PayPal email that isn't on hold. PayPal gives each payment in
the file its own transaction id, and you record each one on the Payouts page
as you would a payment sent by hand.

The admin remembers a file until every payment in it is recorded:

- Each payment is recorded at the amount and to the address in the file. If
  the partner's balance has changed since, you are asked to confirm what was
  sent, and the difference carries over to their next payout.
- No other file is made in that currency meanwhile, so a balance can't be sent
  twice. A partner who becomes payable after the file waits for the next one,
  or you pay them by hand.
- Only recording a payment from its own row on the Payouts page marks it done.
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

## Sites that show partners their earnings

A partner with several programs can see them in one place at
[partnerkit.net](https://partnerkit.net), without a token from each. To let
your partners connect yours, name the site in `program.config.ts`:

```ts
connect: ["https://partnerkit.net"],
```

The site can then ask a partner, by email address, to show their earnings.
Your program emails that partner a link, and nothing is readable until they
approve it there. After that the site reads that partner's totals and nothing
else. Partners see and disconnect their sites on the portal's Account page,
which also links them to each named site to start from there.

Name only sites you trust to ask: a named site can have your program send a
partner a few approval emails a day. Leave `connect` out and no site can ask.

## Another email service

Email goes through Cloudflare unless `worker.ts` names another service. For
[Resend](https://resend.com):

```ts
import { createProgram, resend } from "partnerkit"
import config from "./program.config"

export { PartnerLookup } from "partnerkit"
export default createProgram(config, {
  email: (env) => resend(env.RESEND_API_KEY),
})
```

1. Verify your domain in Resend, and set `EMAIL_FROM` in `wrangler.jsonc` to
   an address on it. Set `ADMIN_EMAIL` as usual.
2. Run `npx wrangler secret put RESEND_API_KEY` with an API key that can only
   send.
3. Remove `send_email` from `wrangler.jsonc`, and skip
   `wrangler email sending enable`.

With the key in `.dev.vars`, `wrangler dev` sends real email.

For any other service, return an object with a `send` function of your own.
It gets one message (`to`, `from`, `subject`, `text`, `html` and `replyTo`),
and must throw if the service doesn't accept it: the portal takes back a
sign-in link or feed token whose email failed.

```ts
import { createProgram, type Env, type SendEmail } from "partnerkit"

const myService = (key: string): SendEmail => ({
  async send(message) {
    const res = await fetch("https://api.example.com/send", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(message), // in the shape your service takes
    })
    if (!res.ok) throw new Error(`the email service returned ${res.status}`)
    return { messageId: "" }
  },
})

export default createProgram(config, {
  email: (env: Env & { MY_KEY: string }) => myService(env.MY_KEY),
})
```

## Promotion codes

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
  was for nothing (a free month). Those payments are recorded from the
  ledger, with no call to Stripe. A new subscription by the same customer
  starts afresh.
- **The key.** `STRIPE_KEY_<ID>` needs Promotion Codes read. A subscription
  product also needs Invoices read, which it has already if you followed
  "Set up". A one-time product also needs Checkout Sessions read, and needs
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
- **With `stripeAccount`** (below), every checkout has to name its product,
  not only those that carry a link's code. `checkoutReferral` does so when
  you pass it `product`. On a Payment Link, set `referral_product` as
  metadata on the link.
- **Your checkout has to take promotion codes.** Set
  `allow_promotion_codes: true` on the Checkout Session, or the same option
  on a Payment Link.

The commission is on what the customer paid, so a discount lowers it.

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
see its link or terms, and the welcome email no longer mentions it. Nothing
else changes: a sale that names a partner's code still earns, so links
already in circulation and subscriptions already running pay as promised,
and refunds still count. At least one product must stay listed.

To stop paying on it as well, set its `rateBps` to 0, and in admin clear the
own rate of any partner who has one. A partner's own rate replaces the
product's, even when the product's is 0.

A product removed from the config records no more sales. Keep its
`STRIPE_WEBHOOK_SECRET_<ID>` set for as long as its past sales can be
refunded, so its endpoint still handles refunds and disputes.

If the product shared a Stripe account with another, keep `stripeAccount`
on the one that remains. It must go on leaving the retired product's
renewals alone.

## Upgrading

`npm install partnerkit@latest`, then `npm run deploy`, which applies any
new database migrations before the new code is deployed. (`npm update` is not
enough: before 1.0 it stays on the minor version you have, so it would go
from 0.1.0 to 0.1.1 but never to 0.2.0.) Read the release notes first: a
release that needs two steps says so.
