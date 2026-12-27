/** Turnstile on POST /apply. The widget on the built-in page is in program-page.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { handleApply } from "../src/apply"
import { configure, program } from "../src/config"
import type { Env } from "../src/env"
import { createD1 } from "./helpers/d1"
import { fakeEmail } from "./helpers/email"

const FORM = { name: "Sam", email: "sam@example.com", "cf-turnstile-response": "token" }
const GOOD = { success: true, hostname: "works.example", action: "partner-application", "error-codes": [] }

let db: ReturnType<typeof createD1>
let email: ReturnType<typeof fakeEmail>
let env: Env
let warn: ReturnType<typeof vi.spyOn>
let error: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  db = createD1()
  email = fakeEmail()
  env = {
    DB: db,
    SITE_ORIGIN: "https://works.example",
    EMAIL: email,
    EMAIL_FROM: "partners@works.example",
    ADMIN_EMAIL: "admin@works.example",
    TURNSTILE_SECRET: "the-secret",
  }
  warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  error = vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const siteverify = (answer: () => Response | Promise<Response>) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => answer())
const answers = (verdict: unknown, status = 200) => siteverify(() => Response.json(verdict, { status }))

async function apply(form: Record<string, string> = FORM, ip: string | null = "5.6.7.8") {
  const pending: Promise<unknown>[] = []
  const res = await handleApply(
    new Request("https://partners.works.example/apply", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://works.example",
        ...(ip ? { "CF-Connecting-IP": ip } : {}),
      },
      body: new URLSearchParams(form).toString(),
    }),
    env,
    { waitUntil: (p) => void pending.push(p) },
  )
  await Promise.all(pending)
  return res
}

const stored = () => db.raw.prepare("SELECT email FROM partners").all().length

/** Nothing stored and nobody emailed. */
async function expectTurnedAway(res: Response, status: number, message: string) {
  expect(res.status).toBe(status)
  const html = await res.text()
  expect(html).toContain(message)
  expect(html).toContain('href="https://works.example/partners#apply"')
  expect(stored()).toBe(0)
  expect(email.sent).toHaveLength(0)
}
const REFUSED = "confirm that you aren&#39;t a bot"
const UNAVAILABLE = "try again in a few minutes"

describe("without TURNSTILE_SECRET", () => {
  it("asks nothing, even with a site key", async () => {
    const fetch = answers(GOOD)
    delete env.TURNSTILE_SECRET
    env.TURNSTILE_SITEKEY = "0x4"
    expect((await apply({ name: "Sam", email: "sam@example.com" })).status).toBe(303)
    expect(fetch).not.toHaveBeenCalled()
    expect(stored()).toBe(1)
  })
})

