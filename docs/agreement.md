# Partner terms

Your program should have written terms: what you pay and when, what partners
may not do, and how either side can end it. You write and publish them.
partnerkit asks partners to accept them and records that they did.

[Sample partner terms](sample-partner-terms.md) are there to start from. They
are an example, not legal advice, and nothing in partnerkit publishes them for
you. Have a lawyer where you do business review what you publish.

These are not the commission terms in `products`, which decide what a sale
earns. Make sure the two say the same.

## Setting it up

```ts
agreement: {
  url: "https://example.com/partners/terms",
  version: "2027-01-15",
},
```

- **Applicants** must tick a box to apply. The built-in program page has it.
- **Partners** who haven't accepted this version, those you add in the admin
  included, are asked at the top of the portal's main pages.
- **The admin** shows on its first page who has accepted the current version,
  and on each partner's page every version they accepted: when, where, at
  what address and under which email.

A partner who hasn't accepted can still use the portal, and their links still
earn. Whether to go on with someone who won't accept is your decision.

partnerkit records the address and version, not the text. Keep a copy of every
version you publish, best of all at an address of its own.

An email typed into an application isn't proof of who typed it. A partner who
accepts in the portal has signed in through a link sent to theirs.

## If the application form is on your own site

Add the box to your form. Its value must be the config's `version`:

```html
<label>
  <input type="checkbox" name="agreement" value="2027-01-15" required />
  I agree to the <a href="/partners/terms">partner terms</a>
</label>
```

An application without it is refused, so the first time, publish the form
before you deploy the setting. For a later version, the form and the setting
must name the same one, so changing them takes two deploys, and an application
sent between them is refused. Have both ready, deploy the service, and publish
the form as soon as it finishes. An applicant who had the form open is refused
as well: nothing is stored, and they are asked to go back, reload the form and
try again.

## Changing your terms

1. Publish the new version, and keep the old one.
2. Change `version` in the config (and `url`, if it moved), and on your own
   form if you have one. Deploy.
3. In the admin, under **Email partners**, start from the notice about new
   terms and say what changed.

Your terms should say how much notice partners get. A new rate applies from
the deploy, whatever the terms say, so deploy it when the notice is over.

A sale gets the rate in force when Stripe's event is recorded, which is usually
seconds after the payment. Stripe retries a failed delivery for up to three
days. If your terms promise the old rate, or payment until the day someone
leaves, check in Stripe that no delivery is failing before you change a rate or
disable a partner.

## Emailing your partners

**Email partners** in the admin sends a message to every active partner, or to
those who haven't accepted the current terms. You see a preview and how many
it goes to before anything is sent. Each partner gets an email of their own,
and replies go to `ADMIN_EMAIL`.

Up to 20 go out at once. The daily run sends the next 20 of the oldest notice
still going out, or you can send them from the notice's page. While emails about
[payouts](payouts.md#recording-several-at-once) are waiting as well, the two take
turns, a day each. Each partner is tried once. The page lists any that
failed, with a button to try them again, and the weekly email tells you too. A
failed one may still have arrived, if the email service was slow to answer. If the
service refuses everything, such as when a daily quota is used up, the rest wait
for the next daily run. After two days of that, the weekly email tells you, if the
service lets that one through. The notice's page always shows how many wait.

Partners disabled before their turn are skipped, and so are those who accept
the terms before a notice about them reaches them. A notice to partners who
haven't accepted goes no further once other terms are deployed, and you can
stop any notice from its page.

It is for news that partners need, such as new terms. It adds no unsubscribe
link, which the law in many places requires in promotions.

### Sending more at a time

The limit of 20 suits the Workers Free plan, which allows a Worker 50 requests at
a time. On the Workers Paid plan, set a higher one in `program.config.ts`:

```ts
emailsPerRun: 200,
```

It can be up to 1000, and also covers emails about payouts recorded together. A
press of the button stops after about 15 seconds, however many that was. The daily
run goes on for up to 10 minutes. Either stops when your email service refuses to
take more, such as at its own daily limit, and the rest wait for the next run.
