/** Sends the program's email through Resend (https://resend.com), over its HTTP API. */

import type { SendEmail } from "./env"

/** For one message, with any further tries. */
const RESEND_TIMEOUT_MS = 10_000
/** Resend takes a few messages a second. One it refuses for that is offered again, this many times. */
const RETRIES = 3
/** Not worth waiting longer: a used-up daily quota says to come back much later. */
const LONGEST_WAIT_MS = 2000

/** How long to wait before another try, or null if this answer isn't a brief limit on the rate. */
function rateLimitWait(res: Response): number | null {
  if (res.status !== 429) return null
  const wait = Number(res.headers.get("Retry-After") ?? 1) * 1000
  return wait >= 0 && wait <= LONGEST_WAIT_MS ? Math.max(wait, 250) : null
}

/** `Name <email>`, quoting a name with characters that mean something in an address. */
function address(from: string | { email: string; name: string }): string {
  if (typeof from === "string") return from
  const name = /[^\p{L}\p{N}\p{M} !#$%&'*+/=?^_`{|}~-]/u.test(from.name)
    ? `"${from.name.replace(/["\\]/g, "\\$&")}"`
    : from.name
  return `${name} <${from.email}>`
}

/** For createProgram's email option. Throws with Resend's answer if a send fails or the key is missing. */
export function resend(apiKey: string | undefined): SendEmail {
  return {
    async send(message) {
      if (!apiKey) throw Object.assign(new Error("the Resend API key is not set"), { code: "not_offered" })
      const signal = AbortSignal.timeout(RESEND_TIMEOUT_MS)
      const post = () =>
        fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            // Workers send none of their own, and some APIs refuse a request without one.
            "User-Agent": "partnerkit",
          },
          body: JSON.stringify({
            from: address(message.from),
            to: message.to,
            subject: message.subject,
            text: message.text,
            html: message.html,
            reply_to: message.replyTo,
          }),
          signal,
        })
      let res = await post()
      let wait = rateLimitWait(res)
      for (let i = 0; i < RETRIES && wait !== null; i++) {
        await res.body?.cancel()
        await new Promise((done) => setTimeout(done, wait!))
        res = await post()
        wait = rateLimitWait(res)
      }
      if (!res.ok) {
        const answer = (await res.text()).slice(0, 300)
        const error = new Error(`Resend returned ${res.status}: ${answer}`)
        // About the key, the From domain or a limit, and not about this recipient. Until a domain is
        // verified, Resend still sends to the account's own address, so that refusal is about one.
        const oneAddress = /only send testing emails to your own/i.test(answer)
        if (([401, 403, 429].includes(res.status) && !oneAddress) || /API key is invalid/i.test(answer))
          Object.assign(error, { code: "not_offered" })
        throw error
      }
      // Accepted. An answer that can't be read doesn't make the send a failure.
      const { id } = (await res.json().catch(() => ({}))) as { id?: unknown }
      return { messageId: typeof id === "string" ? id : "" }
    },
  }
}
