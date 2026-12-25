# Carrying the code to the checkout

The [template's README](../template/README.md#your-products-site) has the code
to add. This page covers the other cases.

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
- `env.PARTNERS` in that code is a binding from your site's Worker to this one.
  `env.PARTNERS.partner(code)` gives `{ code, name }` or `null`, so it can
  also show a visitor who referred them. A site that is not a Worker on the
  same account can use `captureReferral(request)`, which takes any value
  that could be a code. The service logs and ignores a sale whose code no
  partner owns.

  ```jsonc
  "services": [{ "binding": "PARTNERS", "service": "partner-program", "entrypoint": "PartnerLookup" }]
  ```

- To show partners how many visitors their links bring, see
  [Counting clicks](campaigns.md#counting-clicks).
