import { afterEach, describe, expect, it, vi } from "vitest"
import { checkProgram, configure, program } from "../src/config"
import { commonTerms } from "../src/terms"
import { insertCommission } from "./helpers/fixtures"
import { ADMIN, beforeFirstBatch, location, rowsAfter, setupAdmin, textRowsAfter } from "./helpers/admin-harness"

const t = setupAdmin()

const HOUR = 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const one = (sql: string) => t.db.raw.prepare(sql).get()
const all = (sql: string) => t.db.raw.prepare(sql).all()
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

  describe("when the partner has been paid since the page loaded", () => {
    /** The page's own form for the partner, filled in. */
    async function loaded(id: number, ref: string): Promise<Record<string, string>> {
      const [row] = rowsAfter((await t.get("/admin/payouts")).html, "<h1>Payable balances</h1>")
      const fields = [...row[4].matchAll(/name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]])
      const form = Object.fromEntries(fields) as Record<string, string>
      expect(form).toMatchObject({ partner_id: String(id), seen: expect.stringMatching(/^\d+$/) })
      return { ...form, paypal_ref: ref }
    }
    const again = (id: number, cents: number) =>
      insertCommission(t.db, { id: `again${id}`, partner_id: id, state: "payable", amount_cents: cents })

    it("doesn't take a new balance of the same amount for the old one", async () => {
      const id = payable(3000)
      const mine = await loaded(id, "MINE")
      await t.post("/admin/payouts", await loaded(id, "OTHER"))
      again(id, 3000)
      const html = await (await t.post("/admin/payouts", mine)).text()
      expect(html).toContain("The payable balance is a new one of $30.00")
      expect(html).toContain("Recorded since the page loaded: $30.00 as OTHER.")
      expect(paid()).toBe(1)
      // The page as it is now is for the new balance.
      expect(location(await t.post("/admin/payouts", await loaded(id, "NEW"))).msg).toMatch(/^Recorded \$30\.00/)
    })

    it("refuses it in the moment it is recorded too", async () => {
      const id = payable(3000)
      const mine = await loaded(id, "MINE")
      const real = t.db
      t.env.DB = beforeFirstBatch(real, () => {
        real.raw.exec(
          `INSERT INTO payouts VALUES ('po_x', ${id}, 3000, 'usd', 'OTHER', '2026-01-01T00:00:00.000Z', 'x');
           UPDATE commissions SET state = 'paid', payout_id = 'po_x'`,
        )
        again(id, 3000)
      })
      expect(await (await t.post("/admin/payouts", mine)).text()).toContain("$30.00 as OTHER")
      expect(paid()).toBe(1)
    })

    it("counts a payout recorded while the page was being put together", async () => {
      const id = payable(3000)
      const real = t.db
      let last = false
      let done = false
      t.env.DB = {
        batch: (statements) => real.batch(statements),
        prepare: (sql) => {
          if (last && !done) {
            done = true
            real.raw.exec(`INSERT INTO payouts VALUES ('po_x', ${id}, 3000, 'usd', 'MEANWHILE', '2026-01-01', 'x')`)
          }
          last ||= sql.includes("MAX(rowid)")
          return real.prepare(sql)
        },
      }
      const form = await loaded(id, "MINE")
      expect(done).toBe(true)
      expect(await (await t.post("/admin/payouts", form)).text()).toContain("$30.00 as MEANWHILE")
    })

    it("says what was recorded, when the balance is another, and still takes one sent separately", async () => {
      const id = payable(3000)
      const mine = await loaded(id, "MINE")
      await t.post("/admin/payouts", await loaded(id, "OTHER"))
      const html = await (await t.post("/admin/payouts", mine)).text()
      expect(html).toContain("was $30.00 when the page loaded and is $0.00 now")
      expect(html).toContain("$30.00 as OTHER. If that is the payment you sent, there is nothing more to record.")
      expect(html).toContain("If $30.00 has already been sent as MINE, separately from that, record it as sent.")
      expect(paid()).toBe(1)
      expect(location(await t.post("/admin/payouts", { ...mine, sent: "1" })).msg).toMatch(/^Recorded \$30\.00/)
    })

    it("says so when it is this payment that was recorded, as when the button is pressed twice", async () => {
      const mine = await loaded(payable(3000), "PP-1")
      await t.post("/admin/payouts", mine)
      expect(location(await t.post("/admin/payouts", { ...mine, paypal_ref: "pp-1" })).msg).toBe(
        "The payout with reference pp-1 is already recorded.",
      )
      expect(paid()).toBe(1)
    })

    it("says what was recorded when the new balance is in a PayPal file, too", async () => {
      const id = payable(3000)
      const mine = await loaded(id, "MINE")
      await t.post("/admin/payouts", await loaded(id, "OTHER"))
      again(id, 3000)
      await t.post("/admin/payouts/file", { currency: "usd" })
      const { err } = location(await t.post("/admin/payouts", mine))
      expect(err).toMatch(
        /^Recorded since the page loaded: \$30\.00 as OTHER\. If that is the payment you sent, there is nothing more to record\. This partner has a payment in the open PayPal file/,
      )
      expect(location(await t.post("/admin/payouts", { ...mine, paypal_ref: "OTHER" })).msg).toBe(
        "The payout with reference OTHER is already recorded.",
      )
      expect(paid()).toBe(1)
    })

    it("doesn't take a reference for another that differs in the case of a letter like Ä", async () => {
      const id = payable(3000)
      const mine = await loaded(id, "MÄRZ")
      await t.post("/admin/payouts", await loaded(id, "März"))
      const html = await (await t.post("/admin/payouts", mine)).text()
      expect(html).toContain("$30.00 as März. If that is the payment you sent")
      expect(location(await t.post("/admin/payouts", { ...mine, sent: "1" })).msg).toMatch(/^Recorded \$30\.00/)
      expect(paid()).toBe(2)
    })

    it("doesn't mind a payout in another currency", async () => {
      const id = payable(3000)
      const mine = await loaded(id, "MINE")
      t.db.raw.exec(`INSERT INTO payouts VALUES ('po_e', ${id}, 3000, 'eur', 'EUR', '2026-01-01', 'x')`)
      expect(location(await t.post("/admin/payouts", mine)).msg).toMatch(/^Recorded \$30\.00/)
    })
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

  it("emails a partner paid another way without naming PayPal, which their page picks if they have no PayPal email", async () => {
    const id = payable(3000, { paypal_email: null })
    const other = `<option value="other" selected>Another way</option>`
    expect((await t.get(`/admin/partners/${id}`)).html).toContain(other)
    const form = { partner_id: String(id), sent: "1", amount: "30.00", currency: "usd", paypal_ref: "WISE-77" }
    await t.post("/admin/payouts", { ...form, paid_with: "other" })
    expect(t.email.sent[0]!.text).toContain("The reference is WISE-77.")
    expect(t.email.sent[0]!.text).not.toContain("PayPal")
    t.db.raw.exec("UPDATE partners SET paypal_email = 'pp@example.com'")
    expect((await t.get(`/admin/partners/${id}`)).html).not.toContain(other)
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

describe("the PayPal file", () => {
  const make = (currency = "usd") => t.post("/admin/payouts/file", { currency })
  const madeAt = (currency = "usd") =>
    (
      one(`SELECT made_at FROM paypal_file_rows WHERE currency = '${currency.toLowerCase()}'`) as
        { made_at: string } | undefined
    )?.made_at ?? ""
  const file = (currency = "usd", at = madeAt(currency)) =>
    t.call(`/admin/payouts.csv?currency=${currency}&at=${encodeURIComponent(at)}`)
  const text = async (currency = "usd") => (await file(currency)).text()
  const today = new Date().toISOString().slice(0, 10)
  /** A payment sent by hand, as the page's form for a balance not in a file records it. */
  const byHand = (id: number, ref: string, more: Record<string, string> = {}) =>
    t.post("/admin/payouts", { partner_id: String(id), currency: "usd", paypal_ref: ref, ...more })
  /** A payment in the open USD file, as its own form records it. */
  const record = (id: number, ref: string, more: Record<string, string> = {}) =>
    byHand(id, ref, { file_at: madeAt(), ...more })
  const stored = () => (one("SELECT COUNT(*) AS n FROM paypal_file_rows") as { n: number }).n

  it("is made from the balances that can be paid in one currency, with no header", async () => {
    const amy = payable(3050, { email: "a@example.com", paypal_email: "amy@example.com" })
    const bob = payable(12000, { email: "b@example.com", paypal_email: "bob@example.com" })
    insertCommission(t.db, { id: "extra", partner_id: amy, state: "payable", amount_cents: 500 })
    insertCommission(t.db, { id: "held", partner_id: amy, state: "held", amount_cents: 9000 })
    insertCommission(t.db, { id: "eur", partner_id: amy, state: "payable", amount_cents: 4000, currency: "eur" })
    expect((await file()).status).toBe(404)
    const made = location(await make("USD"))
    expect(made.path).toBe("/admin/payouts")
    expect(made.msg).toBe(
      "Made the USD file, with 2 payments. Download it below and upload it to PayPal Payouts, then record each payment.",
    )
    const res = await file("USD")
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8")
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="paypal-payouts-usd-${today}.csv"`)
    expect(await res.text()).toBe(
      `bob@example.com,120.00,USD,partner-${bob},,PAYPAL\r\namy@example.com,35.50,USD,partner-${amy},,PAYPAL\r\n`,
    )
    expect((await file("eur")).status).toBe(404)
  })

  it("says one payment in the singular", async () => {
    payable(3000)
    expect(location(await make()).msg).toMatch(/^Made the USD file, with 1 payment\. /)
  })

  it("leaves out a balance that can't be paid", async () => {
    payable(2499, { email: "low@example.com", paypal_email: "low@example.com" })
    payable(5000, { email: "none@example.com", paypal_email: null })
    payable(5000, { email: "held@example.com", paypal_email: "held@example.com", paypal_changed_at: ago(HOUR) })
    const ok = payable(5000, {
      email: "ok@example.com",
      paypal_email: "ok@example.com",
      paypal_changed_at: ago(8 * 24 * HOUR),
    })
    await make()
    expect(await text()).toBe(`ok@example.com,50.00,USD,partner-${ok},,PAYPAL\r\n`)
  })

  it("writes the amount the way PayPal reads the currency", async () => {
    const id = t.partner({ paypal_email: "pp@example.com" })
    insertCommission(t.db, { id: "e", partner_id: id, state: "payable", amount_cents: 10045, currency: "eur" })
    insertCommission(t.db, { id: "b", partner_id: id, state: "payable", amount_cents: 10045, currency: "brl" })
    insertCommission(t.db, { id: "g", partner_id: id, state: "payable", amount_cents: 10045, currency: "gbp" })
    insertCommission(t.db, { id: "j", partner_id: id, state: "payable", amount_cents: 3000, currency: "jpy" })
    insertCommission(t.db, { id: "h", partner_id: id, state: "payable", amount_cents: 300000, currency: "huf" })
    for (const c of ["eur", "brl", "gbp", "jpy", "huf"]) await make(c)
    expect(await text("eur")).toBe(`pp@example.com,"100,45",EUR,partner-${id},,PAYPAL\r\n`)
    expect(await text("brl")).toBe(`pp@example.com,"100,45",BRL,partner-${id},,PAYPAL\r\n`)
    expect(await text("gbp")).toBe(`pp@example.com,100.45,GBP,partner-${id},,PAYPAL\r\n`)
    expect(await text("jpy")).toBe(`pp@example.com,3000,JPY,partner-${id},,PAYPAL\r\n`)
    expect(await text("huf")).toBe(`pp@example.com,3000,HUF,partner-${id},,PAYPAL\r\n`)
  })

  it("leaves out an amount PayPal can't send in the currency, to pay by hand", async () => {
    const id = t.partner({ paypal_email: "pp@example.com" })
    insertCommission(t.db, { id: "h", partner_id: id, state: "payable", amount_cents: 300050, currency: "huf" })
    insertCommission(t.db, { id: "t", partner_id: id, state: "payable", amount_cents: 300001, currency: "twd" })
    expect(location(await make("huf")).err).toBe("No balance can go in a file in that currency.")
    expect(location(await make("twd")).err).toBe("No balance can go in a file in that currency.")
    const { html } = await t.get("/admin/payouts")
    expect(html).not.toContain("/admin/payouts/file")
    const rows = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row[4]).toContain("<button>Record payout</button>")
      expect(row[4]).toContain(`<span class="muted">not for a file; pay by hand</span>`)
    }
  })

  it("takes an address with a plus, and quotes one with a comma", async () => {
    const plus = payable(3000, { email: "p@example.com", paypal_email: "+tag@example.com" })
    const comma = payable(2900, { email: "c@example.com", paypal_email: `"a,b"@example.com` })
    await make()
    expect(await text()).toBe(
      `+tag@example.com,30.00,USD,partner-${plus},,PAYPAL\r\n"""a,b""@example.com",29.00,USD,partner-${comma},,PAYPAL\r\n`,
    )
  })

  it("leaves out an address a spreadsheet would run as a formula, to pay by hand", async () => {
    for (const [i, bad] of [
      `=hyperlink("x")@example.com`,
      `+1+cmd|'/c calc'!a1@example.com`,
      "-2+3@a(b).com",
      "@sum(a1)@example.com",
    ].entries()) {
      payable(5000 + i, { email: `bad${i}@example.com`, paypal_email: bad })
    }
    expect(location(await make()).err).toBe("No balance can go in a file in that currency.")
    const ok = payable(3000, { email: "ok@example.com", paypal_email: "-dash@example.com" })
    const { html } = await t.get("/admin/payouts")
    expect(html).toContain("Make the USD file (1 payment)</button>")
    const rows = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(rows.filter((r) => r[4].includes("not for a file; pay by hand"))).toHaveLength(4)
    expect(rows.filter((r) => r[4].includes("<button>Record payout</button>"))).toHaveLength(5)
    await make()
    expect(await text()).toBe(`-dash@example.com,30.00,USD,partner-${ok},,PAYPAL\r\n`)
  })

  it("offers to make a file for each currency that has a balance for one", async () => {
    const id = payable(3000)
    payable(4000, { email: "b@example.com" })
    insertCommission(t.db, { id: "e", partner_id: id, state: "payable", amount_cents: 4000, currency: "eur" })
    insertCommission(t.db, { id: "g", partner_id: id, state: "payable", amount_cents: 100, currency: "gbp" })
    const { html } = await t.get("/admin/payouts")
    expect(html).toContain(
      `<input type="hidden" name="currency" value="eur"><button class="secondary">Make the EUR file (1 payment)</button>`,
    )
    expect(html).toContain(
      `<input type="hidden" name="currency" value="usd"><button class="secondary">Make the USD file (2 payments)</button>`,
    )
    expect(html.indexOf("Make the EUR")).toBeLessThan(html.indexOf("Make the USD"))
    expect(html).not.toContain("Make the GBP")
    expect(html).not.toContain("payouts.csv")
    expect(html).not.toContain("pay by hand")
  })

  it("says nothing of files when nothing can go in one", async () => {
    payable(2499)
    const { html } = await t.get("/admin/payouts")
    expect(html).not.toContain("PayPal files")
    expect(html).not.toContain("/admin/payouts/file")
    expect(location(await make()).err).toBe("No balance can go in a file in that currency.")
    expect(location(await t.post("/admin/payouts/file", {})).err).toBe("No balance can go in a file in that currency.")
    expect(stored()).toBe(0)
    expect((await t.call("/admin/payouts.csv")).status).toBe(404)
  })

  it("stays as it was made, and makes no other until its payments are recorded", async () => {
    const amy = payable(3000, { email: "a@example.com", paypal_email: "amy@example.com" })
    const bob = payable(4000, { email: "b@example.com", paypal_email: "bob@example.com" })
    await make()
    const first = await text()
    insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 2500 })
    const cat = payable(9000, { email: "c@example.com", paypal_email: "cat@example.com" })
    expect(location(await make()).err).toBe("The USD file has payments to record. Record them, or forget the file.")
    expect(await text()).toBe(first)

    const { html } = await t.get("/admin/payouts")
    expect(html).toContain(
      `USD file of ${today}: 2 of 2 payments to record. <a href="/admin/payouts.csv?currency=usd&amp;at=${encodeURIComponent(madeAt())}">Download it</a>`,
    )
    expect(html).toContain(
      `<input type="hidden" name="file_at" value="${madeAt()}"><input type="hidden" name="partner_id" value="${amy}">`,
    )
    expect(html).not.toContain("Make the USD")
    const rows = rowsAfter(html, "<h1>Payable balances</h1>")
    const row = (id: number) => rows.find((r) => r[0].includes(`/admin/partners/${id}"`))!
    // Amy's balance grew after the file: the form records what the file sent.
    expect(row(amy)[3]).toBe("$55.00")
    expect(row(amy)[4]).toContain(`<input type="hidden" name="amount_cents" value="3000">`)
    expect(row(amy)[4]).toContain(`<span class="muted">$30.00 to amy@example.com in the file of ${today}</span>`)
    expect(row(bob)[4]).toContain(`<input type="hidden" name="amount_cents" value="4000">`)
    // Cat came after the file: paid by hand, or in the next file.
    expect(row(cat)[4]).toContain(`<input type="hidden" name="amount_cents" value="9000">`)
    expect(row(cat)[4]).not.toContain("in the file")
    expect(row(cat)[4]).not.toContain("pay by hand")

    expect(
      location(await record(bob, "PP-BOB", { amount_cents: "4000", paypal_email: "bob@example.com" })).msg,
    ).toMatch(/^Recorded \$40\.00/)
    expect((await t.get("/admin/payouts")).html).toContain(`USD file of ${today}: 1 of 2 payments to record.`)
    expect(await text()).toBe(first)
    expect(location(await make()).err).toMatch(/^The USD file has payments to record/)

    // The file's amount no longer matches Amy's balance, so the admin is asked, and records what was sent.
    const res = await record(amy, "PP-AMY", { amount_cents: "3000", paypal_email: "amy@example.com" })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("The payable balance was $30.00 when the page loaded and is $55.00 now.")
    expect(paid()).toBe(1)
    await record(amy, "PP-AMY", { amount_cents: "3000", paypal_email: "amy@example.com", sent: "1" })
    expect(one("SELECT amount_cents FROM payouts WHERE paypal_ref = 'PP-AMY'")).toEqual({ amount_cents: 3000 })

    // Every payment recorded: the file is gone, and the next holds what is left.
    expect((await file()).status).toBe(404)
    const after = (await t.get("/admin/payouts")).html
    expect(after).not.toContain("payouts.csv")
    expect(after).toContain("Make the USD file (2 payments)")
    await make()
    expect(await text()).toBe(
      `cat@example.com,90.00,USD,partner-${cat},,PAYPAL\r\namy@example.com,25.00,USD,partner-${amy},,PAYPAL\r\n`,
    )
  })

  it("keeps a payment waiting when another payment to the partner is recorded", async () => {
    const amy = payable(3000)
    await make()
    const at = madeAt()
    // $10.00 sent by hand, apart from the file's $30.00: on the partner's page, and from a form with no file.
    await byHand(amy, "PP-HAND", { amount: "10.00", sent: "1" })
    expect(one("SELECT amount_cents FROM payouts WHERE paypal_ref = 'PP-HAND'")).toEqual({ amount_cents: 1000 })
    expect(all("SELECT payout_id FROM paypal_file_rows")).toEqual([{ payout_id: null }])
    // The file's payment is still listed, and the $20.00 left can't go in another file.
    const { html } = await t.get("/admin/payouts")
    expect(html).toContain("1 of 1 payment to record.")
    const [row] = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(row[3]).toBe("$20.00")
    expect(row[4]).toContain(`<input type="hidden" name="file_at" value="${at}">`)
    expect(row[4]).toContain(`<input type="hidden" name="amount_cents" value="3000">`)
    expect(location(await make()).err).toMatch(/^The USD file has payments to record/)
    // Recorded as the file's, it is done.
    await record(amy, "PP-FILE", { amount_cents: "3000", paypal_email: "pp@example.com", sent: "1" })
    expect((await file("usd", at)).status).toBe(404)
    expect(paid()).toBe(2)
  })

  const GONE =
    "That payment from the file is already recorded, or the file was forgotten. Nothing was recorded this time. Check the page."
  const NOT_AMOUNT = "That isn't the amount of the payment in the file. Reload and check before recording."

  it("records nothing as a file's payment that names another file, or isn't of the file's amount", async () => {
    const amy = payable(3000)
    await make()
    expect(location(await record(amy, "PP-1", { amount: "10.00", sent: "1" })).err).toBe(NOT_AMOUNT)
    expect(location(await record(amy, "PP-1", { amount_cents: "2999" })).err).toBe(NOT_AMOUNT)
    const other = { file_at: "2020-01-01T00:00:00.000Z" }
    expect(location(await record(amy, "PP-2", { amount: "30.00", sent: "1", ...other })).err).toBe(GONE)
    expect(location(await record(amy, "PP-2", { amount_cents: "3000", ...other })).err).toBe(GONE)
    expect(paid()).toBe(0)
    expect(all("SELECT state FROM commissions")).toEqual([{ state: "payable" }])
    expect(all("SELECT payout_id FROM paypal_file_rows")).toEqual([{ payout_id: null }])
  })

  it("doesn't record one payment twice when two admins confirm it under different references", async () => {
    const amy = payable(3000, { email: "a@example.com" })
    const bob = payable(4000, { email: "b@example.com" })
    await make()
    insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 2500 })
    const fields = { amount_cents: "3000", paypal_email: "pp@example.com" }
    // Both are asked about the changed balance, each with their own reference for the one payment.
    expect((await record(amy, "PP-A", fields)).status).toBe(200)
    expect((await record(amy, "PP-B", fields)).status).toBe(200)
    expect(location(await record(amy, "PP-A", { ...fields, sent: "1" })).msg).toMatch(/^Recorded \$30\.00/)
    // The second confirmation finds the payment recorded: nothing more comes off the partner's balance.
    expect(location(await record(amy, "PP-B", { ...fields, sent: "1" })).err).toBe(GONE)
    expect(all("SELECT paypal_ref, amount_cents FROM payouts")).toEqual([{ paypal_ref: "PP-A", amount_cents: 3000 }])
    const owed = (id: number) =>
      one(`SELECT SUM(amount_cents) AS n FROM commissions WHERE partner_id = ${id} AND state = 'payable'`)
    expect(owed(amy)).toEqual({ n: 2500 })
    // Nor when the balance is as the file has it again, and nobody would be asked.
    expect(location(await record(bob, "PP-C", { amount_cents: "4000" })).msg).toMatch(/^Recorded \$40\.00/)
    insertCommission(t.db, { id: "again", partner_id: bob, state: "payable", amount_cents: 4000 })
    expect(location(await record(bob, "PP-D", { amount_cents: "4000" })).err).toBe(GONE)
    expect(owed(bob)).toEqual({ n: 4000 })
    expect(paid()).toBe(2)
  })

  it("records nothing as a file's payment once the file is forgotten", async () => {
    const amy = payable(3000)
    await make()
    const at = madeAt()
    await t.post("/admin/payouts/forget", { currency: "usd", at })
    expect(location(await record(amy, "PP-1", { amount_cents: "3000", file_at: at })).err).toBe(GONE)
    expect(paid()).toBe(0)
    // The page now offers the balance with no file, and that records.
    expect(location(await byHand(amy, "PP-1", { amount_cents: "3000" })).msg).toMatch(/^Recorded \$30\.00/)
  })

  it("carries the file through the question about a changed balance", async () => {
    const amy = payable(3000)
    await make()
    insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 500 })
    const asked = await (await record(amy, "PP-1", { amount_cents: "3000", paypal_email: "pp@example.com" })).text()
    expect(asked).toContain(`<input type="hidden" name="file_at" value="${madeAt()}">`)
    // A payment not from a file carries none.
    const other = payable(3000, { email: "b@example.com" })
    insertCommission(t.db, { id: "more2", partner_id: other, state: "payable", amount_cents: 500 })
    expect(await (await byHand(other, "PP-2", { amount_cents: "3000" })).text()).not.toContain("file_at")
  })

  it("is downloaded only by the link the page gave for it", async () => {
    const amy = payable(3000)
    await make()
    const old = madeAt()
    expect((await file("usd", old)).status).toBe(200)
    expect((await t.call("/admin/payouts.csv?currency=usd")).status).toBe(404)
    expect((await file("usd", "2020-01-01T00:00:00.000Z")).status).toBe(404)
    // Another admin forgets it and makes a new one: the first link doesn't give the new file.
    await t.post("/admin/payouts/forget", { currency: "usd", at: old })
    insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 500 })
    await new Promise((r) => setTimeout(r, 2))
    await make()
    expect(madeAt()).not.toBe(old)
    expect((await file("usd", old)).status).toBe(404)
    expect(await text()).toBe(`pp@example.com,35.00,USD,partner-${amy},,PAYPAL\r\n`)
  })

  it("doesn't count a payout from before the file, or in another currency", async () => {
    const amy = payable(3000)
    insertCommission(t.db, { id: "e", partner_id: amy, state: "payable", amount_cents: 4000, currency: "eur" })
    await record(amy, "PP-0", { amount_cents: "3000" })
    t.db.raw.prepare("UPDATE payouts SET paid_at = ?").run(ago(HOUR))
    insertCommission(t.db, { id: "again", partner_id: amy, state: "payable", amount_cents: 3100 })
    await make()
    await t.post("/admin/payouts", {
      partner_id: String(amy),
      currency: "eur",
      paypal_ref: "PP-E",
      amount_cents: "4000",
    })
    expect(paid()).toBe(2)
    expect(await text()).toBe(`pp@example.com,31.00,USD,partner-${amy},,PAYPAL\r\n`)
  })

  it("keeps a file in one currency apart from another's", async () => {
    const amy = payable(3000)
    insertCommission(t.db, { id: "e", partner_id: amy, state: "payable", amount_cents: 4000, currency: "eur" })
    await make("usd")
    const { html } = await t.get("/admin/payouts")
    expect(html).toContain("USD file of")
    expect(html).toContain("Make the EUR file (1 payment)")
    expect(location(await make("eur")).msg).toMatch(/^Made the EUR file/)
    expect(await text("eur")).toBe(`pp@example.com,"40,00",EUR,partner-${amy},,PAYPAL\r\n`)
    await record(amy, "PP-1", { amount_cents: "3000" })
    expect((await file("usd")).status).toBe(404)
    expect((await file("eur")).status).toBe(200)
  })

  it("records a payment from the file to the address it went to, though the partner has since changed it", async () => {
    const amy = payable(3000, { paypal_email: "old@example.com" })
    await make()
    t.db.raw
      .prepare(
        "UPDATE partners SET paypal_email = 'new@example.com', paypal_previous_email = 'old@example.com', paypal_changed_at = ? WHERE id = ?",
      )
      .run(ago(HOUR), amy)
    const { html } = await t.get("/admin/payouts")
    const [row] = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(row[1]).toBe("new@example.com")
    expect(row[4]).toContain(`<input type="hidden" name="paypal_email" value="old@example.com">`)
    expect(row[4]).toContain("$30.00 to old@example.com in the file of")
    expect(row[4]).not.toContain("held until")
    expect(location(await record(amy, "PP-1", { amount_cents: "3000", paypal_email: "old@example.com" })).msg).toMatch(
      /^Recorded \$30\.00/,
    )
  })

  it("records a payment from the file though the partner changed the address and changed it back", async () => {
    const amy = payable(3000, { paypal_email: "old@example.com" })
    await make()
    t.db.raw.prepare("UPDATE partners SET paypal_changed_at = ? WHERE id = ?").run(ago(HOUR), amy)
    const fields = { amount_cents: "3000", paypal_email: "old@example.com" }
    expect(location(await record(amy, "PP-1", fields)).msg).toMatch(/^Recorded \$30\.00/)
    // With the file finished, the hold is back.
    insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 2600 })
    expect(
      location(await record(amy, "PP-2", { amount_cents: "2600", paypal_email: "old@example.com" })).err,
    ).toContain("held until")
  })

  it("still lists a payment from the file whose balance has gone", async () => {
    const amy = payable(3000, { name: "Amy" })
    await make()
    t.db.raw.prepare("UPDATE commissions SET state = 'reversed' WHERE partner_id = ?").run(amy)
    const { html } = await t.get("/admin/payouts")
    const rows = rowsAfter(html, "<h1>Payable balances</h1>")
    expect(rows).toHaveLength(1)
    expect(rows[0].slice(0, 4)).toEqual([`<a href="/admin/partners/${amy}">Amy</a>`, "pp@example.com", "0", "$0.00"])
    expect(rows[0][4]).toContain(`<input type="hidden" name="amount_cents" value="3000">`)
    const res = await record(amy, "PP-1", { amount_cents: "3000", paypal_email: "pp@example.com" })
    expect(await res.text()).toContain("The payable balance was $30.00 when the page loaded and is $0.00 now.")
    await record(amy, "PP-1", { amount_cents: "3000", paypal_email: "pp@example.com", sent: "1" })
    expect(paid()).toBe(1)
    expect((await file()).status).toBe(404)
  })

  it("can be forgotten, so its balances go in a new one", async () => {
    const amy = payable(3000)
    await make()
    const { html } = await t.get("/admin/payouts")
    const at = /name="at" value="([^"]+)"/.exec(html)![1]
    expect(html).toContain(`action="/admin/payouts/forget"><input type="hidden" name="currency" value="usd">`)
    // Not the file the page showed: nothing is forgotten.
    await t.post("/admin/payouts/forget", { currency: "usd", at: "2020-01-01T00:00:00.000Z" })
    await t.post("/admin/payouts/forget", { currency: "eur", at })
    expect((await file()).status).toBe(200)
    const res = location(await t.post("/admin/payouts/forget", { currency: "USD", at }))
    expect(res).toEqual({
      path: "/admin/payouts",
      msg: "Forgot the file. Its balances can go in a new one.",
      err: null,
    })
    expect(stored()).toBe(0)
    expect((await file()).status).toBe(404)
    insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 500 })
    await make()
    expect(await text()).toBe(`pp@example.com,35.00,USD,partner-${amy},,PAYPAL\r\n`)
  })

  const payNow = (id: number, at = new Date().toISOString()) => {
    t.db.raw
      .prepare(
        "INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by) VALUES ('po_1', ?, 3000, 'usd', 'PP-1', ?, 'a')",
      )
      .run(id, at)
    t.db.raw.prepare("UPDATE commissions SET state = 'paid', payout_id = 'po_1' WHERE partner_id = ?").run(id)
  }
  const CHANGED = "The balances changed as the file was made. Try again."
  const OPEN = "The USD file has payments to record. Record them, or forget the file."

  it("leaves out a balance paid while it was being made, whenever that payout is dated, so none is sent twice", async () => {
    for (const at of [new Date().toISOString(), ago(HOUR), new Date(Date.now() + HOUR).toISOString()]) {
      t.db.raw.exec("DELETE FROM paypal_file_rows; DELETE FROM commissions; DELETE FROM payouts")
      const amy = payable(3000, { email: `a${at}@example.com`, paypal_email: "amy@example.com" })
      const bob = payable(4000, { email: `b${at}@example.com`, paypal_email: "bob@example.com" })
      // Another request records Amy's payout after this one read her balance.
      t.env.DB = beforeFirstBatch(t.db, () => payNow(amy, at))
      expect(location(await make()).msg).toMatch(/^Made the USD file, with 1 payment\. /)
      expect(await text()).toBe(`bob@example.com,40.00,USD,partner-${bob},,PAYPAL\r\n`)
    }
  })

  it("isn't made when every balance was paid while it was being made", async () => {
    const amy = payable(3000)
    t.env.DB = beforeFirstBatch(t.db, () => payNow(amy))
    expect(location(await make()).err).toBe(CHANGED)
    expect(stored()).toBe(0)
    expect((await file()).status).toBe(404)
  })

  it("leaves out a balance or an address that changed while it was being made", async () => {
    const amy = payable(3000, { email: "a@example.com", paypal_email: "amy@example.com" })
    const bob = payable(4000, { email: "b@example.com", paypal_email: "bob@example.com" })
    const cat = payable(5000, { email: "c@example.com", paypal_email: "cat@example.com" })
    t.env.DB = beforeFirstBatch(t.db, () => {
      insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 1 })
      t.db.raw.prepare("UPDATE partners SET paypal_email = 'other@example.com' WHERE id = ?").run(bob)
    })
    expect(location(await make()).msg).toMatch(/^Made the USD file, with 1 payment\. /)
    expect(await text()).toBe(`cat@example.com,50.00,USD,partner-${cat},,PAYPAL\r\n`)
  })

  it("doesn't replace or add to a file another request made meanwhile", async () => {
    const amy = payable(3000, { email: "a@example.com", paypal_email: "amy@example.com" })
    payable(4000, { email: "b@example.com", paypal_email: "bob@example.com" })
    t.env.DB = beforeFirstBatch(t.db, () => {
      t.db.raw
        .prepare(
          "INSERT INTO paypal_file_rows (currency, partner_id, paypal_email, amount_cents, made_at) VALUES ('usd', ?, 'first@example.com', 3000, ?)",
        )
        .run(amy, ago(1))
    })
    expect(location(await make()).err).toBe(OPEN)
    expect(await text()).toBe(`first@example.com,30.00,USD,partner-${amy},,PAYPAL\r\n`)
  })

  it("replaces a finished file, and not a file in another currency", async () => {
    const amy = payable(3000)
    insertCommission(t.db, { id: "e", partner_id: amy, state: "payable", amount_cents: 4000, currency: "eur" })
    await make()
    await make("eur")
    await record(amy, "PP-1", { amount_cents: "3000" })
    expect(all("SELECT currency, payout_id IS NOT NULL AS paid FROM paypal_file_rows ORDER BY currency")).toEqual([
      { currency: "eur", paid: 0 },
      { currency: "usd", paid: 1 },
    ])
    insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 2600 })
    await make()
    expect(all("SELECT currency, amount_cents, payout_id FROM paypal_file_rows ORDER BY currency")).toEqual([
      { currency: "eur", amount_cents: 4000, payout_id: null },
      { currency: "usd", amount_cents: 2600, payout_id: null },
    ])
  })

  it("keeps a payment waiting when recording it is refused", async () => {
    const amy = payable(3000)
    const bob = payable(4000, { email: "b@example.com" })
    await make()
    await record(bob, "PP-1", { amount_cents: "4000" })
    // The same PayPal transaction can't pay two partners.
    expect(location(await record(amy, "PP-1", { amount_cents: "3000" })).err).toMatch(/already recorded/)
    // Nor is an amount that isn't the file's recorded as its payment.
    expect(location(await record(amy, "PP-2", { amount_cents: "2999" })).err).toBe(NOT_AMOUNT)
    expect(all("SELECT partner_id, payout_id IS NOT NULL AS paid FROM paypal_file_rows ORDER BY partner_id")).toEqual([
      { partner_id: amy, paid: 0 },
      { partner_id: bob, paid: 1 },
    ])
    expect((await t.get("/admin/payouts")).html).toContain("1 of 2 payments to record.")
  })

  it("records a payment from the file as sent though the minimum was since raised above it", async () => {
    const EXAMPLE = program()
    const amy = payable(3000)
    await make()
    try {
      configure({ ...EXAMPLE, minimumPayout: 50 })
      const form = { paypal_email: "pp@example.com", amount_cents: "3000" }
      const asked = await record(amy, "PP-1", form)
      expect(asked.status).toBe(200)
      const html = await asked.text()
      expect(html).toContain("The payable balance is $30.00, as in the file, but that is below the minimum payout now.")
      expect(html).toContain("<button>Record $30.00 as sent</button>")
      expect(html).toContain("<title>Balance changed · Partners admin</title>")
      expect(html).toContain("<p>If $30.00 has already been sent as PP-1, record it as sent.</p>")
      expect(paid()).toBe(0)
      // A balance under the minimum that is in no file is refused as before.
      const bob = payable(3000, { email: "b@example.com" })
      expect(location(await byHand(bob, "PP-2", form)).err).toContain("below the minimum payout")
      expect(location(await record(amy, "PP-1", { ...form, sent: "1" })).msg).toMatch(/^Recorded \$30\.00/)
    } finally {
      configure(EXAMPLE)
    }
    expect(all("SELECT amount_cents, state FROM commissions ORDER BY id")).toEqual([
      { amount_cents: 3000, state: "paid" },
      { amount_cents: 3000, state: "payable" },
    ])
    expect(stored()).toBe(1)
    expect((await file()).status).toBe(404)
  })

  it("asks again only when the balance or the minimum is why a file's payment was refused", async () => {
    const EXAMPLE = program()
    // Exactly the minimum, so only just not under it.
    const amy = payable(2500)
    const bob = payable(4000, { email: "b@example.com" })
    await make()
    await record(bob, "PP-1", { amount_cents: "4000" })
    const form = { paypal_email: "pp@example.com", amount_cents: "2500" }
    const DUPLICATE = "A payout with PayPal reference PP-1 is already recorded."
    expect(location(await record(amy, "PP-1", form))).toMatchObject({ path: "/admin/payouts", err: DUPLICATE })
    try {
      configure({ ...EXAMPLE, minimumPayout: 50 })
      expect(location(await record(amy, "PP-1", { ...form, sent: "1" })).err).toBe(DUPLICATE)
      // Under the new minimum, and the balance has changed too: that is what the admin is told.
      insertCommission(t.db, { id: "more", partner_id: amy, state: "payable", amount_cents: 500 })
      const html = await (await record(amy, "PP-2", form)).text()
      expect(html).toContain("The payable balance was $25.00 when the page loaded and is $30.00 now.")
      expect(html).not.toContain("as in the file")
    } finally {
      configure(EXAMPLE)
    }
    expect(paid()).toBe(1)
  })

  it("lifts the hold on a changed address only for the file's own payment", async () => {
    const amy = payable(3000, { email: "a@example.com", paypal_email: "amy@example.com" })
    const bob = payable(4000, { email: "b@example.com", paypal_email: "bob@example.com" })
    await make()
    // Both change their address in the portal. Cat, who isn't in the file, changes hers to one that is.
    const cat = payable(5000, { email: "c@example.com", paypal_email: "amy@example.com" })
    t.db.raw.prepare("UPDATE partners SET paypal_changed_at = ?").run(ago(HOUR))
    t.db.raw.prepare("UPDATE partners SET paypal_email = 'new@example.com' WHERE id IN (?, ?)").run(amy, bob)
    const HELD = /payouts to it are held until/
    const to = (paypal_email: string, cents: number) => ({ paypal_email, amount_cents: String(cents) })
    expect(location(await record(amy, "PP-1", to("new@example.com", 3000)))).toMatchObject({
      path: "/admin/payouts",
      err: expect.stringMatching(HELD),
    })
    expect(location(await record(cat, "PP-2", to("amy@example.com", 5000))).err).toMatch(HELD)
    expect(paid()).toBe(0)
    expect(location(await record(amy, "PP-1", to("amy@example.com", 3000))).msg).toMatch(/^Recorded \$30\.00/)
  })

  it("lists a payment whose balance has gone beside those still there, once each", async () => {
    const amy = payable(3000, { name: "Amy", email: "a@example.com", paypal_email: "amy@example.com" })
    const bob = payable(4000, { name: "Bob", email: "b@example.com", paypal_email: "bob@example.com" })
    insertCommission(t.db, { id: "eur", partner_id: amy, state: "payable", amount_cents: 5000, currency: "eur" })
    await make()
    await make("eur")
    // Amy's dollars and Bob's go. Amy's euros stay.
    t.db.raw.exec("UPDATE commissions SET state = 'reversed' WHERE currency = 'usd'")
    const rows = rowsAfter((await t.get("/admin/payouts")).html, "<h1>Payable balances</h1>")
    expect(rows.map((r) => r.slice(0, 4))).toEqual([
      [`<a href="/admin/partners/${amy}">Amy</a>`, "amy@example.com", "1", "€50.00"],
      [`<a href="/admin/partners/${bob}">Bob</a>`, "bob@example.com", "0", "$0.00"],
      [`<a href="/admin/partners/${amy}">Amy</a>`, "amy@example.com", "0", "$0.00"],
    ])
  })

  it("holds no more payments than PayPal takes in one", async () => {
    t.db.raw.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5001)
      INSERT INTO partners (name, email, paypal_email, status, created_at)
      SELECT 'P', 'p' || i || '@example.com', 'p' || i || '@example.com', 'active', '2026-01-01' FROM n`)
    t.db.raw.exec(`INSERT INTO commissions (id, product, partner_id, code, plan, basis_cents, rate_bps, currency,
        earned_cents, amount_cents, paid_at, window_at, payable_at, state, created_at, updated_at)
      SELECT 'c' || id, 'harbor', id, 'x', 'License', 10000, 3000, 'usd', 3000, 3000, 'x', 'x', 'x', 'payable', 'x', 'x'
      FROM partners`)
    expect((await t.get("/admin/payouts")).html).toContain("Make the USD file (5000 payments)")
    expect(location(await make()).msg).toMatch(/^Made the USD file, with 5000 payments\./)
    expect(stored()).toBe(5000)
  })

  it("says when to forget a file", async () => {
    payable(3000)
    await make()
    expect((await t.get("/admin/payouts")).html).toContain(
      "Forget it only if you never uploaded it, or once you have recorded every payment in it that PayPal sent and the rest failed or came back.",
    )
  })

  it("needs the admin's sign-in", async () => {
    payable(3000)
    await make()
    expect((await file()).status).toBe(200)
    const link = `/admin/payouts.csv?currency=usd&at=${encodeURIComponent(madeAt())}`
    expect((await t.call(link, { jwt: null })).status).not.toBe(200)
  })
})
