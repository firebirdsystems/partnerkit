# The partner program spec

What a program running this software says to other software: a dashboard a
partner runs, or a registry that lists programs. Three documents, each with a
JSON Schema beside this file, and one way for a site to be let in by a
partner ("Connect", below).

| Document            | Address                                                                                                                     | Who may read it   | Schema                               |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------ |
| Program description | `GET /.well-known/partner-program.json`                                                                                     | anyone            | `partner-program.schema.json`        |
| Program status      | `GET /.well-known/partner-program-status.json`                                                                              | anyone            | `partner-program-status.schema.json` |
| Partner feed, v1    | `GET /feed/v1/summary`, `GET /feed/v1/terms`, `GET /feed/v1/campaigns`, `GET /feed/v1/commissions`, `DELETE /feed/v1/token` | a partner's token | `feed-v1.schema.json`                |

A site a partner has connected reads the summary too, and the campaigns if
the partner agreed to that.

The spec has its own version, apart from the software's. The software's
version is in the description and the status, under `software.version`.

## Versions

- **Description and status** carry `spec`. Within a spec version a field may
  be added, so read what you know and ignore the rest. A field changed or
  taken away makes a new spec version.
- **The status** is at `1`.
- **The description** is at `1` or `2`. Spec 2 differs only in a product's
  `terms`, which can then be a fixed amount, or pay on a customer's first
  payment only. A program sends `2` only when one of its products has such
  terms, so software that reads spec 1 goes on reading every other program.
  Software that reads spec 2 reads both: a spec 1 `terms` is a valid spec 2
  one.
- **The feed** is versioned in its path. The fields of a `v1` response are
  fixed: none changed, taken away or added. A change is `/feed/v2/`. An
  endpoint may be added under `/feed/v1/`; `DELETE /feed/v1/token`,
  `GET /feed/v1/campaigns` and `GET /feed/v1/terms` were.

## Program description

Everything here is already public on the program's own page.

- `spec`, `software.version`
- `company`, `site`: who runs the program, and their site's origin
- `program_url`: the page that describes the program and takes applications
- `portal_url`: where partners sign in
- `feed_url`: the base of the feed, ending in `/feed/v1/`
- `status_url`: the status document
- `cookie_days`: how long a visitor who came through a partner's link stays credited
- `products[]`: what partners are offered, each with `product` (its id), `name`, `url`,
  `sale` (`subscription` or `one_time`) and `terms`, which say how much with one of the first two and how
  long with one of the next two:
  - `rate_bps`: the partner's share of the pre-tax payment, in basis points
  - `amounts` (spec 2): a fixed amount for each payment that earns, whatever the customer paid, by the
    currency they pay in: `{ "usd": 1500, "eur": 1400 }`, in the currency's smallest unit. A payment in a
    currency not listed earns nothing.
  - `months`: how long a customer's payments earn, from their first commissioned payment; `null` for no
    limit, and for a one-time sale
  - `payments` (spec 2): how many of a customer's payments earn, counted from their first commissioned
    payment. `1` is the first payment only.
  - `hold_days`: days before a commission can be paid out

  In spec 1, `terms` always has `rate_bps` and `months`.

- `totals`: what the program has paid out. Only in a program that chooses to show it. Payouts are added a
  whole month or more at a time, each currency on its own, once they went to at least 5 partners, so a change
  in the totals never comes from fewer. A month counts from a day after it ends (UTC):
  - `as_of`: the end of the newest month counted. Older payouts may still be waiting to be added.
  - `partners_paid`: how many partners the counted payouts went to
  - `paid_out[]`: each `currency`, and `at_least`, the total rounded down to two figures, in the
    currency's smallest unit

- `connect`: only in a program that lets other sites ask its partners to show them their earnings (see
  "Connect"):
  - `url`: where a site asks, ending in `/connect/v1/grants`
  - `sites[]`: the origins of the sites the program allows
  - `scopes[]`: what a site can ask to read, `totals` and `campaigns`. A
    program from before scopes has no such field, and grants totals only.

