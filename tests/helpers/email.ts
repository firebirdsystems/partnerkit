import type { SendEmail } from "../../src/env"

type Sent = Parameters<SendEmail["send"]>[0]

/** A send_email binding that keeps what it was given. */
export function fakeEmail(): SendEmail & { sent: Sent[]; links: () => string[] } {
  const sent: Sent[] = []
  return {
    sent,
    send: async (msg) => {
      sent.push(msg)
      return { messageId: `m${sent.length}` }
    },
    /** Every portal sign-in link in the messages so far, oldest first. */
    links: () => sent.flatMap((m) => m.text.match(/https:\/\/\S+\/portal\/login\/[A-Za-z0-9_-]{43}/g) ?? []),
  }
}