describe("with TURNSTILE_SECRET", () => {
  it("stores and announces an application that passes", async () => {
    const fetch = answers(GOOD)
    expect((await apply()).status).toBe(303)
    expect(stored()).toBe(1)
    expect(email.sent).toHaveLength(1)
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify")
    expect(init!.method).toBe("POST")
    expect(Object.fromEntries(init!.body as URLSearchParams)).toEqual({
      secret: "the-secret",
      response: "token",
      idempotency_key: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/),
      remoteip: "5.6.7.8",
    })
  })

  it("sends no address when it has none", async () => {
    const fetch = answers(GOOD)
    await apply(FORM, null)
    expect((fetch.mock.calls[0]![1]!.body as URLSearchParams).has("remoteip")).toBe(false)
  })

  it("accepts a token from www, as it does the form", async () => {
    answers({ ...GOOD, hostname: "www.works.example" })
    expect((await apply()).status).toBe(303)
  })

  it("accepts Cloudflare's test secret, whose answer names another hostname", async () => {
    answers({ success: true, hostname: "example.com", metadata: { result_with_testing_key: true } })
    expect((await apply()).status).toBe(303)
  })

  it("asks someone who sent the form too soon to go back, not to reload what they typed away", async () => {
    const fetch = answers(GOOD)
    const res = await apply({ name: "Sam", email: "sam@example.com" })
    expect(await res.clone().text()).not.toContain("reload")
    await expectTurnedAway(res, 403, "hadn&#39;t finished")
    expect(fetch).not.toHaveBeenCalled()
  })

  // Cloudflare refuses a used token, unless it comes with the idempotency key it was used with.
  it("accepts a double click, but not the same token for someone else", async () => {
    let usedWith: string | null = null
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const key = (init!.body as URLSearchParams).get("idempotency_key")
      usedWith ??= key
      return Response.json(key === usedWith ? GOOD : { success: false, "error-codes": ["timeout-or-duplicate"] })
    })
    expect((await apply()).status).toBe(303)
    expect((await apply({ ...FORM, email: " SAM@example.com " })).status).toBe(303)
    expect((await apply({ ...FORM, email: "other@example.com" })).status).toBe(403)
    expect(stored()).toBe(1)
  })

  it("doesn't use up the token when the terms aren't accepted", async () => {
    const fetch = answers(GOOD)
    const before = program()
    configure({ ...before, agreement: { url: "https://works.example/terms", version: "1" } })
    try {
      expect((await apply()).status).toBe(400)
      expect(fetch).not.toHaveBeenCalled()
      expect((await apply({ ...FORM, agreement: "1" })).status).toBe(303)
    } finally {
      configure(before)
    }
  })

  it("refuses an overlong token without asking Cloudflare", async () => {
    const fetch = answers(GOOD)
    await expectTurnedAway(await apply({ ...FORM, "cf-turnstile-response": "x".repeat(2049) }), 403, REFUSED)
    expect(fetch).not.toHaveBeenCalled()
  })

  it("accepts the longest token", async () => {
    answers(GOOD)
    expect((await apply({ ...FORM, "cf-turnstile-response": "x".repeat(2048) })).status).toBe(303)
  })

  it("refuses a token Cloudflare fails", async () => {
    answers({ success: false, "error-codes": ["timeout-or-duplicate"] })
    await expectTurnedAway(await apply(), 403, REFUSED)
    expect(error).not.toHaveBeenCalled()
  })

  it("refuses a failed test-key answer", async () => {
    answers({ success: false, "error-codes": [], metadata: { result_with_testing_key: true } })
    await expectTurnedAway(await apply(), 403, REFUSED)
  })

  it("refuses a token from another site or another form, and logs which", async () => {
    answers({ ...GOOD, hostname: "evil.example" })
    await expectTurnedAway(await apply(), 403, REFUSED)
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('hostname "evil.example"'))
    answers({ ...GOOD, action: "login" })
    await expectTurnedAway(await apply(), 403, REFUSED)
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('action "login"'))
  })

  it.each([
    ["can't be reached", () => Promise.reject(new Error("network down"))],
    ["answers an error", () => new Response("oops", { status: 502 })],
    ["answers something that isn't JSON", () => new Response("oops")],
    ["says the secret is wrong", () => Response.json({ success: false, "error-codes": ["invalid-input-secret"] })],
  ])("lets nobody in when Cloudflare %s", async (_, answer) => {
    siteverify(answer)
    await expectTurnedAway(await apply(), 503, UNAVAILABLE)
    expect(error).toHaveBeenCalledWith("[turnstile] failed:", expect.any(String))
  })

  it("doesn't use up the token on a form with a mistake", async () => {
    const fetch = answers(GOOD)
    expect((await apply({ ...FORM, email: "nope" })).status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
  })

  it("doesn't ask about a bot that fills the honeypot", async () => {
    const fetch = answers(GOOD)
    expect((await apply({ ...FORM, company_url: "https://spam.example" })).status).toBe(303)
    expect(fetch).not.toHaveBeenCalled()
    expect(stored()).toBe(0)
  })
})
