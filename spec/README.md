# The partner program spec

What a program running this software says to other software: a dashboard a
partner runs, or a registry that lists programs. Three documents, each with a
JSON Schema beside this file.

| Document            | Address                                                                     | Who may read it   | Schema                               |
| ------------------- | --------------------------------------------------------------------------- | ----------------- | ------------------------------------ |
| Program description | `GET /.well-known/partner-program.json`                                     | anyone            | `partner-program.schema.json`        |
| Program status      | `GET /.well-known/partner-program-status.json`                              | anyone            | `partner-program-status.schema.json` |
| Partner feed, v1    | `GET /feed/v1/summary`, `GET /feed/v1/commissions`, `DELETE /feed/v1/token` | a partner's token | `feed-v1.schema.json`                |

The spec has its own version, apart from the software's. The software's
version is in the description and the status, under `software.version`.

## Versions

- **Description and status** carry `spec`, now `1`. Within a spec version a
  field may be added, so read what you know and ignore the rest. A field
  changed or taken away makes a new spec version.
- **The feed** is versioned in its path. The fields of a `v1` response are
  fixed: none changed, taken away or added. A change is `/feed/v2/`. An
  endpoint may be added under `/feed/v1/`; `DELETE /feed/v1/token` was.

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
  `sale` (`subscription` or `one_time`) and `terms`:
  - `rate_bps`: the partner's share of the pre-tax payment, in basis points
  - `months`: how long a customer's payments earn, from their first commissioned payment; `null` for no
    limit, and for a one-time sale
  - `hold_days`: days before a commission can be paid out
- `totals`: what the program has paid out. Only in a program that chooses to show it. Payouts are added a
  whole month or more at a time, each currency on its own, once they went to at least 5 partners, so a change
  in the totals never comes from fewer. A month counts from a day after it ends (UTC):
  - `as_of`: the end of the newest month counted. Older payouts may still be waiting to be added.
  - `partners_paid`: how many partners the counted payouts went to
  - `paid_out[]`: each `currency`, and `at_least`, the total rounded down to two figures, in the
    currency's smallest unit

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
  - `not_configured`: the endpoint has no signing secret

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
  lifetime and this-month totals, and what is held and payable now.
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

Errors are `{ "error": "..." }` with status 400, 401, 404, 405 or 429.

The feed carries what the portal shows and nothing more: no customer
details, no Stripe ids.
