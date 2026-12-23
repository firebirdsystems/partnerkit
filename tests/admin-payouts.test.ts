import { afterEach, describe, expect, it, vi } from "vitest"
import { checkProgram, configure, program } from "../src/config"
import { commonTerms } from "../src/portal"
import { insertCommission } from "./helpers/fixtures"
import { ADMIN, location, rowsAfter, setupAdmin, textRowsAfter } from "./helpers/admin-harness"

const t = setupAdmin()

const HOUR = 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const one = (sql: string) => t.db.raw.prepare(sql).get()
const paid = () => (one("SELECT COUNT(*) AS n FROM payouts") as { n: number }).n
const REQUIRED = "A partner, currency and PayPal reference are required."

function payable(cents = 3000, row: Record<string, string | number | null> = {}) {
  const id = t.partner({ paypal_email: "pp@example.com", ...row })
  insertCommission(t.db, { id: `c${id}`, partner_id: id, state: "payable", amount_cents: cents })
  return id
}

describe("payouts page", () => {
  it("offers to record a due payout with the amount and address seen", async () => {
    const id = t.partner({ paypal_email: "pp@example.com" })
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable", amount_cents: 2000 })
    insertCommission(t.db, { id: "c2", partner_id: id, state: "payable", amount_cents: 500 })
    insertCommission(t.db, { id: "c3", partner_id: id, state: "held", amount_cents: 7000 })
    const { html } = await t.get("/admin/payouts")
    const rows = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(rows).toHaveLength(1)
    expect(rows[0].slice(0, 4)).toEqual([`<a href="/admin/partners/${id}">Sarah</a>`, "pp@example.com", "2", "$25.00"])
    expect(rows[0][4]).toContain(`<input type="hidden" name="partner_id" value="${id}">`)
    expect(rows[0][4]).toContain(`<input type="hidden" name="paypal_email" value="pp@example.com">`)
    expect(rows[0][4]).toContain(`<input type="hidden" name="currency" value="usd">`)
    expect(rows[0][4]).toContain(`<input type="hidden" name="amount_cents" value="2500">`)
  })

  it("rolls over a balance under the minimum", async () => {
    const id = t.partner({ paypal_email: "pp@example.com" })
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable", amount_cents: 2499 })
    const { html } = await t.get("/admin/payouts")
    const [row] = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(row[4]).toBe(`<span class="muted">below $25.00; rolls over</span>`)
  })

  it("scales the minimum to the currency", async () => {
    const id = t.partner({ paypal_email: "pp@example.com" })
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable", amount_cents: 24, currency: "jpy" })
    const { html } = await t.get("/admin/payouts")
    const [row] = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(row[3]).toBe("¥24")
    expect(row[4]).toContain("below ¥25; rolls over")
  })

  it("can't pay a partner without a PayPal email", async () => {
    const id = t.partner()
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable", amount_cents: 5000 })
    const { html } = await t.get("/admin/payouts")
    const [row] = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(row[1]).toBe("")
    expect(row[4]).toBe(`<span class="state-reversed">no PayPal email</span>`)
  })

  it("holds a payout after a portal PayPal change", async () => {
    const changed = ago(HOUR)
    const id = t.partner({ paypal_email: "pp@example.com", paypal_changed_at: changed })
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable", amount_cents: 5000 })
    const until = new Date(Date.parse(changed) + 7 * 86_400_000).toISOString().slice(0, 10)
    const [row] = rowsAfter((await t.get("/admin/payouts")).html, "<h1>Payable balances</h1>")
    expect(row[4]).toContain(`held until ${until} (see their page)`)
  })

  it("offers the payout again once the week is up", async () => {
    const id = t.partner({ paypal_email: "pp@example.com", paypal_changed_at: ago(8 * 86_400_000) })
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable", amount_cents: 5000 })
    const [row] = rowsAfter((await t.get("/admin/payouts")).html, "<h1>Payable balances</h1>")
    expect(row[4]).toContain("Record payout")
  })

  it("lists the biggest balances first, a row per partner and currency", async () => {
    const a = t.partner({ name: "Amy", email: "a@example.com", paypal_email: "a@pp.com" })
    const b = t.partner({ name: "Bob", email: "b@example.com", paypal_email: "b@pp.com" })
    insertCommission(t.db, { id: "c1", partner_id: a, state: "payable", amount_cents: 3000 })
    insertCommission(t.db, { id: "c2", partner_id: b, state: "payable", amount_cents: 9000 })
    insertCommission(t.db, { id: "c3", partner_id: a, state: "payable", amount_cents: 6000, currency: "eur" })
    const { html } = await t.get("/admin/payouts")
    const rows = textRowsAfter(html, "<h1>Payable balances</h1>")
    expect(rows.map((r) => [r[0], r[3]])).toEqual([
      ["Bob", "$90.00"],
      ["Amy", "€60.00"],
      ["Amy", "$30.00"],
    ])
    // Row counts and amounts are numeric columns.
    expect(html).toContain(`<td class="num">1</td><td class="num">$90.00</td>`)
  })

  it("says None. with nothing payable", async () => {
    expect(rowsAfter((await t.get("/admin/payouts")).html, "<h1>Payable balances</h1>")).toEqual([])
  })
})

