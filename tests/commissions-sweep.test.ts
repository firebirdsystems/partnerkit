import { describe, expect, it } from "vitest"
import { recordSale, sweep } from "../src/commissions"
import { at, sale, setupLedger, T0 } from "./helpers/commissions-harness"
import { allRows } from "./helpers/ledger"

const t = setupLedger()

describe("sweep", () => {
  it("makes held rows payable once their payable_at arrives", async () => {
    await recordSale(t.env, sale())
    await recordSale(t.env, sale({ id: "pi_2", paymentIntent: "pi_2", paidAt: at(T0, 1) }))
    const due = at(T0, 60)
    expect(await sweep(t.env, at(due, -0.0001))).toBe(0)
    expect(await sweep(t.env, due)).toBe(1)
    expect(t.row("pi_1")).toMatchObject({ state: "payable", updated_at: due })
    expect(t.row("pi_2").state).toBe("held")
    expect(await sweep(t.env, due)).toBe(0)
  })

  it("leaves reversed rows reversed", async () => {
    await recordSale(t.env, sale({ customerEmail: "sarah@example.com" }))
    expect(await sweep(t.env, "2100-01-01T00:00:00.000Z")).toBe(0)
    expect(t.row("pi_1").state).toBe("reversed")
  })

  it("defaults to now", async () => {
    await recordSale(t.env, sale({ paidAt: "2000-01-01T00:00:00.000Z" }))
    await recordSale(t.env, sale({ id: "pi_2", paymentIntent: "pi_2", paidAt: "2099-01-01T00:00:00.000Z" }))
    expect(await sweep(t.env)).toBe(1)
  })

  it("deletes expired sign-in links and sessions", async () => {
    const now = "2026-05-01T12:00:00.000Z"
    for (const [hash, expires] of [
      ["l_old", at(now, -1)],
      ["l_now", now],
      ["l_new", at(now, 0.01)],
    ]) {
      for (const table of ["login_links", "sessions"]) {
        t.db.raw
          .prepare(`INSERT INTO ${table} (token_hash, partner_id, created_at, expires_at) VALUES (?, ?, ?, ?)`)
          .run(hash, t.partner, T0, expires)
      }
    }
    expect(await sweep(t.env, now)).toBe(0)
    expect(allRows(t.db, "login_links").map((r) => r.token_hash)).toEqual(["l_new"])
    expect(allRows(t.db, "sessions").map((r) => r.token_hash)).toEqual(["l_new"])
  })

  it("deletes email change requests a day old or older", async () => {
    const now = "2026-05-01T12:00:00.000Z"
    for (const requested of [at(now, -1.01), at(now, -1), at(now, -0.99)]) {
      t.db.raw
        .prepare("INSERT INTO email_change_requests (partner_id, requested_at) VALUES (?, ?)")
        .run(t.partner, requested)
    }
    expect(await sweep(t.env, now)).toBe(0)
    expect(allRows(t.db, "email_change_requests").map((r) => r.requested_at)).toEqual([at(now, -0.99)])
  })
})
