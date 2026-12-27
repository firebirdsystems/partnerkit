import { afterEach, describe, expect, it, vi } from "vitest"
import {
  accountChangedEmail,
  applicationEmail,
  confirmEmailEmail,
  connectEmail,
  loginLinkEmail,
  sendEmail,
  trySend,
  welcomeEmail,
  type Message,
} from "../src/email"
import { configure, program } from "../src/config"
import { normalizeCode } from "../src/codes"
import type { Env } from "../src/env"
import { fakeEmail } from "./helpers/email"

afterEach(() => vi.restoreAllMocks())

const msg: Message = {
  to: "a@example.com",
  subject: "Hello <you>",
  paragraphs: ["Hi & bye,\nline two", { url: "https://x.example/p?a=1&b=2", label: "Go" }],
}

describe("sendEmail", () => {
  it("sends text and an escaped HTML copy from the configured address", async () => {
    const email = fakeEmail()
    expect(await sendEmail({ EMAIL: email, EMAIL_FROM: "partners@example.com" }, msg)).toBe(true)
    expect(email.sent).toHaveLength(1)
    const sent = email.sent[0]!
    expect(sent.to).toBe("a@example.com")
    expect(sent.from).toEqual({ email: "partners@example.com", name: "Example Works Partners" })
    expect(sent.subject).toBe("Hello <you>")
    expect(sent.text).toBe("Hi & bye,\nline two\n\nhttps://x.example/p?a=1&b=2\n")
    expect(sent.html).toBe(
      `<div style="font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px">` +
        `<p>Hi &#38; bye,<br>line two</p>\n` +
        `<p><a href="https://x.example/p?a=1&#38;b=2">https://x.example/p?a=1&#38;b=2</a></p></div>`,
    )
    expect("replyTo" in sent).toBe(false)
  })

  it("breaks every line of a paragraph", async () => {
    const email = fakeEmail()
    await sendEmail(
      { EMAIL: email, EMAIL_FROM: "f@example.com" },
      { to: "t@example.com", subject: "s", paragraphs: ["a\nb\nc"] },
    )
    expect(email.sent[0]!.html).toContain("<p>a<br>b<br>c</p>")
  })

  it("links only a Link, never a URL in text", async () => {
    const email = fakeEmail()
    await sendEmail(
      { EMAIL: email, EMAIL_FROM: "f@example.com" },
      {
        to: "t@example.com",
        subject: "s",
        paragraphs: [
          "see https://a.example/x",
          "https://a.example/x and more",
          "https://a.example/x",
          { url: "https://a.example/<x>", label: "Go" },
        ],
      },
    )
    const html = email.sent[0]!.html!
    expect(html).toContain("<p>see https://a.example/x</p>")
    expect(html).toContain("<p>https://a.example/x and more</p>")
    expect(html).toContain("<p>https://a.example/x</p>")
    expect(html).toContain(`<p><a href="https://a.example/&#60;x&#62;">https://a.example/&#60;x&#62;</a></p>`)
    expect(html.match(/<a /g)).toHaveLength(1)
  })

  it("passes replyTo through when given", async () => {
    const email = fakeEmail()
    await sendEmail({ EMAIL: email, EMAIL_FROM: "f@example.com" }, { ...msg, replyTo: "r@example.com" })
    expect(email.sent[0]!.replyTo).toBe("r@example.com")
  })

  it("returns false without the binding or a From address", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const email = fakeEmail()
    expect(await sendEmail({ EMAIL: email }, msg)).toBe(false)
    expect(await sendEmail({ EMAIL_FROM: "f@example.com" }, msg)).toBe(false)
    expect(await sendEmail({}, msg)).toBe(false)
    expect(email.sent).toHaveLength(0)
    expect(error).toHaveBeenCalledWith(`[email] not configured; "Hello <you>" not sent`)
  })

  it("logs the code and message when the send fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const env: Env = {
      EMAIL_FROM: "f@example.com",
      EMAIL: {
        send: async () => {
          throw Object.assign(new Error("rejected"), { code: "E_SENDER" })
        },
      },
    }
    expect(await sendEmail(env, msg)).toBe(false)
    expect(error).toHaveBeenCalledWith(`[email] "Hello <you>" failed: E_SENDER rejected`)
    env.EMAIL = {
      send: async () => {
        throw new Error("down")
      },
    }
    expect(await sendEmail(env, msg)).toBe(false)
    expect(error).toHaveBeenLastCalledWith(`[email] "Hello <you>" failed:  down`)
  })
})

