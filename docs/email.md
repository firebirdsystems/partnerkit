# Another email service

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

If it refuses because nothing can be sent for now, such as a used-up quota or a
revoked key, give the error a `code` of `"not_offered"`. An email to all your
partners then stops and carries on the next day, instead of trying everyone and
listing them as failed: `throw Object.assign(new Error("over quota"), { code: "not_offered" })`.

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
