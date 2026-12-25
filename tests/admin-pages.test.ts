import { describe, expect, it } from "vitest"
import { noteUnrecorded } from "../src/commissions"
import { insertCommission } from "./helpers/fixtures"
import { rowsAfter, setupAdmin, textRowsAfter } from "./helpers/admin-harness"

const t = setupAdmin()

const HOUR = 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

describe("overview", () => {
  it("lists applications apart from partners, each sorted by name ignoring case", async () => {
    t.partner({ name: "zed", email: "z@example.com", status: "pending", approved_at: null, notes: "<b>hi</b>" })
    t.partner({ name: "Amy", email: "a@example.com", status: "pending", approved_at: null })
    t.partner({ name: "bob", email: "b@example.com", status: "active" })
    t.partner({ name: "Carl", email: "c@example.com", status: "disabled" })
    const { html } = await t.get("/admin")

    const apps = textRowsAfter(html, "<h2>Applications</h2>")
    expect(apps.map((r) => r.slice(0, 4))).toEqual([
      ["Amy", "a@example.com", "2026-01-02", ""],
      ["zed", "z@example.com", "2026-01-02", "&#60;b&#62;hi&#60;/b&#62;"],
    ])
    expect(rowsAfter(html, "<h2>Applications</h2>")[1][4]).toContain(`action="/admin/partners/1/approve"`)
    expect(rowsAfter(html, "<h2>Applications</h2>")[1][4]).toContain(`action="/admin/partners/1/decline"`)

    const partners = textRowsAfter(html, "<h2>Partners</h2>\n<div")
    expect(partners.map((r) => [r[0], r[2]])).toEqual([
      ["bob", "active"],
      ["Carl", "disabled"],
    ])
  })

  it("shows each partner's live code in capitals, or a dash", async () => {
    const a = t.partner({ name: "Amy", email: "a@example.com" })
    t.partner({ name: "Bob", email: "b@example.com" })
    t.db.raw
      .prepare(
        "INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('old-amy', ?, '2026-01-01', '2026-01-02')",
      )
      .run(a)
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('amy1', ?, '2026-01-02')").run(a)
    const { html } = await t.get("/admin")
    const rows = rowsAfter(html, "<h2>Partners</h2>\n<div")
    expect(rows[0][1]).toBe("<code>AMY1</code>")
    expect(rows[1][1]).toBe(`<span class="muted">—</span>`)
  })

  it("sums held, payable and paid per currency, leaving out reversed rows", async () => {
    const a = t.partner({ name: "Amy", email: "a@example.com" })
    const b = t.partner({ name: "Bob", email: "b@example.com" })
    insertCommission(t.db, { id: "c1", partner_id: a, state: "held", amount_cents: 1000 })
    insertCommission(t.db, { id: "c2", partner_id: a, state: "held", amount_cents: 250 })
    insertCommission(t.db, { id: "c3", partner_id: a, state: "payable", amount_cents: 3000 })
    insertCommission(t.db, { id: "c4", partner_id: a, state: "paid", amount_cents: 500 })
    insertCommission(t.db, { id: "c5", partner_id: a, state: "reversed", amount_cents: 9999 })
    insertCommission(t.db, { id: "c6", partner_id: a, state: "payable", amount_cents: 700, currency: "eur" })
    insertCommission(t.db, { id: "c7", partner_id: b, state: "paid", amount_cents: 100 })
    const { html } = await t.get("/admin")
    const rows = rowsAfter(html, "<h2>Partners</h2>\n<div")
    expect(rows[0][3]).toBe("$12.50")
    expect(rows[0][5]).toBe("$5.00")
    expect(rows[0][4].split("<br>").sort()).toEqual(["$30.00", "€7.00"])
    expect(rows[1].slice(3)).toEqual([`<span class="muted">—</span>`, `<span class="muted">—</span>`, "$1.00"])
    expect(html).toContain(`<td class="num">$12.50</td>`)
  })

  it("has the form to add a partner", async () => {
    const { html } = await t.get("/admin")
    expect(html).toContain(`<form class="stack" method="post" action="/admin/partners">`)
  })
})