describe("messages", () => {
  it("loginLinkEmail greets by name and carries the link as its own paragraph", () => {
    const m = loginLinkEmail("s@example.com", "Sarah", "https://p.example/portal/login/abc")
    expect(m.to).toBe("s@example.com")
    expect(m.subject).toBe("Your sign-in link for Example Works Partners")
    expect(m.paragraphs[0]).toBe("Hi Sarah,")
    expect(m.paragraphs).toContainEqual({ url: "https://p.example/portal/login/abc", label: "Sign in" })
    expect(m.paragraphs.join(" ")).toContain("15 minutes")
    expect(m.replyTo).toBeUndefined()
  })

  it("welcomeEmail shows the code in upper case with the link and reply-to", () => {
    const m = welcomeEmail("s@example.com", "Sarah", "sarah-1", "https://p.example/l", "admin@example.com")
    expect(m.to).toBe("s@example.com")
    expect(m.subject).toBe("You're in: the Example Works partner program")
    expect(m.paragraphs[0]).toBe("Hi Sarah,")
    expect(m.paragraphs[1]).toContain("Your partner code is SARAH-1,")
    expect(m.paragraphs).toContainEqual({ url: "https://p.example/l", label: "Open your portal" })
    expect(m.paragraphs.join(" ")).toContain("7 days")
    expect(m.replyTo).toBe("admin@example.com")
    expect(welcomeEmail("s@example.com", "S", "c0de", "l").replyTo).toBeUndefined()
  })

  it("welcomeEmail names the products the code works on", () => {
    const example = program()
    const [cadence, harbor] = Object.values(example.products)
    const works = () => welcomeEmail("s@example.com", "Sarah", "sarah", "l").paragraphs[1]
    try {
      expect(works()).toBe(
        "Your application is approved. Your partner code is SARAH, and it works on both Cadence Notes and Harbor.",
      )
      configure({ ...example, company: "Acme", products: { harbor } })
      expect(works()).toBe("Your application is approved. Your partner code is SARAH, and it works on Harbor.")
      configure({ ...example, products: { cadence: { ...cadence!, unlisted: true }, harbor } })
      expect(works()).toBe("Your application is approved. Your partner code is SARAH, and it works on Harbor.")
      configure({ ...example, products: { cadence, harbor, third: { ...harbor, name: "Third" } } })
      expect(works()).toBe(
        "Your application is approved. Your partner code is SARAH, and it works on Cadence Notes, Harbor and Third.",
      )
    } finally {
      configure(example)
    }
  })

  it("every message uses the configured company name", () => {
    const example = program()
    configure({ ...example, company: "Acme" })
    try {
      expect(welcomeEmail("s@example.com", "Sarah", "sarah", "l").subject).toBe("You're in: the Acme partner program")
      expect(loginLinkEmail("s@example.com", "Sarah", "l").subject).toBe("Your sign-in link for Acme Partners")
      expect(confirmEmailEmail("s@example.com", "Sarah", "l").paragraphs[1]).toContain("of your Acme partner account")
      expect(accountChangedEmail("s@example.com", "Sarah", ["x"]).paragraphs[1]).toContain(
        "of your Acme partner account",
      )
    } finally {
      configure(example)
    }
  })

  it("confirmEmailEmail goes to the new address with the link", () => {
    const m = confirmEmailEmail("new@example.com", "Sarah", "https://p.example/l")
    expect(m.to).toBe("new@example.com")
    expect(m.subject).toBe("Confirm your new sign-in email")
    expect(m.paragraphs[0]).toBe("Hi Sarah,")
    expect(m.paragraphs).toContainEqual({ url: "https://p.example/l", label: "Confirm this address" })
    expect(m.paragraphs.join(" ")).toContain("24 hours")
  })

  it("accountChangedEmail lists each change on its own line", () => {
    const m = accountChangedEmail(
      "old@example.com",
      "Sarah",
      ["Sign-in email: new@example.com", "PayPal email: p@example.com"],
      "admin@example.com",
    )
    expect(m.to).toBe("old@example.com")
    expect(m.subject).toBe("Your partner account details changed")
    expect(m.paragraphs[0]).toBe("Hi Sarah,")
    expect(m.paragraphs[1]).toBe(
      "These details of your Example Works partner account were just changed:\n- Sign-in email: new@example.com\n- PayPal email: p@example.com",
    )
    expect(m.replyTo).toBe("admin@example.com")
  })

  it("applicationEmail for a new application replies to the applicant", () => {
    const m = applicationEmail(
      "admin@example.com",
      { name: "Sam", email: "sam@example.com", about: "I write.", typedCode: "", requestedCode: null },
      "https://p.example/admin",
    )
    expect(m.to).toBe("admin@example.com")
    expect(m.subject).toBe("Partner application: Sam")
    expect(m.paragraphs).toEqual([
      "Sam <sam@example.com> applied to the partner program.",
      "I write.",
      { url: "https://p.example/admin", label: "Open the admin" },
    ])
    expect(m.replyTo).toBe("sam@example.com")
  })

  it("applicationEmail names the requested code before the notes", () => {
    const m = applicationEmail(
      "admin@example.com",
      { name: "Sam", email: "sam@example.com", about: "I write.", typedCode: "sam-pod", requestedCode: "sam-pod" },
      "https://p.example/admin",
    )
    expect(m.paragraphs).toEqual([
      "Sam <sam@example.com> applied to the partner program.",
      "Code asked for: SAM-POD",
      "I write.",
      { url: "https://p.example/admin", label: "Open the admin" },
    ])
  })

  it("applicationEmail quotes an invalid typed code as not stored", () => {
    const m = applicationEmail(
      "admin@example.com",
      { name: "Sam", email: "sam@example.com", about: "", typedCode: "Sarah Reads", requestedCode: null },
      "https://p.example/admin",
    )
    expect(m.paragraphs[1]).toBe(
      `Code asked for: "Sarah Reads", which can't be a code (Codes are 4–64 letters, digits, - or _.), so it wasn't stored.`,
    )
  })

  it("applicationEmail on a repeat says which code approval starts from", () => {
    const note = (
      typedCode: string,
      status: string,
      requested_code: string | null,
      requested_clash: "taken" | "shared" | null = null,
    ) =>
      applicationEmail(
        "admin@example.com",
        { name: "Sam", email: "sam@example.com", about: "", typedCode, requestedCode: normalizeCode(typedCode) },
        "https://p.example/admin/partners/3",
        { status, requested_code, requested_clash },
      ).paragraphs[1]
    expect(note("SARAH", "pending", "sarha")).toBe(
      "Code asked for: SARAH (not stored). The application on file asks for SARHA, so approval starts from that.",
    )
    expect(note("SARAH", "pending", null)).toBe(
      "Code asked for: SARAH (not stored). The application on file asks for none, so approval starts from an empty field.",
    )
    expect(note("Sarah", "pending", "sarah")).toBe("Code asked for: SARAH, the same as the application on file.")
    expect(note("SARAH", "active", "sarha")).toBe("Code asked for: SARAH (not stored).")
    // Without a usable code it still says what approval starts from.
    expect(note("", "pending", "sarah")).toBe("The application on file asks for SARAH, so approval starts from that.")
    expect(note("sarah!", "pending", "sarah")).toBe(
      `Code asked for: "sarah!", which can't be a code (Codes are 4–64 letters, digits, - or _.), so it wasn't stored. The application on file asks for SARAH, so approval starts from that.`,
    )
    expect(note("", "pending", null)).toBe("(No notes.)")
    expect(note("sarah-reads", "pending", "sarah", "taken")).toBe(
      "Code asked for: SARAH-READS (not stored). The application on file asks for SARAH, which is taken, so approval starts from an empty field.",
    )
    expect(note("", "pending", "sarah", "shared")).toBe(
      "The application on file asks for SARAH, so approval starts from that.",
    )
    expect(note("", "active", "sarah")).toBe("(No notes.)")
  })

  it("applicationEmail for a repeat gives the status on file", () => {
    const m = applicationEmail(
      "admin@example.com",
      { name: "Sam", email: "sam@example.com", about: "", typedCode: "", requestedCode: null },
      "https://p.example/admin/partners/3",
      { status: "active", requested_code: null, requested_clash: null },
    )
    expect(m.subject).toBe("Repeat partner application: Sam")
    expect(m.paragraphs[0]).toBe(
      "Sam <sam@example.com> applied again. That email is already on file (status: active), so nothing was stored; the applicant saw the usual thank-you.",
    )
    expect(m.paragraphs[1]).toBe("(No notes.)")
    expect(m.paragraphs[2]).toEqual({ url: "https://p.example/admin/partners/3", label: "Open the admin" })
    expect(m.replyTo).toBe("sam@example.com")
  })
})

