# The program page, colors and wording

## The program page

`site` in the config is your company site's origin, and `programPath`
(default `/partners`) is the program page's path on it. That page carries
the application form, which posts to this service's `/apply`. Applicants
land on `<programPath>/thanks`.

With no site of your own, set `site` to this service's address, as the
example config does, and the service serves a built-in page at
`programPath`. In that case, don't choose a path the service already uses
(`/apply`, or anything under `/admin`, `/portal`, `/webhooks`, `/feed/v1`,
`/connect/v1` or `/.well-known`). Those
routes take precedence, so the page is never shown, and the service logs a
warning when the page is requested. On a site elsewhere, any path is fine.

### The form on your own site

Put it on the page at `programPath`, on the site named by `site`. A form posted
from any other address is refused. These are all the fields:

```html
<form id="apply" method="post" action="https://partners.example.com/apply">
  <label>Name <input name="name" required maxlength="200" autocomplete="name" /></label>
  <label>Email <input name="email" type="email" required maxlength="254" autocomplete="email" /></label>
  <label>PayPal email (optional) <input name="paypal_email" type="email" maxlength="254" /></label>
  <label>Code you'd like (optional) <input name="code" maxlength="100" /></label>
  <label>Where would you share us? <textarea name="about" maxlength="2000"></textarea></label>
  <!-- Only bots fill this in. Keep it hidden. -->
  <label hidden aria-hidden="true"
    >Leave this empty <input name="company_url" tabindex="-1" autocomplete="off"
  /></label>
  <button>Send application</button>
</form>
```

Keep `id="apply"`: a refused application links back to it. If you set
`agreement`, the form needs [its checkbox](agreement.md#if-the-application-form-is-on-your-own-site).
To keep bots off either form, see [Turnstile](turnstile.md).

If your product sites greet visitors with the partner's name, as the lookup
lets them, say beside the Name field that it is shown.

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