describe("partner page", () => {
  it("offers a pending application approve and decline only", async () => {
    const id = t.partner({ status: "pending", approved_at: null })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain(`<h1>Sarah <span class="muted">· pending</span></h1>`)
    expect(html).toContain(`action="/admin/partners/${id}/approve"`)
    expect(html).toContain(`action="/admin/partners/${id}/decline"`)
    expect(html).not.toContain(`action="/admin/partners/${id}/status"`)
    expect(html).not.toContain(`action="/admin/partners/${id}/code"`)
  })

  it("prefills the approve field with the code the applicant asked for", async () => {
    const id = t.partner({ status: "pending", approved_at: null, requested_code: "sarah-reads" })
    for (const path of ["/admin", `/admin/partners/${id}`]) {
      const { html } = await t.get(path)
      expect(html, path).toContain(`<input name="code" placeholder="CODE" value="SARAH-READS" required`)
      expect(html, path).not.toContain("taken</span>")
    }
  })

  it("leaves the approve field empty when the requested code is taken", async () => {
    const other = t.partner({ name: "Bob", email: "b@example.com" })
    t.db.raw
      .prepare(
        "INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('sarah', ?, '2026-01-01', '2026-01-02')",
      )
      .run(other)
    const id = t.partner({ status: "pending", approved_at: null, requested_code: "sarah" })
    for (const path of ["/admin", `/admin/partners/${id}`]) {
      const { html } = await t.get(path)
      expect(html, path).toContain(`<input name="code" placeholder="CODE" required`)
      expect(html, path).toContain(`<span class="muted">asked for SARAH, taken</span>`)
    }
  })

  /** Two pending applications that asked for the same code. */
  function twoAskingForPodcast() {
    const a = t.partner({ status: "pending", approved_at: null, requested_code: "podcast" })
    const b = t.partner({
      name: "Bob",
      email: "b@example.com",
      status: "pending",
      approved_at: null,
      requested_code: "podcast",
    })
    return [a, b]
  }

  it("warns both applications when they asked for the same code", async () => {
    for (const id of twoAskingForPodcast()) {
      const { html } = await t.get(`/admin/partners/${id}`)
      expect(html).toContain(`value="PODCAST" required`)
      expect(html).toContain(`<span class="muted">another application asked for PODCAST too</span>`)
    }
  })

  it("drops the warning once the other application is no longer pending", async () => {
    const [a, b] = twoAskingForPodcast()
    t.db.raw.prepare("UPDATE partners SET status = 'active' WHERE id = ?").run(b)
    expect((await t.get(`/admin/partners/${a}`)).html).not.toContain("too</span>")
  })

  it("leaves the approve field empty when no code was asked for", async () => {
    const id = t.partner({ status: "pending", approved_at: null })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain(`<input name="code" placeholder="CODE" required`)
    expect(html).not.toContain("asked for")
  })

  it("offers an active partner Disable, Resend welcome and a new code", async () => {
    const id = t.partner()
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain(`<input type="hidden" name="status" value="disabled">`)
    expect(html).toContain(">Disable</button>")
    expect(html).toContain(`action="/admin/partners/${id}/invite"`)
    expect(html).toContain(`action="/admin/partners/${id}/code"`)
    expect(html).not.toContain("Declined application.")
  })

  it("offers a disabled partner Re-enable only", async () => {
    const id = t.partner({ status: "disabled" })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain(`<input type="hidden" name="status" value="active">`)
    expect(html).toContain(">Re-enable</button>")
    expect(html).not.toContain(`action="/admin/partners/${id}/invite"`)
    expect(html).not.toContain(`action="/admin/partners/${id}/code"`)
    expect(html).not.toContain("Declined application.")
    expect(html).toContain(">Re-enable</button></form></div>")
    // No new-code form under the codes either.
    expect(html).toContain(`<p class="muted">None.</p>\n\n<h2>Commissions</h2>`)
    // No PayPal hold notice between the heading and the buttons.
    expect(html).toMatch(/<\/h1>\n\n<div><form/)
  })

  it("offers a declined application approve only", async () => {
    const id = t.partner({ status: "disabled", approved_at: null })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain("Declined application.")
    expect(html).not.toContain(`action="/admin/partners/${id}/status"`)
    expect(html).not.toContain(`action="/admin/partners/${id}/decline"`)
    expect(html).toContain(`action="/admin/partners/${id}/approve"`)
  })

  it("prefills a declined application's code only if it isn't taken", async () => {
    const id = t.partner({ status: "disabled", approved_at: null, requested_code: "sarah" })
    expect((await t.get(`/admin/partners/${id}`)).html).toContain(`placeholder="CODE" value="SARAH"`)
    const other = t.partner({ email: "other@example.com" })
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah', ?, 'x')").run(other)
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).not.toContain(`value="SARAH"`)
    expect(html).toContain("asked for SARAH, taken")
  })

  it("fills the details form with escaped values", async () => {
    const id = t.partner({ name: `A "B"`, paypal_email: "pp@example.com", notes: "<i>vip</i>" })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain(`<input name="name" value="A &#34;B&#34;" required>`)
    expect(html).toContain(`<input name="email" type="email" value="sarah@example.com" required>`)
    expect(html).toContain(`<input name="paypal_email" type="email" value="pp@example.com">`)
    expect(html).toContain(`<textarea name="notes" rows="3">&#60;i&#62;vip&#60;/i&#62;</textarea>`)
  })

  it("leaves empty PayPal and notes fields blank", async () => {
    const id = t.partner()
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toContain(`<input name="paypal_email" type="email" value="">`)
    expect(html).toContain(`<textarea name="notes" rows="3"></textarea>`)
  })

  it("shows the partner's own rate beside the program's", async () => {
    const id = t.partner()
    t.db.raw
      .prepare(
        "INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'cadence', 2250, '2026-03-04T05:06:07Z')",
      )
      .run(id)
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toMatch(/Cadence Notes\s*<input name="cadence" value="22.5" placeholder="20"/)
    expect(html).toContain("program 20%; own rate since 2026-03-04</span>")
    expect(html).toMatch(/Harbor\s*<input name="harbor" value="" placeholder="30"/)
    expect(html).toContain("program 30%</span>")
    expect(html).toContain("</span></label><label>Harbor")
  })

  it("doesn't show another partner's rate", async () => {
    const id = t.partner()
    const other = t.partner({ email: "o@example.com" })
    t.db.raw
      .prepare(
        "INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'cadence', 1000, '2026-03-04')",
      )
      .run(other)
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toMatch(/<input name="cadence" value="" placeholder="20"/)
  })

  it("lists codes newest first, live or retired", async () => {
    const id = t.partner()
    t.db.raw
      .prepare(
        "INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('first', ?, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')",
      )
      .run(id)
    t.db.raw
      .prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('second', ?, '2026-02-01T00:00:00Z')")
      .run(id)
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(rowsAfter(html, "<h2>Codes</h2>")).toEqual([
      ["<code>SECOND</code>", "2026-02-01", "live"],
      ["<code>FIRST</code>", "2026-01-01", "retired 2026-02-01"],
    ])
  })

  it("lists this partner's commissions and adjustments, newest first", async () => {
    const id = t.partner()
    const other = t.partner({ email: "o@example.com" })
    insertCommission(t.db, {
      id: "pi_old",
      partner_id: id,
      paid_at: "2026-01-01T00:00:00Z",
      state: "paid",
      customer_ref: "cus_1",
      plan: "License",
    })
    insertCommission(t.db, {
      id: "pi_old:adj:1",
      parent_id: "pi_old",
      partner_id: id,
      paid_at: "2026-02-01T00:00:00Z",
      state: "reversed",
      reversed_reason: "refund",
      amount_cents: -3000,
      plan: "Refund",
    })
    insertCommission(t.db, { id: "pi_x", partner_id: other })
    const { html } = await t.get(`/admin/partners/${id}`)
    const rows = textRowsAfter(html, "<h2>Commissions</h2>")
    expect(rows).toEqual([
      ["2026-02-01", "Harbor", "Refund (on pi_old)", "-$30.00", "reversed (refund)", "pi_old:adj:1", ""],
      ["2026-01-01", "Harbor", "License", "$30.00", "paid", "pi_old", "cus_1"],
    ])
    expect(rowsAfter(html, "<h2>Commissions</h2>")[1][4]).toBe(`<span class="state-paid">paid</span>`)
    expect(html).toContain(`<td class="num">-$30.00</td>`)
  })

  it("shows this partner's balances and payouts only", async () => {
    const id = t.partner()
    const other = t.partner({ email: "o@example.com" })
    insertCommission(t.db, { id: "c1", partner_id: id, state: "held", amount_cents: 1200 })
    insertCommission(t.db, { id: "c2", partner_id: other, state: "held", amount_cents: 9900 })
    t.db.raw
      .prepare(
        "INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by) VALUES ('po_1', ?, 4500, 'usd', 'PP-1', '2026-03-01T00:00:00Z', 'me@x.com')",
      )
      .run(id)
    t.db.raw
      .prepare(
        "INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by) VALUES ('po_2', ?, 100, 'usd', 'PP-2', '2026-03-01T00:00:00Z', 'me@x.com')",
      )
      .run(other)
    const { html } = await t.get(`/admin/partners/${id}`)
    // The balances table comes first on the page, and its sums are numeric cells.
    expect(html).toMatch(
      /<tr><td class="num">\$12\.00<\/td><td class="num"><span class="muted">—<\/span><\/td><td class="num"><span class="muted">—<\/span><\/td><\/tr>/,
    )
    expect(html).toContain(`<td class="num">$45.00</td>`)
    expect(html).not.toContain("$99.00")
    expect(textRowsAfter(html, "<h2>Payouts</h2>")).toEqual([["2026-03-01", "$45.00", "PP-1", "me@x.com", "po_1"]])
  })

  it("says None. for a partner with no commissions or payouts", async () => {
    const id = t.partner()
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(rowsAfter(html, "<h2>Commissions</h2>")).toEqual([])
    expect(rowsAfter(html, "<h2>Payouts</h2>")).toEqual([])
  })

  it("warns of a held PayPal change, showing the old address and how to undo it", async () => {
    const changed = ago(HOUR)
    const id = t.partner({
      paypal_email: "new@example.com",
      paypal_previous_email: "old@example.com",
      paypal_changed_at: changed,
    })
    const { html } = await t.get(`/admin/partners/${id}`)
    const until = new Date(Date.parse(changed) + 7 * 86_400_000).toISOString().slice(0, 10)
    expect(html).toContain(`in the portal on ${changed.slice(0, 10)}:`)
    expect(html).toContain(`from old@example.com to new@example.com. Payouts are held until ${until}.`)
    expect(html).toContain("To undo it, set the PayPal email back to old@example.com below.")
    expect(html).toContain(
      `action="/admin/partners/${id}/confirm-paypal"><input type="hidden" name="paypal_email" value="new@example.com">`,
    )
  })

  it("words a held change from no address to none", async () => {
    const id = t.partner({ paypal_email: null, paypal_previous_email: null, paypal_changed_at: ago(HOUR) })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).toMatch(/:\s*to \(none\)\. Payouts are held/)
    expect(html).not.toContain("To undo it")
    expect(html).toMatch(/before confirming\.\n<\/p>/)
    expect(html).toContain(`<input type="hidden" name="paypal_email" value="">`)
  })

  it("shows no hold once the week is over", async () => {
    const id = t.partner({
      paypal_email: "new@example.com",
      paypal_previous_email: "old@example.com",
      paypal_changed_at: ago(8 * 86_400_000),
    })
    const { html } = await t.get(`/admin/partners/${id}`)
    expect(html).not.toContain("confirm-paypal")
    expect(html).not.toContain("held until")
  })

  it("escapes a partner's name on their page", async () => {
    await t.post("/admin/partners", { name: "<script>x</script>", email: "s@example.com", code: "sarah" })
    const html = await (await t.call("/admin/partners/1")).text()
    expect(html).not.toContain("<script>x")
    expect(html).toContain("&#60;script&#62;")
  })
})

