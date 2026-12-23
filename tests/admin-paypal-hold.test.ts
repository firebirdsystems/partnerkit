import { describe, expect, it } from "vitest"
import { insertCommission } from "./helpers/fixtures"
import { location, setupAdmin } from "./helpers/admin-harness"

const t = setupAdmin()

const one = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).get(...params)
const all = (sql: string, ...params: (string | number | null)[]) => t.db.raw.prepare(sql).all(...params)
const paid = () => (one("SELECT COUNT(*) AS n FROM payouts") as { n: number }).n

function payable(cents = 3000, row: Record<string, string | number | null> = {}) {
  const id = t.partner({ paypal_email: "pp@example.com", ...row })
  insertCommission(t.db, { id: `c${id}`, partner_id: id, state: "payable", amount_cents: cents })
  return id
}

describe("the PayPal hold", () => {
  it("refuses a payout to the held address or to no address", async () => {
    const changed = new Date(Date.now() - 3_600_000).toISOString()
    const id = payable(3000, {
      paypal_email: "new@x.com",
      paypal_previous_email: "old@x.com",
      paypal_changed_at: changed,
    })
    const until = new Date(Date.parse(changed) + 7 * 86_400_000).toISOString().slice(0, 10)
    for (const paypal_email of ["new@x.com", ""]) {
      const res = await t.post("/admin/payouts", {
        partner_id: String(id),
        currency: "usd",
        paypal_ref: "PP-1",
        paypal_email,
      })
      expect(location(res).path).toBe("/admin/payouts")
      expect(location(res).err).toBe(
        `The partner changed their PayPal email in the portal; payouts to it are held until ${until}. Their page shows the change and how to confirm it.`,
      )
    }
    expect(paid()).toBe(0)
  })

  it("records a payout once the week is over", async () => {
    const id = payable(3000, {
      paypal_email: "new@x.com",
      paypal_changed_at: new Date(Date.now() - 8 * 86_400_000).toISOString(),
    })
    const res = await t.post("/admin/payouts", {
      partner_id: String(id),
      currency: "usd",
      paypal_ref: "PP-1",
      paypal_email: "new@x.com",
    })
    expect(location(res).msg).toMatch(/^Recorded \$30\.00/)
  })

  it("ignores another partner's hold", async () => {
    const id = payable(3000)
    t.partner({ email: "bob@example.com", paypal_email: "pp@example.com", paypal_changed_at: new Date().toISOString() })
    const res = await t.post("/admin/payouts", {
      partner_id: String(id),
      currency: "usd",
      paypal_ref: "PP-1",
      paypal_email: "pp@example.com",
    })
    expect(location(res).msg).toMatch(/^Recorded/)
  })

  /** A partner with a payable balance who has just changed their PayPal email in the portal. */
  async function changedInPortal() {
    await t.post("/admin/partners", {
      name: "Sarah",
      email: "sarah@example.com",
      paypal_email: "p@example.com",
      code: "sarah",
    })
    insertCommission(t.db, { state: "payable" })
    t.db.raw
      .prepare(
        "UPDATE partners SET paypal_email = 'new@example.com', paypal_previous_email = 'p@example.com', paypal_changed_at = ?",
      )
      .run(new Date().toISOString())
  }
  const payTo = (paypal_email: string) =>
    t.post("/admin/payouts", { partner_id: "1", currency: "usd", paypal_ref: "PP-123", paypal_email })
  const redirect = (res: Response) => decodeURIComponent(res.headers.get("Location")!)

  it("holds payouts after a portal PayPal change", async () => {
    await changedInPortal()
    const { html } = await t.get("/admin/payouts")
    expect(html).toContain("held until")
    expect(html).not.toContain("Record payout")
    expect((await t.get("/admin/partners/1")).html).toContain("from p@example.com to new@example.com")
    expect(redirect(await payTo("new@example.com"))).toContain("held until")
    expect(paid()).toBe(0)
  })

  it("keeps the hold when other details are saved with the same address", async () => {
    await changedInPortal()
    await t.post("/admin/partners/1/edit", {
      name: "Sarah",
      email: "sarah@example.com",
      paypal_email: "new@example.com",
      notes: "hi",
    })
    expect((await t.get("/admin/payouts")).html).toContain("held until")
  })

  it("doesn't confirm an address the partner has since changed", async () => {
    await changedInPortal()
    const stale = await t.post("/admin/partners/1/confirm-paypal", { paypal_email: "older@example.com" })
    expect(redirect(stale)).toContain("changed again")
  })

  it("records the payout once the change is confirmed", async () => {
    await changedInPortal()
    await t.post("/admin/partners/1/confirm-paypal", { paypal_email: "new@example.com" })
    expect(redirect(await payTo("new@example.com"))).toContain("Recorded $30.00")
  })

  it("records a payout already sent to the address shown before a portal change", async () => {
    await changedInPortal()
    expect(redirect(await payTo("p@example.com"))).toContain("Recorded $30.00")
  })

  it("lifts the hold when the admin restores the old PayPal email", async () => {
    await changedInPortal()
    await t.post("/admin/partners/1/edit", { name: "Sarah", email: "sarah@example.com", paypal_email: "p@example.com" })
    expect(one("SELECT paypal_email, paypal_changed_at, paypal_previous_email FROM partners")).toEqual({
      paypal_email: "p@example.com",
      paypal_changed_at: null,
      paypal_previous_email: null,
    })
  })
})

