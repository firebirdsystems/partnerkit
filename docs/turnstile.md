# Keeping bots off the application form

Anyone can post the application form. It already has a hidden field that
catches simple bots and a limit per address. If you still get junk, add
[Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/), which
checks that a browser with a person behind it sent the form. It is off by
default.

It stops scripts. It doesn't stop a person who fills in the form to sell you
something, so you will still decline some applications.

With it on, applying needs JavaScript. Cloudflare receives the visitor's
network address and details of their browser, so mention that in your privacy
notice.

## Setting it up

In the Cloudflare dashboard, add a Turnstile widget. Its hostnames must include
the one your application form is on. It gives you a site key, which is public,
and a secret key.

**Show the widget first, then require it.** Between the two, applications are
accepted without the check. The other way round, they are refused.

### With the built-in program page

1. Add the site key to `vars` in `wrangler.jsonc`, then `npm run deploy`:

   ```jsonc
   "TURNSTILE_SITEKEY": "0x4AAAAAAA...",
   ```

2. Open the page and check that the widget is there.
3. `npx wrangler secret put TURNSTILE_SECRET`. The check is required as soon as
   this is saved.

### With a form on your own site

1. Add the widget inside your form, above the button, and publish it:

   ```html
   <div class="cf-turnstile" data-sitekey="0x4AAAAAAA..." data-action="partner-application"></div>
   <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
   ```

   Keep `data-action` as it is: a token with another action is refused. If your
   site sends a Content-Security-Policy, allow
   `https://challenges.cloudflare.com` in `script-src` and `frame-src`.

2. In your partner program's folder,
   `npx wrangler secret put TURNSTILE_SECRET`. `TURNSTILE_SITEKEY` isn't needed.

The token must come from the hostname of the config's `site` (or
`SITE_ORIGIN`), with or without `www.`.

Then send a test application.

## When something is wrong

- **The form was sent before the check finished:** the applicant is asked to go
  back, wait for it and send the form again.
- **The check fails:** the applicant is asked to reload the form and try again.
- **Cloudflare can't be asked, or the secret is wrong:** the applicant is asked
  to try again in a few minutes.

In each case nothing is stored and you get no email.

The Worker's logs say why, on lines starting with `[turnstile]`, except for an
ordinary failed check. To turn it off, run
`npx wrangler secret delete TURNSTILE_SECRET`.

## Local development

Cloudflare has [test keys](https://developers.cloudflare.com/turnstile/troubleshooting/testing/).
These let everyone through, so never use them in production:

```sh
# .dev.vars
TURNSTILE_SITEKEY=1x00000000000000000000AA
TURNSTILE_SECRET=1x0000000000000000000000000000000AA
```

A test application needs the tables in your local database too:
`npx wrangler d1 migrations apply partner-program --local`.
