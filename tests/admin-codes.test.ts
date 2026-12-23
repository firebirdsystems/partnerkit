import { describe, expect, it } from "vitest"
import { location, setupAdmin } from "./helpers/admin-harness"

const t = setupAdmin()

const one = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).get(...params)
const all = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).all(...params)
const count = (table: string) => (one(`SELECT COUNT(*) AS n FROM ${table}`) as { n: number }).n

const CODE_HELP = "Codes are 4–64 letters, digits, - or _."

describe("a new code", () => {
  it("retires the live code, leaving retired ones as they were", async () => {
    const id = t.partner()
    t.db.raw
      .prepare(
        "INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('oldest', ?, '2025-01-01', '2025-06-01')",
      )
      .run(id)
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah', ?, '2025-06-01')").run(id)
    const res = await t.post(`/admin/partners/${id}/code`, { code: "Sarah2" })
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      msg: "New code SARAH2; the old one still credits sales that name it.",
      err: null,
    })
    const rows = all("SELECT code, created_at, disabled_at FROM codes ORDER BY code") as Record<string, string | null>[]
    expect(rows[0]).toEqual({ code: "oldest", created_at: "2025-01-01", disabled_at: "2025-06-01" })
    expect(rows[1].disabled_at).toBe(rows[2].created_at)
    expect(rows[2]).toMatchObject({ code: "sarah2", disabled_at: null })
  })

  it("leaves other partners' codes live", async () => {
    const id = t.partner()
    const other = t.partner({ email: "bob@example.com" })
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('bobby', ?, '2025-06-01')").run(other)
    await t.post(`/admin/partners/${id}/code`, { code: "sarah" })
    expect(one("SELECT disabled_at FROM codes WHERE code = 'bobby'")).toEqual({ disabled_at: null })
  })

  it("is only for an active partner", async () => {
    for (const status of ["pending", "disabled"]) {
      const id = t.partner({ email: `${status}@example.com`, status })
      const res = await t.post(`/admin/partners/${id}/code`, { code: `c-${status}` })
      expect(location(res)).toEqual({
        path: `/admin/partners/${id}`,
        msg: null,
        err: "Only an active partner can get a new code.",
      })
    }
    expect(count("codes")).toBe(0)
  })

  it("refuses a bad code", async () => {
    const id = t.partner()
    expect(location(await t.post(`/admin/partners/${id}/code`, { code: "no!" })).err).toBe(CODE_HELP)
  })

  it("refuses a taken code, keeping the current one live", async () => {
    const id = t.partner()
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah', ?, '2025-06-01')").run(id)
    const res = await t.post(`/admin/partners/${id}/code`, { code: "SARAH" })
    expect(location(res).err).toBe("The code SARAH is taken.")
    expect(all("SELECT code, disabled_at FROM codes")).toEqual([{ code: "sarah", disabled_at: null }])
  })

  it("throws on any other database error", async () => {
    const id = t.partner()
    t.db.raw.exec("CREATE TRIGGER no_code BEFORE INSERT ON codes BEGIN SELECT RAISE(ABORT, 'locked'); END")
    await expect(t.post(`/admin/partners/${id}/code`, { code: "sarah" })).rejects.toThrow("locked")
  })

  it("retires the code the partner was added with", async () => {
    await t.post("/admin/partners", { name: "Sarah", email: "sarah@example.com", code: "sarah" })
    await t.post("/admin/partners/1/code", { code: "sarah2" })
    const codes = t.db.raw.prepare("SELECT code, disabled_at IS NOT NULL AS retired FROM codes ORDER BY code").all()
    expect(codes).toEqual([
      { code: "sarah", retired: 1 },
      { code: "sarah2", retired: 0 },
    ])
  })
})
