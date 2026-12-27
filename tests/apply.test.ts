import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { handleApply } from "../src/apply"
import { configure, program } from "../src/config"
import type { D1Database } from "../src/d1"
import type { Env, RateLimit } from "../src/env"
import { createD1 } from "./helpers/d1"
import { fakeEmail } from "./helpers/email"

const SITE = "https://works.example"
const URL_ = "https://partners.works.example/apply"

let db: ReturnType<typeof createD1>
let email: ReturnType<typeof fakeEmail>
let env: Env

beforeEach(() => {
  db = createD1()
  email = fakeEmail()
  env = {
    DB: db,
    SITE_ORIGIN: SITE,
    EMAIL: email,
    EMAIL_FROM: "partners@works.example",
    ADMIN_EMAIL: "admin@works.example",
  }
})
afterEach(() => vi.restoreAllMocks())

const FORM = { name: "Sam Smith", email: "Sam@Example.com", paypal_email: "", about: "I review apps." }

async function apply(form: Record<string, string> = FORM, opts: { origin?: string | null; ip?: string } = {}) {
  const pending: Promise<unknown>[] = []
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    "CF-Connecting-IP": opts.ip ?? "5.6.7.8",
  }
  if (opts.origin !== null) headers.Origin = opts.origin ?? SITE
  const res = await handleApply(
    new Request(URL_, { method: "POST", headers, body: new URLSearchParams(form).toString() }),
    env,
    { waitUntil: (p) => void pending.push(p) },
  )
  await Promise.all(pending)
  return res
}

const partners = () =>
  db.raw.prepare("SELECT id, name, email, paypal_email, status, notes FROM partners ORDER BY id").all()

describe("configuration and origin", () => {
  it("is 503 without the database", async () => {
    env = { ...env, DB: undefined }
    const res = await apply()
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: "Not configured." })
  })

  it("falls back to the config's site when SITE_ORIGIN isn't set", async () => {
    delete env.SITE_ORIGIN
    const res = await apply(FORM, { origin: "https://works.example" })
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe("https://works.example/partners/thanks")
    expect((await apply({ ...FORM, email: "b@example.com" }, { origin: "https://www.works.example" })).status).toBe(303)
    expect((await apply({ ...FORM, email: "c@example.com" }, { origin: "https://evil.example" })).status).toBe(403)
    expect(partners()).toHaveLength(2)
  })

  it("falls back to the config's site when SITE_ORIGIN is empty", async () => {
    env.SITE_ORIGIN = ""
    const res = await apply(FORM, { origin: "https://works.example" })
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe("https://works.example/partners/thanks")
    const refused = await apply({ ...FORM, name: "" }, { origin: "https://works.example" })
    expect(await refused.text()).toContain('href="https://works.example/partners#apply"')
  })

  it("redirects to /thanks when the program page is the site's root", async () => {
    const example = program()
    configure({ ...example, programPath: "/" })
    try {
      const res = await apply()
      expect(res.headers.get("Location")).toBe(`${SITE}/thanks`)
      const refused = await apply({ ...FORM, name: "" })
      expect(await refused.text()).toContain(`href="${SITE}/#apply"`)
    } finally {
      configure(example)
    }
  })

  it("accepts posts only from the site's bare and www origins", async () => {
    expect((await apply(FORM, { origin: SITE })).status).toBe(303)
    expect((await apply({ ...FORM, email: "b@example.com" }, { origin: "https://www.works.example" })).status).toBe(303)
    for (const origin of ["https://evil.example", "https://www.www.works.example", "http://works.example", null]) {
      expect((await apply({ ...FORM, email: "c@example.com" }, { origin })).status, String(origin)).toBe(403)
    }
    expect(partners()).toHaveLength(2)
  })

  it("accepts the bare domain when the site is configured on www", async () => {
    env.SITE_ORIGIN = "https://www.example.org/"
    expect((await apply(FORM, { origin: "https://example.org" })).status).toBe(303)
    expect((await apply({ ...FORM, email: "b@example.com" }, { origin: "https://www.example.org" })).status).toBe(303)
    expect((await apply({ ...FORM, email: "c@example.com" }, { origin: "https://www.www.example.org" })).status).toBe(
      403,
    )
  })
})