A partner may have terms of their own; the feed gives those.

The program reports its totals itself, and nothing here proves them. Software
that shows them should say so.

## Program status

Whether the program's tracking looks alive, without saying anything of its
sales: each answer is "within the last N days", and N is in `windows`.

- `spec`, `software.version`, `generated_at`
- `database`: `ok`; or `error` or `not_configured`, with status 503 and nothing below
- `windows.daily_run_days`, `windows.webhook_days`
- `daily_run`: `ok`, `late` or `never`. The daily run is what makes held commissions payable.
- `webhooks[]`: for each product on offer, `product` and `state`:
  - `ok`: a signed Stripe event reached its endpoint within `webhook_days`
  - `quiet`: one has, but not that recently
  - `never`: none has
  - `not_configured`: the endpoint has no signing secret, or the product has
    `promotionCodes` and no Stripe key. Another key that is missing doesn't
    show here; the admin's Test page checks for it.

For a product that hears from Stripe less than once in `webhook_days`, the
moment `quiet` turns to `ok` shows that an event arrived that day. The status
gives away that much and no more: not how many events, nor what they were.

A test-mode event counts, so a program's owner can prove an endpoint by
sending one from Stripe. This checks that Stripe reaches the program and the
signature holds. It can't show that a given sale is credited to the right
partner.

## Partner feed, v1

`Authorization: Bearer <token>`. A partner makes tokens on the portal's
Account page, as many as ten at once, each with a name, and revokes them
there. Amounts are in the currency's smallest unit (cents).

- `GET /feed/v1/summary`: per product and currency, the partner's terms,
  lifetime and this-month totals, and what is held and payable now. Its
  `terms` has the fields it had before there were fixed amounts: a fixed
  amount shows as `rate_bps: 0`, and first payment only as `months: 1`.
- `GET /feed/v1/terms`: for each product on offer, `product`, `name`, `sale`
  and the partner's `terms` in full, as the program description has them,
  with the partner's own rate or amounts where the program gave them some.
- `GET /feed/v1/campaigns`: the partner's results by campaign, one row for
  each campaign and product with a sale or a click. A campaign is a code the
  partner made beside their main one, for one place they post their link;
  `campaign` is its name, `code` its code, and `archived` whether the partner
  has put it away. The row whose `campaign` and `code` are `null` is the
  partner's plain link. `totals[]` has, for each currency, lifetime and
  this-month `referrals`, `paid_sales` and `earned`; it is empty when there
  were clicks and no sale. `clicks` is `null` for a product that doesn't count
  them; otherwise `lifetime` and `month`.
  A commission's row in `/feed/v1/commissions` doesn't name its campaign.
- `GET /feed/v1/commissions`: the partner's commissions, newest first.
  `?limit=` (1 to 500, default 100), `?cursor=` (the previous page's
  `next_cursor`), `?since=` (an ISO time: only rows changed since). For
  `since`, pass the `next_since` of the previous pull's first page, not your
  own clock. It reaches a few minutes back, so rows can come again: match
  them on `id`.
  `reversed_reason` is `refund`, `dispute`, `self_referral` or
  `outside_window`. A row already paid out stays `paid`; what was taken back
  is a separate row with a negative amount.
- `DELETE /feed/v1/token`: revokes the token the request carries, and answers
  `{ "revoked": true }`. For software that holds a partner's token and should
  no longer: on disconnect, or after a breach.

Errors are `{ "error": "..." }` with status 400, 401, 403, 404, 405, 429 or 503.

The feed carries what the portal shows and nothing more: no customer
details, no Stripe ids.

## Connect

For a site that shows a partner what they have earned at several programs,
without the partner making a token at each. The program's config names the
sites it allows, and its description repeats them under `connect`. A site
reads nothing until the partner approves it, and then only that partner's
`GET /feed/v1/summary`, and their `GET /feed/v1/campaigns` if that was asked
for and approved.

