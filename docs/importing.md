# Importing partners

To bring partners from another tool, open **Import many from a CSV** at the foot
of the admin's Partners page. Paste the file, or rows copied from a spreadsheet,
check what will be added, and add them all at once. If one line is wrong, nobody
is added and the page says which line.

```csv
name,email,paypal_email,code,rate:notes,notes
Sarah Lee,sarah@example.com,sarah.pay@example.com,sarah,30,Runs a podcast
Tom Diaz,tom@example.com,,tomd,,
```

| Column                        | What it holds                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `name`, `email`, `code`       | Needed. The email is the one they sign in with.                                           |
| `paypal_email`                | Where you pay them, if by PayPal. They can add it in the portal.                          |
| `rate:<product>`              | Their own percentage for a product, by its id in the config. Blank is the program's rate. |
| `amount:<product>:<currency>` | The same for a product that pays fixed amounts: `amount:notes:usd`, holding `15`.         |
| `notes`                       | For you. Partners don't see it.                                                           |

- **Nobody is emailed.** When your links work, tell them from
  [Email partners](agreement.md#emailing-your-partners), which goes to every
  active partner, or send one the standard welcome from their own page.
- **Someone already here is left as they are,** going by their email, so the same
  file can be pasted again after adding to it. If they have changed their email
  since, take their line out.
- **A partner is one line.** Take line breaks out of the notes.
- **Past sales and balances aren't imported.** The ledger holds only what Stripe
  tells it. Pay what you owe in the old tool.
- If you have [partner terms](agreement.md), the portal asks each of them to
  accept.

## From Lemon Squeezy

Lemon Squeezy's affiliate programs close on March 31, 2027. A command writes your
active affiliates to a CSV for the page above. You need Node 22 and an API key
from `app.lemonsqueezy.com/settings/api`, in live mode. In your program's folder:

```sh
read -rs LEMONSQUEEZY_API_KEY && export LEMONSQUEEZY_API_KEY   # paste the key, then Enter
npx partnerkit lemonsqueezy --product notes
```

It runs on your computer, only reads, and sends the key to nobody but Lemon
Squeezy. Delete the key there, and the file, when you have finished. The file has
people's emails in it, so don't commit it.

- **Rates are worked out, so check them.** Lemon Squeezy's API doesn't give an
  affiliate's rate. With `--product`, the command compares what their past orders
  paid them with what the customer paid before tax, and lists the ones to look at.
  If every order was the same price, a flat amount looks the same as a percentage,
  so those are listed too. Clear a rate to give that partner the program's. If you sell several products,
  name the Lemon Squeezy products for each:
  `--product notes=12345 --product atlas=23456,34567`.
- **Every partner earns on every product.** The command lists affiliates you had
  limited to some. Give them a rate of `0` for the others.
- **Each code is their Lemon Squeezy affiliate id,** which should be the number in
  their old links (`?aff=1234`). Lemon Squeezy's documentation doesn't say that it
  is, so compare one with a real link before you import.
- **Old links to your own site can keep working.** Have the site read `aff` when a
  link has no partner's `ref`:

  ```ts
  const isPartner = (code: string) => env.PARTNERS.partner(code)
  let referral = await captureKnownReferral(request, isPartner)
  if (!referral.setCookies.length) referral = await captureKnownReferral(request, isPartner, { param: "aff" })
  return withReferral(response, referral)
  ```

  Links to a page on Lemon Squeezy stop working when it closes, so those partners
  need their new link, which is in the portal. So do the few whose id has under
  four digits: they get a new code, such as `aff-12`.

- **If your checkout sets `client_reference_id`** to a number of its own, such as a
  user id, set [`codeIn: "metadata"`](product-site.md) on that product first.
  Otherwise a sale could be credited to the partner whose code is that number.
- **Customers they already sent you aren't carried over.** A subscription moved to
  Stripe earns its partner nothing until its metadata has their code as
  `referral_code`. If the product has a `stripeAccount` in the config, it also needs
  `referral_product` set to the product's id: see [Several products](products.md).
  Invoices from then on count, and a limit in months starts from
  the first of them, not from the original sale.
- **Unpaid commissions stay in Lemon Squeezy.** The command lists them.
