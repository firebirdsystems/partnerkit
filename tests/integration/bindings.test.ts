/**
 * The bindings wrangler.jsonc declares, in the real Workers runtime (the unit
 * suite stubs each one): send_email, the rate limiters, and the application
 * form and portal sign-in running against them and a real D1.
 */
import { env, SELF } from "cloudflare:test"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { applicationEmail, loginLinkEmail, sendEmail, welcomeEmail } from "../../src/email"
import { sha256Hex } from "../../src/tokens"
import { addPartner, all, ORIGIN, resetDb, workerEnv } from "./helpers"

const SITE = "https://works.example"
let errors: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  await resetDb()
  errors = vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

/** Waits for work the Worker deferred with ctx.waitUntil. */
const settle = () => new Promise((r) => setTimeout(r, 200))

/** A client address no other test has used, because the limiters' counts outlive a test. */
let addresses = 0
const ip = () => `203.0.113.${++addresses}`

/** The local limiters start again on each minute of the clock. Waits if the next is too close. */
const clearOfTheMinute = async () => {
  const left = 60_000 - (Date.now() % 60_000)
  if (left < 2000) await new Promise((r) => setTimeout(r, left + 50))
}

const apply = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  SELF.fetch(`${ORIGIN}/apply`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams(fields),
    headers: { Origin: SITE, "Content-Type": "application/x-www-form-urlencoded", ...headers },
  })

const applyAsSam = () =>
  apply(
    { name: "Sam Writer", email: "Sam@Example.com", paypal_email: "", about: "A newsletter" },
    { "CF-Connecting-IP": ip() },
  )

describe("send_email", () => {
  it("accepts the Worker's structured messages", async () => {
    expect(
      await sendEmail(
        workerEnv,
        welcomeEmail("sarah@example.com", "Sarah", "sarah", `${ORIGIN}/portal/login/x`, "admin@works.example"),
      ),
    ).toBe(true)
    expect(await sendEmail(workerEnv, loginLinkEmail("sarah@example.com", "Sarah", `${ORIGIN}/portal/login/x`))).toBe(
      true,
    )
    expect(errors).not.toHaveBeenCalled()
  })

  // Locally the binding checks the message's shape, not the sender. Whether
  // partners@works.example may send is only known once the domain is enabled
  // for sending (template/README.md, step 5). tests/email.test.ts covers a
  // refused send.
  it("accepts the admin's application notice", async () => {
    const notice = applicationEmail(
      "admin@works.example",
      { name: "A", email: "a@example.com", about: "", typedCode: "", requestedCode: null },
      `${ORIGIN}/admin`,
    )
    expect(await sendEmail(workerEnv, notice)).toBe(true)
  })
})

describe("POST /apply, as the company site's form posts it", () => {
  it("sends the visitor back to the site", async () => {
    const res = await applyAsSam()
    expect(res.status).toBeGreaterThanOrEqual(300)
    expect(res.status).toBeLessThan(400)
    expect(res.headers.get("Location")).toBe(`${SITE}/partners/thanks`)
  })

  it("stores a pending partner", async () => {
    await applyAsSam()
    expect(await all("SELECT name, email, status, notes FROM partners")).toEqual([
      { name: "Sam Writer", email: "sam@example.com", status: "pending", notes: "Application: A newsletter" },
    ])
  })

  it("emails the admin without an error", async () => {
    await applyAsSam()
    await settle()
    expect(errors).not.toHaveBeenCalled()
  })

  it("is refused from any other origin", async () => {
    const res = await apply(
      { name: "X", email: "x@example.com" },
      { Origin: "https://evil.example", "CF-Connecting-IP": ip() },
    )
    expect(res.status).toBe(403)
    expect(await all("SELECT * FROM partners")).toEqual([])
  })

  it("is limited per client address by APPLY_LIMITER (3 a minute)", async () => {
    await clearOfTheMinute()
    const from = ip()
    const statuses = []
    for (let i = 0; i < 4; i++)
      statuses.push((await apply({ name: `P${i}`, email: `p${i}@example.com` }, { "CF-Connecting-IP": from })).status)
    expect(statuses.slice(0, 3).every((s) => s >= 300 && s < 400)).toBe(true)
    expect(statuses[3]).toBe(429)
    // Another address isn't held up by it.
    expect((await apply({ name: "Q", email: "q@example.com" }, { "CF-Connecting-IP": ip() })).status).not.toBe(429)
  })

  it("refuses a body over 32 KiB with 413", async () => {
    const res = await apply(
      { name: "X", email: "x@example.com", about: "a".repeat(33_000) },
      { "CF-Connecting-IP": ip() },
    )
    expect(res.status).toBe(413)
  })
})

describe("portal sign-in on real D1", () => {
  it("limits link requests per client address with LOGIN_LIMITER (5 a minute)", async () => {
    await clearOfTheMinute()
    const from = ip()
    const ask = () =>
      SELF.fetch(`${ORIGIN}/portal/login`, {
        method: "POST",
        body: new URLSearchParams({ email: "nobody@example.com" }),
        headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": from },
      })
    const statuses = []
    for (let i = 0; i < 6; i++) statuses.push((await ask()).status)
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429])
  })

  it("rolls back an email change onto another partner's address", async () => {
    const a = await addPartner("alpha", "a@example.com")
    await addPartner("bravo", "b@example.com")
    const token = "e".repeat(43)
    const hash = await sha256Hex(token)
    await env.DB.prepare(
      `INSERT INTO login_links (token_hash, partner_id, created_at, expires_at, purpose, new_email)
       VALUES (?, ?, ?, ?, 'email_change', 'b@example.com')`,
    )
      .bind(hash, a, new Date().toISOString(), new Date(Date.now() + 600_000).toISOString())
      .run()

    const res = await SELF.fetch(`${ORIGIN}/portal/login/${token}`, {
      method: "POST",
      headers: { Origin: ORIGIN },
      redirect: "manual",
    })
    expect(res.status).toBe(409)
    expect(res.headers.get("Set-Cookie")).toBeNull()
    // The UNIQUE clash rolled back the whole batch: the link is unspent, no session began, the email is unchanged.
    expect(await all("SELECT used_at, spent_by FROM login_links WHERE token_hash = ?", hash)).toEqual([
      { used_at: null, spent_by: null },
    ])
    expect(await all("SELECT * FROM sessions")).toEqual([])
    expect(await all("SELECT email FROM partners WHERE id = ?", a)).toEqual([{ email: "a@example.com" }])
  })
})