describe("rate limit", () => {
  it("limits per IP with a page linking back to the form", async () => {
    const keys: string[] = []
    const limiter: RateLimit = { limit: async ({ key }) => (keys.push(key), { success: false }) }
    env.APPLY_LIMITER = limiter
    const res = await apply(FORM, { ip: "1.1.1.1" })
    expect(res.status).toBe(429)
    expect(keys).toEqual(["ip:1.1.1.1"])
    const html = await res.text()
    expect(html).toContain("<title>Partner application</title>")
    expect(html).toContain("Too many applications")
    expect(html).toContain(`<a href="${SITE}/partners#apply">Back to the form</a>`)
    expect(partners()).toHaveLength(0)
  })
})

describe("applying", () => {
  it("redirects to the thank-you page", async () => {
    const res = await apply()
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe(`${SITE}/partners/thanks`)
  })

  it("stores a pending partner", async () => {
    await apply({ ...FORM, paypal_email: " Pay@Example.com " })
    expect(partners()).toEqual([
      {
        id: 1,
        name: "Sam Smith",
        email: "sam@example.com",
        paypal_email: "pay@example.com",
        status: "pending",
        notes: "Application: I review apps.",
      },
    ])
  })

  it("emails the admin about the application", async () => {
    await apply()
    expect(email.sent).toHaveLength(1)
    const sent = email.sent[0]!
    expect(sent.to).toBe("admin@works.example")
    expect(sent.subject).toBe("Partner application: Sam Smith")
    expect(sent.replyTo).toBe("sam@example.com")
    expect(sent.text).toContain("https://partners.works.example/admin\n")
    expect(sent.text).toContain("I review apps.")
  })

  it("collapses whitespace in an invalid code before quoting it to the admin", async () => {
    await apply({ ...FORM, code: "  my \t bad\n\ncode  " })
    expect(db.raw.prepare("SELECT requested_code FROM partners").get()).toEqual({ requested_code: null })
    expect(email.sent[0]!.text).toContain('Code asked for: "my bad code", which can\'t be a code')
  })

  it("stores the requested code in lower case without reserving it", async () => {
    await apply({ ...FORM, code: " Sam-Pod " })
    expect(db.raw.prepare("SELECT requested_code FROM partners").get()).toEqual({ requested_code: "sam-pod" })
    expect(db.raw.prepare("SELECT count(*) AS n FROM codes").get()).toEqual({ n: 0 })
  })

  it("names the requested code to the admin", async () => {
    await apply({ ...FORM, code: " Sam-Pod " })
    expect(email.sent[0]!.text).toContain("Code asked for: SAM-POD")
  })

  it("accepts the application when the code is invalid or missing", async () => {
    for (const [i, code] of ["", "ab", "no spaces", "x".repeat(65), "émile"].entries()) {
      const res = await apply({ ...FORM, email: `${i}@example.com`, code })
      expect(res.status, code).toBe(303)
    }
    await apply({ ...FORM, email: "none@example.com" })
    expect(db.raw.prepare("SELECT count(*) AS n FROM partners WHERE requested_code IS NULL").get()).toEqual({ n: 6 })
    expect(
      email.sent
        .map((m) => m.text)
        .join("\n")
        .match(/Code asked for/g),
    ).toHaveLength(4)
  })

  it("keeps the first application's code on a repeat", async () => {
    await apply({ ...FORM, code: "sarha" })
    await apply({ ...FORM, code: "sarah" })
    expect(db.raw.prepare("SELECT requested_code FROM partners").all()).toEqual([{ requested_code: "sarha" }])
  })

  it("tells the admin both codes on a repeat", async () => {
    await apply({ ...FORM, code: "sarha" })
    await apply({ ...FORM, code: "sarah" })
    expect(email.sent[1]!.text).toContain("Code asked for: SARAH (not stored). The application on file asks for SARHA")
  })

  it("stores no notes for an empty about", async () => {
    await apply({ ...FORM, about: "" })
    const [a] = partners() as { notes: string | null }[]
    expect(a!.notes).toBeNull()
  })

  it("caps a long about at 2000 characters", async () => {
    await apply({ ...FORM, about: "x".repeat(2500) })
    const [a] = partners() as { notes: string | null }[]
    expect(a!.notes).toBe(`Application: ${"x".repeat(2000)}`)
  })

  it("keeps the end of the longest about when it has line breaks, which browsers send as two characters", async () => {
    const typed = "line\n".repeat(399) + "last!"
    expect(typed).toHaveLength(2000)
    await apply({ ...FORM, about: typed.replace(/\n/g, "\r\n") })
    const [a] = partners() as { notes: string | null }[]
    expect(a!.notes).toBe(`Application: ${typed}`)
  })

  it("accepts the longest about in a script that takes 9 bytes a character to send", async () => {
    await apply({ ...FORM, about: "漢".repeat(2000) })
    const [a] = partners() as { notes: string | null }[]
    expect(a!.notes).toBe(`Application: ${"漢".repeat(2000)}`)
  })

  it("refuses invalid fields with a 400 page", async () => {
    for (const form of [
      { ...FORM, name: "" },
      { ...FORM, email: "nope" },
      { ...FORM, paypal_email: "nope" },
      { ...FORM, name: "a\nb" },
    ]) {
      const res = await apply(form)
      expect(res.status).toBe(400)
      const html = await res.text()
      expect(html).toContain("A name (one line, up to 200 characters) and a valid email are required.")
      expect(html).toContain(`href="${SITE}/partners#apply"`)
    }
    expect(partners()).toHaveLength(0)
    expect(email.sent).toHaveLength(0)
  })

  it("shows the thank-you page to a bot that fills the honeypot", async () => {
    const res = await apply({ ...FORM, company_url: "https://spam.example" })
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe(`${SITE}/partners/thanks`)
    expect(partners()).toHaveLength(0)
    expect(email.sent).toHaveLength(0)
  })

  it("sends no notice without an admin email", async () => {
    env.ADMIN_EMAIL = undefined
    expect((await apply()).status).toBe(303)
    expect(partners()).toHaveLength(1)
    expect(email.sent).toHaveLength(0)
  })
})