describe("recording a payout", () => {
  it("pays out the payable balance, marking its rows paid", async () => {
    const id = payable(3000)
    const res = await t.post("/admin/payouts", {
      partner_id: String(id),
      currency: "USD",
      paypal_ref: "PP-1",
      amount_cents: "3000",
    })
    const { path, msg, err } = location(res)
    expect(path).toBe("/admin/payouts")
    expect(err).toBeNull()
    const po = one("SELECT * FROM payouts") as Record<string, string | number>
    expect(msg).toBe(`Recorded $30.00 (${po.id}).`)
    expect(po).toMatchObject({
      partner_id: id,
      amount_cents: 3000,
      currency: "usd",
      paypal_ref: "PP-1",
      created_by: ADMIN,
    })
    expect(one("SELECT state, payout_id FROM commissions")).toEqual({ state: "paid", payout_id: po.id })
  })

  it("formats the amount in the payout's currency", async () => {
    const id = t.partner({ paypal_email: "pp@example.com" })
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable", amount_cents: 4000, currency: "eur" })
    const res = await t.post("/admin/payouts", { partner_id: String(id), currency: "eur", paypal_ref: "PP-1" })
    expect(location(res).msg).toMatch(/^Recorded €40\.00 \(po_[0-9a-f]{32}\)\.$/)
  })

  describe("when the balance changed since the page loaded", () => {
    const form = (id: number, over: Record<string, string> = {}) => ({
      partner_id: String(id),
      paypal_email: "pp@example.com",
      currency: "usd",
      paypal_ref: "PP-<1>",
      amount_cents: "3000",
      ...over,
    })

    it("records nothing and asks whether the payment has gone", async () => {
      const id = payable(1500)
      const res = await t.post("/admin/payouts", form(id))
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain("was $30.00 when the page loaded and is $15.00 now")
      expect(html).toContain("If $30.00 has already been sent as PP-&#60;1&#62;")
      for (const [k, v] of Object.entries({ ...form(id), paypal_ref: "PP-&#60;1&#62;", sent: "1" })) {
        expect(html).toContain(`<input type="hidden" name="${k}" value="${v}">`)
      }
      expect(html).toContain("<button>Record $30.00 as sent</button>")
      expect(paid()).toBe(0)
    })

    it("records the amount sent once that is confirmed", async () => {
      const id = payable(1500)
      const res = await t.post("/admin/payouts", form(id, { sent: "1" }))
      expect(location(res).msg).toMatch(/^Recorded \$30\.00 \(po_/)
      expect(one("SELECT amount_cents, paypal_ref, created_by FROM payouts")).toEqual({
        amount_cents: 3000,
        paypal_ref: "PP-<1>",
        created_by: ADMIN,
      })
      expect(one("SELECT SUM(amount_cents) AS n FROM commissions WHERE state = 'payable'")).toEqual({ n: -1500 })
      const [row] = rowsAfter((await t.get("/admin/payouts")).html, "<h1>Payable balances</h1>")
      expect(row[3]).toBe("-$15.00")
      expect(row[4]).toContain("rolls over")
    })

    it("says so when the balance fell under the minimum, with nothing payable left", async () => {
      const id = t.partner({ paypal_email: "pp@example.com" })
      insertCommission(t.db, { id: "c1", partner_id: id, state: "reversed", amount_cents: 0 })
      const html = await (await t.post("/admin/payouts", form(id))).text()
      expect(html).toContain("is $0.00 now")
    })

    it("needs a valid amount to record a payment as sent", async () => {
      const id = payable(1500)
      for (const amount of [{ amount_cents: "" }, { amount_cents: "0" }, { amount_cents: "-5" }]) {
        const res = await t.post("/admin/payouts", form(id, { sent: "1", ...amount }))
        expect(location(res).err).toBe("Enter the amount sent, such as 30.00.")
      }
      for (const amount of ["", "0", "-5", "30.001", "1,000", "abc"]) {
        const res = await t.post("/admin/payouts", form(id, { sent: "1", amount_cents: "", amount }))
        expect(location(res).err, amount).toBe("Enter the amount sent, such as 30.00.")
      }
      expect(paid()).toBe(0)
    })

    it("records a sent payment while a portal PayPal change is on hold", async () => {
      const id = payable(1500, { paypal_changed_at: ago(HOUR) })
      expect(location(await t.post("/admin/payouts", form(id))).err).toContain("payouts to it are held until")
      expect(location(await t.post("/admin/payouts", form(id, { sent: "1" }))).msg).toMatch(/^Recorded/)
    })

    it("can be recorded from the partner's page once the payouts page has no form", async () => {
      const id = payable(1500)
      expect((await t.get("/admin/payouts")).html).not.toContain("Record payout</button>")
      const { html } = await t.get(`/admin/partners/${id}`)
      expect(html).toContain("Record a payment already sent")
      expect(html).toContain(`<option value="usd">USD</option>`)
      const res = await t.post("/admin/payouts", {
        partner_id: String(id),
        sent: "1",
        amount: "30.00",
        currency: "usd",
        paypal_ref: "PP-1",
      })
      expect(location(res).msg).toMatch(/^Recorded \$30\.00 /)
      expect(one("SELECT SUM(amount_cents) AS n FROM commissions WHERE state = 'payable'")).toEqual({ n: -1500 })
    })
  })

  it("can record a sent payment from the partner's page when every sale was since reversed", async () => {
    const id = payable(3000)
    t.db.raw.exec("UPDATE commissions SET state = 'reversed', reversed_reason = 'refund', amount_cents = 0")
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain("Record a payment already sent")
    expect(html).toContain(`<option value="usd">USD</option>`)
    const form = { partner_id: String(id), sent: "1", amount: "30.00", currency: "usd", paypal_ref: "PP-1" }
    expect(location(await t.post("/admin/payouts", form)).msg).toMatch(/^Recorded \$30\.00 /)
    expect(one("SELECT SUM(amount_cents) AS n FROM commissions WHERE state = 'payable'")).toEqual({ n: -3000 })
  })

  it("offers no such form for a partner with no sales", async () => {
    const { html } = await t.get(`/admin/partners/${t.partner()}`)
    expect(html).not.toContain("Record a payment already sent")
  })

  it("refuses a balance under the minimum", async () => {
    const id = payable(2499)
    const res = await t.post("/admin/payouts", { partner_id: String(id), currency: "usd", paypal_ref: "PP-1" })
    expect(location(res)).toEqual({
      path: "/admin/payouts",
      msg: null,
      err: "The payable balance is below the minimum payout.",
    })
    expect(paid()).toBe(0)
  })

  it("refuses an expected amount that isn't whole cents", async () => {
    const id = payable(3000)
    for (const amount of ["3000.5", "abc", "Infinity"]) {
      const res = await t.post("/admin/payouts", {
        partner_id: String(id),
        currency: "usd",
        paypal_ref: "PP-1",
        amount_cents: amount,
      })
      expect(location(res), amount).toEqual({
        path: "/admin/payouts",
        msg: null,
        err: "The expected amount isn't a whole number of cents. Reload and try again.",
      })
    }
    expect(paid()).toBe(0)
  })

  it("refuses a missing or malformed partner, currency or reference", async () => {
    const id = String(payable(3000))
    const forms: Record<string, string>[] = [
      { currency: "usd", paypal_ref: "PP-1" },
      { partner_id: "0", currency: "usd", paypal_ref: "PP-1" },
      { partner_id: "-1", currency: "usd", paypal_ref: "PP-1" },
      { partner_id: "1.5", currency: "usd", paypal_ref: "PP-1" },
      { partner_id: "abc", currency: "usd", paypal_ref: "PP-1" },
      { partner_id: id, paypal_ref: "PP-1" },
      { partner_id: id, currency: "us", paypal_ref: "PP-1" },
      { partner_id: id, currency: "usdx", paypal_ref: "PP-1" },
      { partner_id: id, currency: "xusd", paypal_ref: "PP-1" },
      { partner_id: id, currency: "u5d", paypal_ref: "PP-1" },
      { partner_id: id, currency: "usd" },
      { partner_id: id, currency: "usd", paypal_ref: "x".repeat(101) },
    ]
    for (const form of forms) {
      expect(location(await t.post("/admin/payouts", form)), JSON.stringify(form)).toEqual({
        path: "/admin/payouts",
        msg: null,
        err: REQUIRED,
      })
    }
    expect(paid()).toBe(0)
  })

  it("takes a reference of up to 100 characters", async () => {
    const id = payable(3000)
    const res = await t.post("/admin/payouts", { partner_id: String(id), currency: "usd", paypal_ref: "x".repeat(100) })
    expect(location(res).msg).toMatch(/^Recorded \$30\.00/)
  })

  it("refuses a PayPal reference already recorded, leaving the balance payable", async () => {
    const id = payable(3000)
    const record = () =>
      t.post("/admin/payouts", { partner_id: String(id), currency: "usd", paypal_ref: "PP-1", amount_cents: "3000" })
    expect(location(await record()).err).toBeNull()
    insertCommission(t.db, { id: "pi_again", partner_id: id, state: "payable" })
    expect(location(await record()).err).toBe("A payout with PayPal reference PP-1 is already recorded.")
    expect(one("SELECT state FROM commissions WHERE id = 'pi_again'")).toEqual({ state: "payable" })
  })

  it("refuses a payout to an unknown partner as below the minimum", async () => {
    const res = await t.post("/admin/payouts", { partner_id: "42", currency: "usd", paypal_ref: "PP-1" })
    expect(location(res).err).toBe("The payable balance is below the minimum payout.")
  })

  it("records a payout from the payouts page", async () => {
    await t.post("/admin/partners", {
      name: "Sarah",
      email: "sarah@example.com",
      paypal_email: "p@example.com",
      code: "sarah",
    })
    insertCommission(t.db, { state: "payable" })
    expect(await (await t.call("/admin/payouts")).text()).toContain("Record payout")
    const res = await t.post("/admin/payouts", { partner_id: "1", currency: "usd", paypal_ref: "PP-123" })
    expect(decodeURIComponent(res.headers.get("Location")!)).toContain("Recorded $30.00")
    expect(t.db.raw.prepare("SELECT amount_cents, paypal_ref, created_by FROM payouts").get()).toEqual({
      amount_cents: 3000,
      paypal_ref: "PP-123",
      created_by: "admin@works.example",
    })
  })
})

describe("the payout email", () => {
  const record = (id: number, over: Record<string, string> = {}) =>
    t.post("/admin/payouts", {
      partner_id: String(id),
      currency: "usd",
      paypal_ref: "PP-1",
      paypal_email: "pp@example.com",
      amount_cents: "3000",
      ...over,
    })

  it("tells the partner the amount, where it went and its reference", async () => {
    t.env.ADMIN_EMAIL = ADMIN
    await record(payable(3000))
    expect(t.email.sent).toHaveLength(1)
    expect(t.email.sent[0]).toMatchObject({
      to: "sarah@example.com",
      subject: "Example Works paid you $30.00",
      replyTo: ADMIN,
    })
    expect(t.email.sent[0]!.text).toBe(`Hi Sarah,

We sent you $30.00 through PayPal, to pp@example.com, for your Example Works partner commissions. The PayPal reference is PP-1.

Your portal shows the sales it covers:

https://partners.works.example/portal/payouts

Thank you for recommending us.
`)
  })

  it("gives the amount sent, not the balance, and no address it wasn't told", async () => {
    await record(payable(1500), { sent: "1", amount_cents: "", amount: "30.00", paypal_email: "" })
    expect(t.email.sent[0]!.text).toContain("We sent you $30.00 through PayPal, for your")
  })

  it("has no portal link for a partner who can't sign in", async () => {
    await record(payable(3000, { status: "disabled" }))
    expect(t.email.sent[0]!.text).not.toContain("/portal")
  })

  it("isn't sent when nothing is recorded", async () => {
    const id = payable(1500)
    await record(id)
    await record(id, { amount_cents: "1500" })
    expect(paid()).toBe(0)
    expect(t.email.sent).toEqual([])
  })

  it("is sent once for a form sent twice", async () => {
    const id = payable(3000)
    await record(id)
    await record(id)
    expect(t.email.sent).toHaveLength(1)
  })

  it("doesn't undo the payout when it fails, and says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    t.env.EMAIL = { send: () => Promise.reject(new Error("no")) }
    const { msg } = location(await record(payable(3000)))
    expect(msg).toMatch(/^Recorded \$30\.00 \(po_[0-9a-f]{32}\)\. The email telling the partner could not be sent\.$/)
    expect(paid()).toBe(1)
  })
})

