import { beforeEach, describe, expect, it } from "vitest"
import worker from "../src/service"
import { ORIGIN, SITE, count, harness, type Harness } from "./helpers/portal-harness"

let h: Harness
beforeEach(() => {
  h = harness()
})

const apply = (form: Record<string, string>, origin: string | null = SITE) =>
  h.fetchAll(
    new Request(`${ORIGIN}/apply`, {
      method: "POST",
      body: new URLSearchParams(form).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(origin ? { Origin: origin } : {}) },
    }),
  )

describe("applications", () => {
  it("records the application as a pending partner", async () => {
    const res = await apply({ name: "Pat", email: "Pat@Example.com", about: "A homeschooling podcast" })
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe(`${SITE}/partners/thanks`)
    expect(h.db.raw.prepare("SELECT name, email, status, notes FROM partners").get()).toEqual({
      name: "Pat",
      email: "pat@example.com",
      status: "pending",
      notes: "Application: A homeschooling podcast",
    })
  })

  it("emails the admin, with the applicant as reply-to", async () => {
    await apply({ name: "Pat", email: "Pat@Example.com", about: "A homeschooling podcast" })
    expect(h.email.sent).toHaveLength(1)
    expect(h.email.sent[0]).toMatchObject({ to: "admin@works.example", replyTo: "pat@example.com" })
  })

  it("thanks a repeat applicant without recording them again, telling the admin", async () => {
    const id = h.addPartner({ email: "sarah@example.com", status: "disabled" })
    expect(
      (await apply({ name: "Sarah", email: "sarah@example.com", about: "Trying again" })).headers.get("Location"),
    ).toBe(`${SITE}/partners/thanks`)
    expect(count(h, "SELECT COUNT(*) AS n FROM partners")).toBe(1)
    expect(h.email.sent).toHaveLength(1)
    expect(h.email.sent[0]).toMatchObject({ to: "admin@works.example", subject: "Repeat partner application: Sarah" })
    expect(h.email.sent[0].text).toContain("status: disabled")
    expect(h.email.sent[0].text).toContain("Trying again")
    expect(h.email.sent[0].text).toContain(`${ORIGIN}/admin/partners/${id}`)
  })

  it("thanks a bot that fills the hidden field, recording and sending nothing", async () => {
    expect(
      (await apply({ name: "Bot", email: "bot@example.com", company_url: "http://spam" })).headers.get("Location"),
    ).toBe(`${SITE}/partners/thanks`)
    expect(count(h, "SELECT COUNT(*) AS n FROM partners")).toBe(0)
    expect(h.email.sent).toHaveLength(0)
  })

  it("explains a bad application rather than storing it", async () => {
    const res = await apply({ name: "", email: "not-an-email" })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("valid email")
    expect((await apply({ name: "Pat\r\nBcc: x@example.com", email: "pat@example.com" })).status).toBe(400)
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM partners").get()).toEqual({ n: 0 })
  })

  it("answers before the admin email is sent, so timing reveals nothing", async () => {
    // The send is still pending, and the answer must not wait for it.
    let finish!: () => void
    const sent: unknown[] = []
    h.env.EMAIL = {
      send: (m) => {
        sent.push(m)
        return new Promise((r) => (finish = () => r({ messageId: "m" })))
      },
    }
    const held: Promise<unknown>[] = []
    const res = await worker.fetch(
      new Request(`${ORIGIN}/apply`, {
        method: "POST",
        body: "name=Pat&email=pat%40example.com",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: SITE },
      }),
      h.env,
      { waitUntil: (p) => void held.push(p) },
    )
    expect(res.status).toBe(303)
    expect(held).toHaveLength(1)
    finish()
    expect(await held[0]).toBe(true)
    expect(sent).toHaveLength(1)
  })
})

describe("where an application may come from", () => {
  it("only takes posts from the company site", async () => {
    expect((await apply({ name: "Pat", email: "pat@example.com" }, "https://evil.example")).status).toBe(403)
    expect((await apply({ name: "Pat", email: "pat@example.com" }, null)).status).toBe(403)
  })

  it("takes posts from the site's www address too", async () => {
    expect((await apply({ name: "Pat", email: "pat@example.com" }, "https://www.works.example")).status).toBe(303)
  })

  it("matches the site origin's scheme when accepting its www host", async () => {
    h.env.SITE_ORIGIN = "http://localhost:8788"
    expect((await apply({ name: "Pat", email: "pat@example.com" }, "http://www.localhost:8788")).status).toBe(303)
    expect((await apply({ name: "Pat", email: "pat2@example.com" }, "https://www.localhost:8788")).status).toBe(403)
  })
})
