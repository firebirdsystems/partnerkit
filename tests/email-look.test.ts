import { afterEach, describe, expect, it } from "vitest"
import { checkProgram, configure, program, type LookConfig } from "../src/config"
import {
  accountChangedEmail,
  applicationEmail,
  loginLinkEmail,
  payoutEmail,
  sendEmail,
  type Message,
} from "../src/email"
import { fakeEmail } from "./helpers/email"

const EXAMPLE = program()
afterEach(() => void configure(EXAMPLE))

const LINK = "https://partners.works.example/portal/payouts?a=1&b=2"
const PAYOUT = () =>
  payoutEmail("s@example.com", "Sarah", { amount: "$30.00", paypalRef: "PP-1", paypalEmail: "" }, LINK)

async function send(look: LookConfig | undefined, message: () => Message = PAYOUT) {
  configure({ ...EXAMPLE, look })
  const email = fakeEmail()
  expect(await sendEmail({ EMAIL: email, EMAIL_FROM: "p@works.example" }, message())).toBe(true)
  return email.sent[0]! as { html: string; text: string }
}

describe("emails with no look", () => {
  it("stay plain, with a bare link", async () => {
    const { html } = await send(undefined, () =>
      loginLinkEmail("s@example.com", "Sarah", "https://a.example/x?a=1&b=2"),
    )
    expect(html)
      .toBe(`<div style="font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px"><p>Hi Sarah,</p>
<p>Open this link to sign in to your partner portal. It works once, for the next 15 minutes.</p>
<p><a href="https://a.example/x?a=1&#38;b=2">https://a.example/x?a=1&#38;b=2</a></p>
<p>If you didn&#39;t ask for it, ignore this email; nobody can sign in without the link.</p></div>`)
  })
})

describe("emails with a look", () => {
  it("have a button in the accent color, and the link in full below it", async () => {
    const { html } = await send({ colors: { accent: "#1a5c3d" } })
    expect(html).toContain(
      `<a href="https://partners.works.example/portal/payouts?a=1&#38;b=2" style="display:inline-block;background:#1a5c3d;color:#ffffff;`,
    )
    expect(html).toContain(">See your payouts</a>")
    expect(html).toContain(">https://partners.works.example/portal/payouts?a=1&#38;b=2</a>")
  })

  it("keep the same plain-text copy", async () => {
    expect((await send({ colors: { accent: "#1a5c3d" } })).text).toBe((await send(undefined)).text)
  })

  it("are dark on white even for a dark portal", async () => {
    expect((await send({ scheme: "dark" })).html).toContain("background:#ffffff;color:#18181b")
  })

  it("have no button when there is no link", async () => {
    const { html } = await send({}, () => accountChangedEmail("s@example.com", "Sarah", ["PayPal email: removed"]))
    expect(html).not.toContain("<a ")
  })

  const png = "https://cdn.example/l.png?a=1&b=2"
  it.each([
    ["the emailLogo", { logo: "https://cdn.example/other.png", emailLogo: png }],
    ["the logo when there is no emailLogo", { logo: png }],
  ])("show %s, with the company's name in its place if images are off", async (_, look) => {
    expect((await send(look)).html).toContain(
      `<img src="https://cdn.example/l.png?a=1&#38;b=2" alt="Example Works" height="40"`,
    )
  })

  it.each([
    ["the logo is an SVG", { logo: "https://cdn.example/l.SVG?v=1" }],
    ["there is no logo", {}],
  ])("show the company's name when %s", async (_, look) => {
    const { html } = await send(look)
    expect(html).not.toContain("<img")
    expect(html).toContain(">Example Works</strong>")
  })

  it("end a payout email with the program's own line, escaped", async () => {
    const { html, text } = await send({ payoutSignOff: "Thanks & <3" })
    expect(text).toMatch(/\n\nThanks & <3\n$/)
    expect(html).toContain("<p>Thanks &#38; &#60;3</p>")
    expect(text).not.toContain("Thank you for recommending us.")
  })
})

describe("a URL a stranger typed", () => {
  const EVIL = "https://evil.example/login"
  const ADMIN_URL = "https://partners.works.example/admin/partners/1"
  const application = () =>
    applicationEmail(
      "admin@works.example",
      { name: EVIL, email: "a@evil.example", about: EVIL, typedCode: EVIL, requestedCode: null },
      ADMIN_URL,
    )

  it.each([
    ["branded", { scheme: "light" as const }],
    ["plain", undefined],
  ])("gets no link or button in a %s application email", async (_, look) => {
    const { html, text } = await send(look, application)
    const targets = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])
    expect(new Set(targets)).toEqual(new Set([ADMIN_URL]))
    expect(html).toContain(`<p>${EVIL}</p>`)
    expect(text).toContain(`\n\n${EVIL}\n\n${ADMIN_URL}\n`)
  })

  it("gets none as a partner's name either", async () => {
    const { html } = await send({}, () => loginLinkEmail("s@example.com", EVIL, LINK))
    expect(html).not.toContain(`href="${EVIL}`)
  })
})

describe("checkProgram on the email settings", () => {
  const check = (look: unknown) => () => checkProgram({ ...EXAMPLE, look: look as LookConfig })
  it("accepts them", () => {
    expect(check({ emailLogo: "https://a.example/l.png", payoutSignOff: "Thanks!" })).not.toThrow()
  })
  it.each([
    [{ emailLogo: "http://a.example/l.png" }, "look.emailLogo must be an https URL of a PNG or JPEG"],
    [{ emailLogo: "/l.png" }, "look.emailLogo must be"],
    [{ emailLogo: "https://a.example/l.svg?v=2" }, "look.emailLogo must be"],
    [{ payoutSignOff: " " }, "look.payoutSignOff must be one line of text"],
    [{ payoutSignOff: "a\nb" }, "look.payoutSignOff must be one line of text"],
    [{ payoutSignOff: 3 }, "look.payoutSignOff must be one line of text"],
  ])("refuses %j", (look, message) => {
    expect(check(look)).toThrow(`program.config: ${message}`)
  })
})