describe("what an email tells someone who didn't expect it", () => {
  const text = (m: Message) => m.paragraphs.filter((p) => typeof p === "string").join("\n")

  it("is that ignoring a request changes nothing", () => {
    expect(text(confirmEmailEmail("a@example.com", "Sam", "https://x.example/"))).toContain(
      "If you didn't ask for this, ignore this email and nothing changes.",
    )
    const connect = connectEmail("a@example.com", "Sam", "site.example", "https://x.example/")
    expect(text(connect)).toContain("Someone signed in at site.example with this email address asked it to show")
    expect(text(connect)).toContain("site.example would be able to read your earnings totals here and nothing else.")
    expect(text(connect)).toContain("If you didn't ask for this, ignore this email and nothing is shared.")
  })

  it("is to reply at once when their account was changed", () => {
    expect(text(accountChangedEmail("a@example.com", "Sam", ["PayPal email: removed"]))).toContain(
      "If you didn't make this change, reply to this email right away, before the next payout.",
    )
  })
})

describe("a refused email", () => {
  const refusal = async (code: string) => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const send = async () => {
      throw Object.assign(new Error("no"), { code })
    }
    const env = { EMAIL: { send }, EMAIL_FROM: "partners@works.example" }
    return trySend(env, { to: "a@example.com", subject: "Hi", paragraphs: [] })
  }

  it.each([
    "E_ACCOUNT_SUSPENDED",
    "E_DAILY_LIMIT_EXCEEDED",
    "E_EMAIL_SENDING_NOT_READY",
    "E_RATE_LIMIT_EXCEEDED",
    "E_SENDER_DOMAIN_NOT_AVAILABLE",
    "E_SENDER_DOMAIN_NOT_CONFIGURED",
    "E_SENDER_NOT_VERIFIED",
    "not_offered",
  ])("was never offered if the account can't send (%s)", async (code) => {
    expect(await refusal(code)).toBe("not_offered")
  })

  // Waiting for these would hold up everyone behind that one address.
  // On Cloudflare's Free plan, addresses verified on the account still get theirs.
  it.each([
    "E_RECIPIENT_PLAN_RESTRICTED",
    "E_RECIPIENT_SUPPRESSED",
    "E_RECIPIENT_NOT_ALLOWED",
    "E_DELIVERY_FAILED",
    "",
  ])("failed if it may be about the recipient (%s)", async (code) => {
    expect(await refusal(code)).toBe("failed")
  })
})
