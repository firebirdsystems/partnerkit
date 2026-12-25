import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { noteUnrecorded, recordSale } from "../src/commissions"
import { configure, program } from "../src/config"
import type { Env } from "../src/env"
import worker from "../src/service"
import { rememberOrigin, sendSummary } from "../src/summary"
import { DAY_MS } from "../src/time"
import { sale } from "./helpers/commissions-harness"
import { createD1 } from "./helpers/d1"
import { fakeEmail } from "./helpers/email"
import { insertCommission } from "./helpers/fixtures"
import { addPartner, allRows } from "./helpers/ledger"

const EXAMPLE = program()
const NOW = "2026-03-02T06:00:00.000Z"
const later = (days: number) => new Date(Date.parse(NOW) + days * DAY_MS).toISOString()

let db: ReturnType<typeof createD1>
let email: ReturnType<typeof fakeEmail>
let env: Env
let sarah: number

beforeEach(() => {
  db = createD1()
  email = fakeEmail()
  env = { DB: db, EMAIL: email, EMAIL_FROM: "partners@works.example", ADMIN_EMAIL: "owner@works.example" }
  sarah = addPartner(db, "sarah")
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const applicant = (name: string, created = "2026-02-27T00:00:00.000Z") =>
  db.raw
    .prepare("INSERT INTO partners (name, email, status, created_at) VALUES (?, ?, 'pending', ?)")
    .run(name, `${name.toLowerCase()}@example.com`, created)
const setting = (name: string) =>
  (db.raw.prepare("SELECT value FROM settings WHERE name = ?").get(name) as { value: string } | undefined)?.value

describe("the weekly summary", () => {
  it("sends nothing when there is nothing to do, and doesn't start the week", async () => {
    insertCommission(db, { partner_id: sarah }) // held: not due
    await sendSummary(env, NOW)
    expect(email.sent).toEqual([])
    expect(setting("summary_sent")).toBeUndefined()
  })

  it("lists applications, payouts due and sales not recorded, with a link to the admin", async () => {
    applicant("Amy")
    insertCommission(db, { id: "pi_1", partner_id: sarah, state: "payable", amount_cents: 6000 })
    const bob = addPartner(db, "bobby", "bob@example.com")
    insertCommission(db, { id: "pi_2", partner_id: bob, state: "payable", amount_cents: 100 }) // under the minimum
    insertCommission(db, { id: "pi_3", partner_id: bob, state: "payable", amount_cents: 7000, currency: "eur" })
    await recordSale(env, sale({ id: "pi_9", code: "nobody" }))
    await rememberOrigin(env, "https://partners.works.example")
    await sendSummary(env, later(1))

    expect(email.sent).toHaveLength(1)
    const m = email.sent[0]!
    expect(m.to).toBe("owner@works.example")
    expect(m.subject).toBe("Example Works Partners: this week")
    expect(m.text).toContain("1 application waiting:\n- Amy, applied 2026-02-27")
    expect(m.text).toContain("Payouts due:\n- $60.00 to 1 partner\n- €70.00 to 1 partner")
    expect(m.text).toContain("Sales that named a partner or a product and were not recorded:")
    expect(m.text).toMatch(/- 1 sale, the latest on \d{4}-\d\d-\d\d: no partner has this code \(code NOBODY\)/)
    expect(m.text).toContain("https://partners.works.example/admin\n")
    expect(setting("summary_sent")).toBe(later(1))
  })

  it("leaves the link out until the admin has been opened", async () => {
    applicant("Amy")
    await sendSummary(env, NOW)
    expect(email.sent[0]!.text).not.toContain("/admin")
  })

  it("logs no failure when it goes out with no sale to tell of", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    applicant("Amy")
    await sendSummary(env, NOW)
    expect(email.sent).toHaveLength(1)
    expect(error).not.toHaveBeenCalled()
  })

  it("waits a week, then repeats what is still waiting but not sales it already reported", async () => {
    applicant("Amy")
    await noteUnrecorded(env, "harbor", "pi_9", "it names no product")
    db.raw.prepare("UPDATE unrecorded SET seen_at = ?").run(NOW)
    await sendSummary(env, later(1))
    expect(email.sent[0]!.text).toContain("not recorded")
    await sendSummary(env, later(2))
    await sendSummary(env, later(7))
    expect(email.sent).toHaveLength(1)
    await sendSummary(env, later(8))
    expect(email.sent).toHaveLength(2)
    expect(email.sent[1]!.text).toContain("1 application waiting")
    expect(email.sent[1]!.text).not.toContain("not recorded")
  })

  it("tells of a reason and code once, however many sales and whichever product's endpoint refused them", async () => {
    const told = () => allRows(db, "unrecorded_told").map((r) => [r.reason, r.code])
    // Three monthly invoices of one subscription before the first summary: one line, not three.
    for (const id of ["in_1", "in_2", "in_3"]) await recordSale(env, sale({ id, code: "jnae" }))
    await sendSummary(env, later(1))
    expect(email.sent[0]!.text).toMatch(
      /- 3 sales, the latest on \d{4}-\d\d-\d\d: no partner has this code \(code JNAE\)/,
    )
    expect(email.sent[0]!.text.match(/JNAE/g)).toHaveLength(1)
    expect(told()).toEqual([["no partner has this code", "jnae"]])

    // The next renewal, noted by another product's endpoint, and the first sale sent again.
    await noteUnrecorded(env, "cadence", "in_4", "no partner has this code", "jnae")
    await recordSale(env, sale({ id: "in_1", code: "jnae" }))
    await sendSummary(env, later(8))
    expect(email.sent).toHaveLength(1)

    // Another code is news.
    await recordSale(env, sale({ id: "in_5", code: "sraah" }))
    await sendSummary(env, later(15))
    expect(email.sent).toHaveLength(2)
    expect(email.sent[1]!.text).toContain("no partner has this code (code SRAAH)")
    expect(email.sent[1]!.text).not.toContain("JNAE")
    expect(allRows(db, "unrecorded")).toHaveLength(5)
  })

  it("tells of a sale noted while the summary was being built the next time, not twice", async () => {
    await noteUnrecorded(env, "harbor", "pi_1", "it names no product")
    const send = email.send
    vi.spyOn(email, "send").mockImplementationOnce(async (m) => {
      await noteUnrecorded(env, "harbor", "pi_2", "no partner has this code", "late")
      return send(m)
    })
    await sendSummary(env, later(1))
    expect(email.sent[0]!.text).not.toContain("LATE")
    await sendSummary(env, later(8))
    expect(email.sent).toHaveLength(2)
    expect(email.sent[1]!.text).toContain("(code LATE)")
    expect(email.sent[1]!.text).not.toContain("it names no product")
    await sendSummary(env, later(15))
    expect(email.sent).toHaveLength(2)
  })

  it("tells of a reason again once every sale with it has left the list and it comes back", async () => {
    await recordSale(env, sale({ id: "in_1", code: "jnae" }))
    await sendSummary(env, later(1))
    db.raw.prepare("UPDATE unrecorded SET seen_at = ?").run(later(-100))
    await sendSummary(env, later(2))
    expect(allRows(db, "unrecorded_told")).toEqual([])
    await recordSale(env, sale({ id: "in_2", code: "jnae" }))
    await sendSummary(env, later(8))
    expect(email.sent).toHaveLength(2)
  })

  it("doesn't mark a reason told when the email fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    await recordSale(env, sale({ code: "jnae" }))
    vi.spyOn(email, "send").mockRejectedValueOnce(new Error("down"))
    await sendSummary(env, NOW)
    expect(allRows(db, "unrecorded_told")).toEqual([])
    await sendSummary(env, later(1))
    expect(email.sent[0]!.text).toContain("JNAE")
  })

  it("names ten of each and counts the rest", async () => {
    for (let i = 0; i < 12; i++) {
      applicant(`P${String(i).padStart(2, "0")}`)
      await noteUnrecorded(env, "harbor", `pi_${i}`, "it names no product", `code${i}`)
    }
    await sendSummary(env, later(1))
    const text = email.sent[0]!.text
    expect(text).toContain("12 applications waiting:")
    expect(text).toContain("Sales that named a partner or a product and were not recorded:")
    expect(text.match(/^and 2 more$/gm)).toHaveLength(2)
    expect(text).not.toContain("P10")
  })

  it("counts no rest when there are ten or fewer", async () => {
    for (let i = 0; i < 10; i++) applicant(`P${i}`)
    await noteUnrecorded(env, "harbor", "pi_1", "it names no product")
    await sendSummary(env, later(1))
    const text = email.sent[0]!.text
    expect(text).toContain("- P9, applied")
    expect(text).toMatch(/: it names no product\nThe admin's Not recorded page lists every such sale\./)
    expect(text).not.toMatch(/^and \d+ more$/m)
  })

  it("counts a balance of exactly the minimum as due, and says how many partners are", async () => {
    const bob = addPartner(db, "bobby", "bob@example.com")
    insertCommission(db, { id: "pi_1", partner_id: sarah, state: "payable", amount_cents: 2500 })
    insertCommission(db, { id: "pi_2", partner_id: bob, state: "payable", amount_cents: 2500 })
    await sendSummary(env, NOW)
    expect(email.sent[0]!.text).toContain("Payouts due:\n- $50.00 to 2 partners\n")
  })

  it("goes out from half a day short of a week, as the daily run isn't always on the minute", async () => {
    applicant("Amy")
    await sendSummary(env, NOW)
    await sendSummary(env, new Date(Date.parse(later(6.5)) - 1).toISOString())
    expect(email.sent).toHaveLength(1)
    await sendSummary(env, later(6.5))
    expect(email.sent).toHaveLength(2)
  })

  it("tries again the next day when the email fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    applicant("Amy")
    const send = vi.spyOn(email, "send").mockRejectedValueOnce(new Error("down"))
    await sendSummary(env, NOW)
    expect(setting("summary_sent")).toBeUndefined()
    await sendSummary(env, later(1))
    expect(send).toHaveBeenCalledTimes(2)
    expect(setting("summary_sent")).toBe(later(1))
  })

  it("is off with weeklySummary: false, without ADMIN_EMAIL, or without email", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    applicant("Amy")
    configure({ ...EXAMPLE, weeklySummary: false })
    await sendSummary(env, NOW)
    configure(EXAMPLE)
    await sendSummary({ ...env, ADMIN_EMAIL: undefined }, NOW)
    await sendSummary({ DB: db, ADMIN_EMAIL: "owner@works.example" }, NOW)
    expect(email.sent).toEqual([])
    expect(console.error).not.toHaveBeenCalled()
  })

  it("logs a failure and doesn't throw", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const broken = {
      prepare: () => {
        throw new Error("db down")
      },
      batch: db.batch,
    }
    await expect(sendSummary({ ...env, DB: broken }, NOW)).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith("[summary] failed:", "db down")
  })

  it("is sent by the daily run, after the sweep has made commissions payable", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    insertCommission(db, {
      partner_id: sarah,
      amount_cents: 6000,
      payable_at: new Date(Date.now() - 60_000).toISOString(),
    })
    await worker.scheduled({}, env, { waitUntil() {} })
    expect(email.sent).toHaveLength(1)
    expect(email.sent[0]!.text).toContain("- $60.00 to 1 partner")
  })
})

