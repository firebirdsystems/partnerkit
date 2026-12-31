# Campaigns and click counts

A partner who posts their link in several places can find out which one
brings sales. On the portal's **Campaigns** page they make a link for each,
with a name ("Spring newsletter") and an ending for the code, so
`?ref=sarah` gets a sibling, `?ref=sarah-spring`. The page then shows new
customers, sales and earnings for each campaign, and for the plain link
("No campaign"). The admin's **Results** page, grouped by
campaign, has the same for every partner, with the value of the sales and a CSV.
It can also be [grouped by partner and product](payouts.md#results).

There is nothing to set up, and your product's site needs no change.

## Codes

You approve the partner, not each campaign. A campaign's code always starts
with the partner's own code, and the portal refuses an ending that would
make it look like someone else's: `sarah` can't make `sarah-jones-spring` if
another partner has `sarah-jones`, or has applied for it. This is checked
only when the campaign is made, so look at Sarah's campaigns before you give
someone `sarah-jones`.

If the partner leaves the ending blank, the campaign gets a random code like
`campaign-7k2m9qxa4c`. So does any campaign of a partner whose own code is 63
or 64 characters long, which leaves no room for an ending. Avoid giving a
partner the code `campaign`; if one has it, other partners' random codes
start with `c-` instead.

Partners should copy their links from the portal. A mistyped code, such as
`?ref=sarah-sprng`, credits nobody. If a sale reaches Stripe with one, it is
listed under **Not recorded**.

A partner can have 50 campaigns at once, not counting archived ones, and 500
in all. Archiving a campaign only hides it: links already posted still credit
the partner.

If you change a partner's code, their campaigns keep the old beginning and
still work. If you disable the partner, all their campaigns stop.

## Refunds and promotion codes

A refund comes off the campaign the sale came by. One made after the
commission was paid out counts on the day of the refund, as in the partner's
monthly totals, so earnings for a period can be negative.

A Stripe [promotion code](promotion-codes.md) can name a campaign in its
`metadata.referral_code`, and its sales then count for that campaign. If it
names only the partner (`SARAH`), and the customer came by one of that
partner's campaign links, the campaign keeps the sale. A promotion code that
is merely spelled like a campaign's code credits nobody.

## In the feed

`GET /feed/v1/campaigns` has the same numbers. A
[connected site](connected-sites.md) can read them only if the partner
agreed to that when approving it.

## Counting clicks

Set `countClicks: true` on a product to show clicks for each campaign as
well, and the share of them that became customers:

```ts
notes: { /* ... */ countClicks: true },
```

Your product's site has to report each visit through the `PARTNERS` service
binding, so it has to be a Worker on the same Cloudflare account. There is no
public address for this, because anyone could inflate the count.

```ts
const referral = await captureKnownReferral(request, (code) => env.PARTNERS.partner(code))
// "notes" is the product's id in program.config.ts.
if (referral.clicked) ctx.waitUntil(env.PARTNERS.visit(referral.code, "notes"))
return withReferral(response, referral)
```

This keeps one number for each day, code and product. It stores nothing about
the visitor and sets no new cookie.

The counts are approximate:

- A visit counts when the visitor's referral cookie doesn't already hold the
  link's code, so a reload isn't counted. A visitor who refuses cookies
  counts every time, and so does a crawler.
- Some browsers load a link before it is clicked. That isn't counted, but it
  sets the cookie, so a real click after it isn't counted either. The sale is
  still credited.

Conversion is new customers for each click. Someone may click in one month
and buy in the next, so treat it as a guide over short periods. Also:

- Customers from before the product's first counted day are left out. If you
  turn `countClicks` off and on again, customers from the gap are included
  and conversion reads too high, so choose dates after it.
- A link shows no conversion for a period in which one of its new customers
  typed a promotion code, since they may never have clicked.
