/** Sends the program's email through Resend (https://resend.com), over its HTTP API. */

import type { SendEmail } from "./env"

const RESEND_TIMEOUT_MS = 10_000

/** `Name <email>`. A name with characters that mean something in an address is quoted, as mail headers require. */
function address(from: string | { email: string; name: string }): string {
  if (typeof from === "string") return from
  const name = /[^\p{L}\p{N}\p{M} !#$%&'*+/=?^_`{|}~-]/u.test(from.name)
    ? `"${from.name.replace(/["\\]/g, "\\$&")}"`
    : from.name
  return `${name} <${from.email}>`
}

/**
 * For createProgram's email option. A send that fails throws with what Resend answered, which
 * the caller logs. So does a missing key: the rest of the service works without email.
 */
export function resend(apiKey: string | undefined): SendEmail {
  return {
    async send(message) {
      if (!apiKey) throw new Error("the Resend API key is not set")
      const res = await fetch("https://api.resend.com/emails", {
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
        signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`Resend returned ${res.status}: ${(await res.text()).slice(0, 300)}`)
      // Accepted. An answer that can't be read doesn't make the send a failure.
      const { id } = (await res.json().catch(() => ({}))) as { id?: unknown }
      return { messageId: typeof id === "string" ? id : "" }
    },
  }
}