**What a site's word is worth.** A site says which email address is asking.
The program takes that as a reason to send that address one email, and as
nothing more. The partner's click on the program's own email is what
approves, so a site, or someone holding its key, can read only the partners
who said yes.

### A signed request

Every request from a site carries `Authorization: Bearer <jwt>`: a JWT
signed with ES256, by a key the site publishes as a JWK set at
`<its origin>/.well-known/jwks.json`. The header names the key (`kid`). The
claims:

- `iss`: the site's origin, as the program's config has it
- `aud`: the program's origin, the one its `connect.url` is on. A request
  made for one program is refused by every other.
- `htm`, `htu`: the request's method, and its address without the query
- `exp`: when it stops working, in seconds. No more than five minutes
  ahead; a site makes one for each request.
- `grant`: the grant the request is about, and when asking, `email`
- `scope`, when asking: `totals` (the default) or `campaigns`, which is the
  totals and the campaigns

A program keeps a site's keys for ten minutes, and fetches them again at
once (at most once a minute) for a `kid` it hasn't seen. So a site can
publish a new key beside the old one and start signing with it, and a key it
takes out of the set stops working within ten minutes.

### Asking, reading, ending

- **`POST /connect/v1/grants`**, claims `email` and `grant`. The grant id is
  the site's to choose: 32 random bytes as base64url, 43 characters. The
  answer is `202 { "asked": true }` whether or not the address is a partner
  there, so it can't be used to find out. An active partner is emailed a
  link that works once, for 24 hours. Asking again with the same grant id,
  five minutes or more later, sends another email; either link approves it.
  Asking under a new grant id ends the links sent for the old one. A partner
  is sent five such emails a day at most, whichever sites ask, and the answer
  doesn't say when one wasn't sent.
- **Asking for campaigns.** With the claim `scope: "campaigns"`, the email
  and the approval page say that the site would read the partner's campaigns
  too. Ask only a program whose description lists `campaigns` under
  `connect.scopes`: an older one ignores the claim and grants totals. To add
  campaigns to a grant that reads totals, ask again with the scope, under the
  same grant id or a new one; the grant reads what it did until the partner
  approves. A grant that reads campaigns isn't asked about again. `400` for
  a scope that is neither.
- **The partner approves** on a page of the program's portal, which then
  links to `<the site's origin>/connect/return`. A site should have a page
  there. Approving ends any earlier grant of that partner's to the same
  site.
- **Starting from the program.** The Account page of the program's portal
  links a signed-in partner to
  `<the site's origin>/connect/start?program=<the program's hostname>`, for
  each allowed site they haven't connected. A site should have a page there
  that offers to connect that program once its visitor has signed in. The
  link says which program and nothing about the partner, and it approves
  nothing: the site still asks with `POST /connect/v1/grants`, by the address
  its visitor signed in with, and the program's email is still what approves.
  Anyone can make such a link, so a site should ask its visitor before it
  sends the request.
- **`GET /feed/v1/summary`**, claim `grant`: the summary, as a feed token
  gets it. `403 { "error": "No live grant." }` for a grant that is waiting,
  has ended or never was: the three look the same.
- **`GET /feed/v1/campaigns`**, claim `grant`: the campaigns, for a grant
  approved with `scope: "campaigns"`. `403` with its own message for a live
  grant that reads totals only. A grant reads nothing else under
  `/feed/v1/`.
- **`DELETE /connect/v1/grants`**, claim `grant`: the site gives the grant
  up. `200 { "revoked": true }` whether or not there was one.

A grant has no end date. It ends when the site gives it up, when the partner
disconnects the site on the portal's Account page, when the partner's
sign-in email changes or the partner is disabled, and when the program takes
the site out of its config: the site is refused at once, and the grants are
deleted by the next daily run.

Other answers: `401` for a request that isn't signed by an allowed site, or
whose claims don't fit, and for a feed request without a `grant`; `400` from
`/connect/v1/grants` without the claim it needs; `404` from
a program that allows no site; `503` when the site's keys couldn't be
fetched.