describe("confirming a PayPal change", () => {
  it("lifts the hold on the address named", async () => {
    const id = t.partner({
      paypal_email: "new@x.com",
      paypal_previous_email: "old@x.com",
      paypal_changed_at: new Date().toISOString(),
    })
    const res = await t.post(`/admin/partners/${id}/confirm-paypal`, { paypal_email: "new@x.com" })
    expect(location(res)).toEqual({
      path: `/admin/partners/${id}`,
      msg: "PayPal email confirmed; payouts to it are no longer held.",
      err: null,
    })
    expect(one("SELECT paypal_email, paypal_changed_at, paypal_previous_email FROM partners")).toEqual({
      paypal_email: "new@x.com",
      paypal_changed_at: null,
      paypal_previous_email: null,
    })
  })

  it("confirms a change to no address when the form names none", async () => {
    const id = t.partner({
      paypal_email: null,
      paypal_previous_email: "old@x.com",
      paypal_changed_at: new Date().toISOString(),
    })
    expect(location(await t.post(`/admin/partners/${id}/confirm-paypal`, {})).msg).toMatch(/^PayPal email confirmed/)
    expect(one("SELECT paypal_changed_at FROM partners")).toEqual({ paypal_changed_at: null })
  })

  it("doesn't confirm a blank form over a set address", async () => {
    const changed = new Date().toISOString()
    const id = t.partner({ paypal_email: "new@x.com", paypal_changed_at: changed })
    expect(location(await t.post(`/admin/partners/${id}/confirm-paypal`, { paypal_email: "" })).err).toMatch(
      /changed again/,
    )
    expect(one("SELECT paypal_changed_at FROM partners")).toEqual({ paypal_changed_at: changed })
  })

  it("lifts only this partner's hold", async () => {
    const changed = new Date().toISOString()
    const id = t.partner({ paypal_email: "new@x.com", paypal_changed_at: changed })
    t.partner({ email: "bob@example.com", paypal_email: "new@x.com", paypal_changed_at: changed })
    await t.post(`/admin/partners/${id}/confirm-paypal`, { paypal_email: "new@x.com" })
    expect(all("SELECT paypal_changed_at FROM partners ORDER BY id")).toEqual([
      { paypal_changed_at: null },
      { paypal_changed_at: changed },
    ])
  })
})