describe("a program with its own minimum payout", () => {
  const EXAMPLE = program()
  afterEach(() => void configure(EXAMPLE))

  it("shows and applies it", async () => {
    configure({ ...EXAMPLE, minimumPayout: 50 })
    const id = payable(4999)
    const [row] = rowsAfter((await t.get("/admin/payouts")).html, "<h1>Payable balances</h1>")
    expect(row[4]).toContain("below $50.00; rolls over")
    const form = { partner_id: String(id), currency: "usd", paypal_ref: "PP-1" }
    expect(location(await t.post("/admin/payouts", form)).err).toContain("below the minimum payout")
    expect(commonTerms(["usd"]).join()).toContain("reaches $50.00")
    configure({ ...EXAMPLE, minimumPayout: 49 })
    expect(location(await t.post("/admin/payouts", form)).msg).toMatch(/^Recorded \$49\.99/)
  })

  it.each([0, -5, 2.5, "50", null])("refuses %s", (minimumPayout) => {
    expect(() => checkProgram({ ...EXAMPLE, minimumPayout: minimumPayout as number })).toThrow(
      "program.config: minimumPayout must be a whole number, 1 or more",
    )
  })

  it("refuses a showTotals that isn't true or false", () => {
    expect(() => checkProgram({ ...EXAMPLE, showTotals: "yes" as unknown as boolean })).toThrow(
      "program.config: showTotals must be true or false",
    )
  })
})