describe("sales not recorded", () => {
  const notes = () => allRows(db, "unrecorded")

  it("notes an unknown code and one a waiting application asked for, but not a disabled partner's", async () => {
    await recordSale(env, sale({ id: "pi_1", code: "nobody" }))
    applicant("Sam")
    db.raw.prepare("UPDATE partners SET requested_code = 'sammy' WHERE name = 'Sam'").run()
    expect(await recordSale(env, sale({ id: "pi_2", code: "sammy" }))).toBe("unknown_code")
    db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(sarah)
    expect(await recordSale(env, sale({ id: "pi_3" }))).toBe("inactive_partner")
    expect(notes()).toMatchObject([
      { product: "harbor", sale: "pi_1", reason: "no partner has this code", code: "nobody" },
      {
        product: "harbor",
        sale: "pi_2",
        reason: "an application that is still waiting asked for this code",
        code: "sammy",
      },
    ])
  })

  it("doesn't note a sale that is recorded, as another product's endpoint may ask after it was", async () => {
    await recordSale(env, sale({ id: "in_1" }))
    await noteUnrecorded(env, "cadence", "in_1", 'it is for product "harbor"')
    expect(notes()).toEqual([])
  })

  it("keeps one row a sale, and drops it when the sale is recorded", async () => {
    await recordSale(env, sale({ code: "late" }))
    await recordSale(env, sale({ code: "late" }))
    expect(notes()).toHaveLength(1)
    addPartner(db, "late", "late@example.com")
    expect(await recordSale(env, sale({ code: "late" }))).toBe("recorded")
    expect(notes()).toEqual([])
  })

  it("keeps one row for a sale two products' endpoints refuse, and drops it whichever records it", async () => {
    await noteUnrecorded(env, "cadence", "in_1", "it has no metadata.referral_product")
    await noteUnrecorded(env, "harbor", "in_1", "it has no metadata.referral_product")
    expect(notes()).toMatchObject([{ sale: "in_1", product: "harbor" }])
    expect(await recordSale(env, sale({ id: "in_1", product: "cadence" }))).toBe("recorded")
    expect(notes()).toEqual([])
  })

  it("drops a sale that reaches the ledger as a self-referral", async () => {
    await recordSale(env, sale({ code: "nobody" }))
    db.raw.prepare("UPDATE partners SET email = 'buyer@example.com' WHERE id = ?").run(sarah)
    expect(await recordSale(env, sale())).toBe("self_referral")
    expect(notes()).toEqual([])
  })

  it("records a sale when the list's table is missing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    db.raw.exec("DROP TABLE unrecorded")
    expect(await recordSale(env, sale())).toBe("recorded")
    expect(allRows(db)).toHaveLength(1)
    expect(await recordSale(env, sale({ id: "pi_2", code: "nobody" }))).toBe("unknown_code")
    expect(error).toHaveBeenCalledTimes(2)
  })

  it("never throws, and skips a sale without an id", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    await noteUnrecorded(env, "harbor", null, "it names no product")
    expect(notes()).toEqual([])
    await noteUnrecorded(
      {
        DB: {
          prepare: () => {
            throw new Error("db down")
          },
          batch: db.batch,
        },
      },
      "harbor",
      "pi_1",
      "x",
    )
    expect(error).toHaveBeenCalledWith("[partners] the unrecorded sale pi_1 was not noted:", "db down")
  })

  it("drops a note left by a product's endpoint while the sale was being recorded, when the sale comes again", async () => {
    await recordSale(env, sale({ id: "in_1" }))
    db.raw.exec("INSERT INTO unrecorded (product, sale, reason, seen_at) VALUES ('cadence', 'in_1', 'x', '2026-03-01')")
    expect(await recordSale(env, sale({ id: "in_1" }))).toBe("duplicate")
    expect(notes()).toEqual([])
  })

  it("keeps no more than 300 characters of a reason", async () => {
    await noteUnrecorded(env, "harbor", "pi_1", "x".repeat(400))
    expect(notes()[0]!.reason).toBe("x".repeat(300))
  })

  it("forgets them after 90 days, in the daily run", async () => {
    await noteUnrecorded(env, "harbor", "pi_old", "it names no product")
    await noteUnrecorded(env, "harbor", "pi_new", "it names no product")
    db.raw.prepare("UPDATE unrecorded SET seen_at = ? WHERE sale = 'pi_old'").run(later(-91))
    await sendSummary({ DB: db }, NOW)
    expect(notes().map((n) => n.sale)).toEqual(["pi_new"])
  })
})