describe("an email already on file", () => {
  beforeEach(() => {
    db.raw.exec(
      "INSERT INTO partners (id, name, email, status, notes, created_at) VALUES (7, 'Sam', 'sam@example.com', 'active', 'Keep', '2026-01-01')",
    )
  })

  it("looks the same to the applicant", async () => {
    const res = await apply()
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe(`${SITE}/partners/thanks`)
  })

  it("leaves the partner on file unchanged", async () => {
    await apply()
    expect(partners()).toEqual([
      { id: 7, name: "Sam", email: "sam@example.com", paypal_email: null, status: "active", notes: "Keep" },
    ])
  })

  it("tells the admin which partner applied again", async () => {
    await apply()
    expect(email.sent).toHaveLength(1)
    expect(email.sent[0]!.subject).toBe("Repeat partner application: Sam Smith")
    expect(email.sent[0]!.text).toContain("(status: active)")
    expect(email.sent[0]!.text).toContain("https://partners.works.example/admin/partners/7\n")
  })

  it("still tells the admin when the row can't be found again", async () => {
    // The insert clashed, but the row is gone by the time it is looked up.
    const vanishing: D1Database = {
      ...db,
      prepare: (sql) =>
        sql.startsWith("SELECT p.id, p.status")
          ? db.prepare("SELECT id, status FROM partners WHERE 0 AND email = ?")
          : db.prepare(sql),
    }
    env.DB = vanishing
    expect((await apply()).status).toBe(303)
    expect(email.sent).toHaveLength(1)
    expect(email.sent[0]!.text).toContain("(status: unknown)")
    expect(email.sent[0]!.text).toContain("https://partners.works.example/admin\n")
  })

  it("logs a failed admin notice under its label", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    env.DB = {
      ...db,
      prepare: (sql) =>
        sql.startsWith("SELECT p.id, p.status") ? db.prepare("SELECT x FROM no_such_table") : db.prepare(sql),
    }
    expect((await apply()).status).toBe(303)
    expect(email.sent).toHaveLength(0)
    expect(error).toHaveBeenCalledWith("[apply] admin notice failed:", expect.stringContaining("no_such_table"))
  })
})

it("shows the admin no more than 100 characters of a code that was typed", async () => {
  await apply({ ...FORM, code: "Z".repeat(300) })
  const all = email.sent.map((m) => m.text).join("\n")
  expect(all).toContain("Z".repeat(100))
  expect(all).not.toContain("Z".repeat(101))
})