describe("reversed page", () => {
  /** A partner with a payable row, a paid row and its adjustment, and two reversed rows. */
  function partnerWithReversals() {
    const id = t.partner({ name: "Amy" })
    insertCommission(t.db, { id: "ok", partner_id: id, state: "payable" })
    insertCommission(t.db, { id: "paid", partner_id: id, state: "paid", updated_at: "2026-01-01T00:00:00Z" })
    insertCommission(t.db, {
      id: "self",
      partner_id: id,
      state: "reversed",
      reversed_reason: "self_referral",
      updated_at: "2026-02-01T00:00:00Z",
    })
    insertCommission(t.db, {
      id: "ref",
      partner_id: id,
      state: "reversed",
      reversed_reason: "refund",
      updated_at: "2026-03-01T00:00:00Z",
    })
    insertCommission(t.db, {
      id: "paid:adj:1",
      parent_id: "paid",
      partner_id: id,
      state: "payable",
      amount_cents: -3000,
      updated_at: "2026-04-01T00:00:00Z",
    })
    return id
  }

  it("lists reversed rows and adjustments, newest change first", async () => {
    const id = partnerWithReversals()
    const { html } = await t.get("/admin/reversed")
    const rows = rowsAfter(html, "<h1>Reversed and adjusted</h1>")
    expect(rows.map((r) => r[6])).toEqual(["<code>paid:adj:1</code>", "<code>ref</code>", "<code>self</code>"])
    expect(rows[0][0]).toBe(`<a href="/admin/partners/${id}">Amy</a>`)
    expect(rows[0][4]).toBe("-$30.00")
    expect(html).toContain(`<td class="num">-$30.00</td>`)
  })

  it("explains only a reversal its state doesn't: a self-referral, or a sale outside the window", async () => {
    const id = partnerWithReversals()
    insertCommission(t.db, {
      id: "late",
      partner_id: id,
      state: "reversed",
      reversed_reason: "outside_window",
      updated_at: "2025-12-01T00:00:00Z",
    })
    const rows = rowsAfter((await t.get("/admin/reversed")).html, "<h1>Reversed and adjusted</h1>")
    expect(rows[1][8]).toBe(`<span class="muted"></span>`)
    expect(rows[2][8]).toBe(
      `<span class="muted">Customer email matches the partner&#39;s email or PayPal email.</span>`,
    )
    expect(rows[3][8]).toBe(
      `<span class="muted">Billed after the commission window, which starts at the customer&#39;s first payment.</span>`,
    )
  })
})

