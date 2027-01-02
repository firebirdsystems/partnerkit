# partnerkit

A partner (affiliate) program that runs as one Cloudflare Worker on your own
account. It listens for your Stripe sales, keeps the commission ledger, and gives
partners a portal and you an admin. There is no monthly fee and no share of
your sales, no third-party script on your pages, and your partners' data
stays in your own database.

![The partner portal's overview: referrals, sales and earnings for each product](.github/portal.png)

## What you get

- **A ledger from Stripe's own events.** One commission per payment that
  names a partner's code, reduced or reversed by refunds and disputes in
  whatever order they arrive. Subscriptions and one-time sales, several
  products, several Stripe accounts. A partner can be credited by a Stripe
  promotion code as well as by a link.
- **A partner portal.** Sign-in by emailed link, referral links with wording
  to copy and your logos to download, a link for each campaign with its own
  results, each commission as it comes in (with no customer details), CSV
  export, and tokens for a JSON feed.
- **Terms you choose.** A percentage or a fixed amount, for some months, for
  as long as a subscription lasts, or on the first payment only.
- **An admin** behind Cloudflare Access: applications, partners, per-partner
  rates, payouts recorded against what is payable, and what each partner was
  paid in a year. Partners can be [imported](docs/importing.md) from Lemon
  Squeezy or another tool. Partners get an email when you record a payout, and you get
  one a week when something is waiting for you.
- **A program page** with your terms and an application form, served when
  the config's `site` is the service itself, for a company with no site of
  its own to put one on.
- **A public description and status** at `/.well-known/partner-program.json`
  and `/.well-known/partner-program-status.json`, so a partner or a
  directory can see the terms and that tracking is working.

Payouts are made by you, by PayPal or however you choose, and recorded in
admin. The software moves no money.

## Start

Copy [`template/`](template/) and follow its [README](template/README.md):
about nine steps from an empty folder to a test sale. [`docs/`](docs/) covers
payouts, promotion codes, several products and the rest.

```ts
// worker.ts
import { createProgram } from "partnerkit"
import config from "./program.config"

export { PartnerLookup } from "partnerkit"
export default createProgram(config)
```

```ts
// program.config.ts
import type { ProgramConfig } from "partnerkit"

const config: ProgramConfig = {
  company: "Example Co",
  site: "https://partners.example.com",
  programPath: "/program",
  products: {
    notes: {
      name: "Example Notes",
      url: "https://notes.example.com/",
      blurb: "Example Notes keeps a team's notes in one place:",
      sale: "subscription",
      terms: { rateBps: 2000, months: 12, holdDays: 60 },
    },
  },
}

export default config
```

Changing a rate or adding a product is an edit to that file and a deploy.
A commission keeps the terms it was recorded under.

## What it needs

- A Cloudflare account with a domain: Workers, D1, Email Sending, and
  Access (Zero Trust) for admin. Partners sign in by emailed link, and
  sending to them through Cloudflare needs the Workers Paid plan: on the Free
  plan, it sends only to addresses verified on your account. Or send through
  Resend, or another service you connect.
- A Stripe account per product, or one shared between them.
- A product site that carries a partner's code from `?ref=` to the Stripe
  checkout. `partnerkit/site` does this in a few lines; see the template's
  README. The package ships as TypeScript, so that site needs a bundler or a
  runtime that loads TypeScript (Wrangler, Vite, esbuild, Bun, Deno).

## For partners and directories

The JSON feed and the two public documents are specified in
[`spec/`](spec/), with JSON Schemas. The feed is versioned in its path
(`/feed/v1/`): its fields don't change within a version.

`connect` in the program config names sites that may ask your partners to
show them their earnings, such as partnerkit.net, where a partner sees every
program they belong to in one place. A site reads nothing until the partner
approves it from an email your program sends. Off unless you set it.

## Security

See [SECURITY.md](SECURITY.md) for how to report a problem.

## Licence

MIT.

[![As seen on Open Source Alternatives](https://www.opensourcealternatives.to/badge-osa.svg)](https://www.opensourcealternatives.to)