it("the admin's menu leads to each of its pages", async () => {
  const { html } = await t.get("/admin")
  for (const [path, label] of [
    ["/admin", "Partners"],
    ["/admin/payouts", "Payouts"],
    ["/admin/reversed", "Reversed"],
    ["/admin/unrecorded", "Not recorded"],
    ["/admin/test", "Test"],
    ["/admin/year", "By year"],
  ]) {
    expect(html).toMatch(new RegExp(`<a href="${path}"[^>]*>${label}</a>`))
  }
})

describe("the admin's tables", () => {
  it("name their columns, and each page its title", async () => {
    const id = t.partner({ paypal_email: "pp@example.com" })
    t.partner({ name: "Pat", email: "pat@example.com", status: "pending", approved_at: null })
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah', ?, '2026-01-02')").run(id)
    t.db.raw
      .prepare("INSERT INTO payouts VALUES ('po_1', ?, 3000, 'usd', 'PP-1', '2026-01-03T00:00:00.000Z', 'admin')")
      .run(id)
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable" })
    insertCommission(t.db, { id: "c2", partner_id: id, state: "reversed", reversed_reason: "refund" })
    await noteUnrecorded(t.env, "harbor", "pi_9", "it names no product")
    const page = async (path: string) => {
      const { html } = await t.get(path)
      return {
        title: /<title>(.*?) · Partners admin</.exec(html)?.[1],
        tables: [...html.matchAll(/<thead>([^]*?)<\/thead>/g)].map((m) =>
          [...m[1].matchAll(/<th( class="num")?>(.*?)<\/th>/g)].map(([, num, text]) => (num ? `${text} #` : text)),
        ),
      }
    }
    const sale = ["Product", "Plan", "Amount #", "State", "Stripe id", "Customer"]
    expect(await page("/admin")).toEqual({
      title: "Partners",
      tables: [
        ["Name", "Email", "Applied", "Notes", ""],
        ["Name", "Code", "Status", "Held #", "Payable #", "Paid out #"],
      ],
    })
    expect(await page(`/admin/partners/${id}`)).toEqual({
      title: "Sarah",
      tables: [
        ["Held #", "Payable #", "Paid out #"],
        ["Code", "Created", "State"],
        ["Paid", ...sale],
        ["Date", "Amount #", "PayPal ref", "By", "Id"],
      ],
    })
    expect(await page("/admin/payouts")).toEqual({
      title: "Payouts",
      tables: [["Partner", "PayPal", "Rows #", "Payable #", ""]],
    })
    expect(await page("/admin/reversed")).toEqual({ title: "Reversed", tables: [["Partner", "Paid", ...sale, "Note"]] })
    expect(await page("/admin/unrecorded")).toEqual({
      title: "Not recorded",
      tables: [["Seen", "Product", "Stripe id", "Code", "Why"]],
    })
    expect(await page("/admin/year?year=2026")).toEqual({
      title: "Paid in 2026",
      tables: [["Partner", "Email", "PayPal", "Payouts #", "Paid #"]],
    })
    expect((await page("/admin/test")).title).toBe("Test referrals")
    expect((await page("/admin/test/harbor")).title).toBe("Test Harbor")
  })

  it("have a heading for every column", async () => {
    const id = t.partner()
    t.partner({ name: "Pat", email: "pat@example.com", status: "pending", approved_at: null })
    t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah', ?, '2026-01-02')").run(id)
    t.db.raw
      .prepare("INSERT INTO payouts VALUES ('po_1', ?, 3000, 'usd', 'PP-1', '2026-01-03T00:00:00.000Z', 'admin')")
      .run(id)
    insertCommission(t.db, { id: "c1", partner_id: id, state: "payable" })
    insertCommission(t.db, { id: "c2", partner_id: id, state: "reversed", reversed_reason: "refund" })
    let tables = 0
    for (const path of ["/admin", `/admin/partners/${id}`, "/admin/payouts", "/admin/reversed"]) {
      const { status, html } = await t.get(path)
      expect(status, path).toBe(200)
      for (const [table] of html.matchAll(/<table[^]*?<\/table>/g)) {
        tables++
        const [head, row] = table.split("<tbody>") as [string, string]
        const cells = row.split("</tr>")[0]!.match(/<td/g)!.length
        expect(head.match(/<th[ >]/g), `${path}: ${head}`).toHaveLength(cells)
      }
    }
    expect(tables).toBe(8)
  })
})
