/** Recording several payments at once in the admin, and the emails that tell the partners. */
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { configure, program } from "../src/config"
import type { Env } from "../src/env"
import { longRefusal, stopNotice } from "../src/notices"
import { makeFile, openFiles } from "../src/paypal-file"
import worker from "../src/service"
import { ORIGIN, beforeFirstBatch, location, setupAdmin, textRowsAfter } from "./helpers/admin-harness"
import { insertCommission } from "./helpers/fixtures"

const t = setupAdmin()
const PATH = "/admin/payouts/batch"
let sarah: number
let tom: number

function partner(name: string, cents: number, row: Record<string, string | number | null> = {}, currency = "usd") {
  const email = `${name.toLowerCase()}@example.com`
  const id = t.partner({ name, email, paypal_email: email, ...row })
  insertCommission(t.db, { id: `pi_${id}`, partner_id: id, state: "payable", amount_cents: cents, currency })
  return id
}
beforeEach(() => {
  sarah = partner("Sarah", 3000)
  // Paid another way.
  tom = partner("Tom", 5000, { paypal_email: null })
})

const all = (sql: string) => t.db.raw.prepare(sql).all() as Record<string, unknown>[]
const payouts = () =>
  all("SELECT partner_id, amount_cents, currency, paypal_ref, created_by FROM payouts ORDER BY partner_id")
const pick = (...ids: [number, number][]) => Object.fromEntries(ids.map(([id, cents]) => [`p${id}`, String(cents)]))
const send = async (step: string, form: Record<string, string>) =>
  t.post(PATH, { currency: "usd", file_at: "", paid_with: "other", ref: "Wise March", batch: "b1", step, ...form })
const both = () => pick([sarah, 3000], [tom, 5000])
/** The reasons a page gives for recording nothing, with the page. */
async function refusal(res: Response) {
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain("Nothing has been recorded.")
  expect(payouts()).toEqual([])
  return { html, why: [...html.matchAll(/<li>(.*?)<\/li>/g)].map((m) => m[1]) }
}

describe("choosing the payments", () => {
  it("is offered for each currency with a balance that can be paid", async () => {
    partner("Ana", 9000, {}, "eur")
    partner("Ben", 100, {}, "gbp")
    const { html } = await t.get("/admin/payouts")
    expect([...html.matchAll(/payouts\/batch\?currency=(\w+)"/g)].map((m) => m[1])).toEqual(["eur", "usd"])
  })

  it("lists the balances that can be paid, none ticked, without the small and the held", async () => {
    partner("Small", 2400)
    partner("Changed", 9000, { paypal_changed_at: new Date().toISOString() })
    partner("Left", 700, { status: "disabled" })
    partner("Euro", 9000, {}, "eur")
    const { html } = await t.get(`${PATH}?currency=USD`)
    expect(textRowsAfter(html, "<h1>Record USD payments</h1>")).toEqual([
      ["", "Tom tom@example.com", "$50.00", "none", ""],
      ["", "Sarah sarah@example.com", "$30.00", "sarah@example.com", ""],
      ["", "Left left@example.com", "$7.00", "left@example.com", ""],
    ])
    expect(html).not.toContain(" checked")
    expect(html).toContain(`aria-label="Sarah, $30.00"`)
  })

  it("shows None for a currency with nothing to pay", async () => {
    const { html } = await t.get(`${PATH}?currency=<x>`)
    expect(html).toContain("None.")
    expect(html).not.toContain("<x>")
  })
})

describe("reviewing them", () => {
  it("shows who, how much, each reference and the total, and records nothing", async () => {
    const html = await (await send("review", { ...both(), [`r${tom}`]: "WISE-77" })).text()
    expect(html).toContain("<h1>Record 2 payments, $80.00?</h1>")
    expect(html).toContain("Not paid with PayPal.")
    expect(textRowsAfter(html, "$80.00?</h1>")).toEqual([
      ["Tom tom@example.com", "$50.00", "WISE-77"],
      ["Sarah sarah@example.com", "$30.00", `Wise March/partner-${sarah}`],
    ])
    expect(payouts()).toEqual([])
  })

  it("goes back with everything as it was", async () => {
    const html = await (await send("edit", { ...pick([tom, 5000]), [`r${tom}`]: `W"7` })).text()
    expect(html).toContain(`name="p${tom}" value="5000" aria-label="Tom, $50.00" checked>`)
    expect(html).toContain(`name="p${sarah}" value="3000" aria-label="Sarah, $30.00">`)
    expect(html).toContain(`value="W&#34;7"`)
    expect(html).toContain(`<option value="other" selected>`)
    expect(html).toContain(`name="ref" value="Wise March"`)
  })

  it("doesn't go back to payments that were recorded meanwhile", async () => {
    await send("record", both())
    expect(location(await send("edit", both())).msg).toBe("Those payments are already recorded.")
  })

  it("asks about a payment given a reference but no tick", async () => {
    const { html, why } = await refusal(await send("review", { ...pick([sarah, 3000]), [`r${tom}`]: "TX-TOM" }))
    expect(why).toEqual(["Tom has a reference but isn&#39;t ticked. Tick them, or clear the reference."])
    expect(html).toContain('value="TX-TOM"')
  })

  it("goes back saying which balances changed since, and nothing else", async () => {
    const same = await (await send("edit", { ...both(), ref: "" })).text()
    expect(same).not.toContain("Nothing has been recorded.")
    t.db.raw.prepare("UPDATE commissions SET amount_cents = 5700 WHERE partner_id = ?").run(tom)
    t.db.raw.prepare("UPDATE commissions SET state = 'held' WHERE partner_id = ?").run(sarah)
    expect((await refusal(await send("edit", { ...both(), ref: "" }))).why).toEqual([
      "Sarah&#39;s balance is gone now, so it isn&#39;t listed below. If you have already sent $30.00, record it on their page.",
      "Tom&#39;s balance is $57.00 now, not $50.00. If you have already sent $50.00, record it on their page.",
    ])
  })
})

describe("recording them", () => {
  it("records every one, and emails each partner how they were paid", async () => {
    const to = location(await send("record", { ...both(), [`r${tom}`]: "WISE-77" }))
    expect(to).toEqual({
      path: "/admin/payouts",
      msg: "Recorded 2 payouts, $80.00. The partners were emailed.",
      err: null,
    })
    expect(payouts()).toEqual([
      {
        partner_id: sarah,
        amount_cents: 3000,
        currency: "usd",
        paypal_ref: `Wise March/partner-${sarah}`,
        created_by: "admin@works.example",
      },
      {
        partner_id: tom,
        amount_cents: 5000,
        currency: "usd",
        paypal_ref: "WISE-77",
        created_by: "admin@works.example",
      },
    ])
    expect(all("SELECT DISTINCT state FROM commissions")).toEqual([{ state: "paid" }])
    expect(t.email.sent.map((m) => m.to).sort()).toEqual(["sarah@example.com", "tom@example.com"])
    const toms = t.email.sent.find((m) => m.to === "tom@example.com")!.text
    expect(toms).toContain("We sent you $50.00 for your Example Works partner commissions. The reference is WISE-77.")
    expect(toms).not.toContain("PayPal")
    expect(all("SELECT * FROM payout_emails")).toEqual([])
  })

  it("says PayPal when that is how they were paid", async () => {
    await t.get("/admin/payouts")
    await send("record", { ...pick([sarah, 3000]), paid_with: "paypal", ref: "B1" })
    expect(t.email.sent[0]!.text).toContain(
      `through PayPal, for your Example Works partner commissions. The PayPal reference is B1/partner-${sarah}.`,
    )
    expect(t.email.sent[0]!.text).toContain(`${ORIGIN}/portal/payouts`)
  })

  it("records them once when the button is pressed twice", async () => {
    await send("record", both())
    expect(location(await send("record", both())).msg).toBe("Those payments are already recorded.")
    expect(payouts()).toHaveLength(2)
    expect(t.email.sent).toHaveLength(2)
  })

  it("says so when the other press records them while this one is being checked", async () => {
    // Before each of this press's reads in turn, the first does its work.
    for (let turn = 0; turn < 12; turn++) {
      t.db.raw.exec(
        "UPDATE commissions SET state = 'payable', payout_id = NULL; DELETE FROM payouts; DELETE FROM payout_batches",
      )
      const real = t.db
      let reads = 0
      let other: Response | undefined
      t.env.DB = {
        batch: (s) => real.batch(s),
        prepare: (sql) => {
          const statement = real.prepare(sql)
          const wait = async () => {
            if (reads++ !== turn) return
            t.env.DB = real
            other = await send("record", both())
          }
          const wrap = (s: typeof statement): typeof statement =>
            ({
              bind: (...v) => wrap(s.bind(...v)),
              first: async () => (await wait(), s.first()),
              all: async () => (await wait(), s.all()),
              run: async () => (await wait(), s.run()),
            }) as typeof statement
          // A batch needs its statements as they are.
          return /^\s*(WITH|INSERT|UPDATE)/.test(sql) ? statement : wrap(statement)
        },
      }
      const mine = await send("record", both())
      t.env.DB = real
      // Whichever of the two got there first, neither is told that nothing was recorded.
      for (const press of other ? [mine, other] : [mine])
        expect(location(press).msg, `turn ${turn}`).toMatch(/^(Recorded 2 payouts|Those payments are already recorded)/)
      expect(payouts(), `turn ${turn}`).toHaveLength(2)
    }
  })

  it("leaves alone what a second press finds when both had been checked before either was recorded", async () => {
    const real = t.db
    let first: Response | undefined
    t.env.DB = {
      prepare: (sql) => real.prepare(sql),
      batch: async (statements) => {
        if (!first) {
          t.env.DB = real
          first = await send("record", both())
          // Sarah is owed more by the time the second is written.
          insertCommission(real, { id: "pi_later", partner_id: sarah, state: "payable", amount_cents: 700 })
        }
        return real.batch(statements)
      },
    }
    expect(location(await send("record", both())).msg).toBe("Those payments are already recorded.")
    expect(t.email.sent).toHaveLength(2)
    expect(all("SELECT * FROM payout_emails")).toEqual([])
    expect(all("SELECT state, payout_id FROM commissions WHERE id = 'pi_later'")).toEqual([
      { state: "payable", payout_id: null },
    ])
  })

  it("records nothing under a batch already recorded, though the balances and references would do", async () => {
    await send("record", both())
    for (const id of [sarah, tom])
      insertCommission(t.db, {
        id: `n_${id}`,
        partner_id: id,
        state: "payable",
        amount_cents: id === tom ? 5000 : 3000,
      })
    expect(location(await send("record", { ...both(), ref: "Wise April" })).msg).toBe(
      "Those payments are already recorded.",
    )
    expect(payouts()).toHaveLength(2)
    expect(all("SELECT COUNT(*) AS n FROM commissions WHERE state = 'payable'")).toEqual([{ n: 2 }])
  })

  it("records the same amounts again next month, under another batch", async () => {
    await send("record", both())
    for (const id of [sarah, tom])
      insertCommission(t.db, {
        id: `next_${id}`,
        partner_id: id,
        state: "payable",
        amount_cents: id === tom ? 5000 : 3000,
      })
    const html = await (await send("record", { ...both(), batch: "b2" })).text()
    expect(html).toContain("is already recorded for a payout.")
    expect(location(await send("record", { ...both(), batch: "b2", ref: "Wise April" })).msg).toContain(
      "Recorded 2 payouts",
    )
    expect(payouts()).toHaveLength(4)
  })

  it("reviews first when a form has no batch", async () => {
    expect(await (await send("record", { ...both(), batch: "" })).text()).toContain(
      "<h1>Record 2 payments, $80.00?</h1>",
    )
    expect(payouts()).toEqual([])
  })

  it("gives each review a batch of its own", async () => {
    const batch = async () =>
      /name="batch" value="([0-9a-f-]{36})"/.exec(await (await send("review", both())).text())![1]
    expect(await batch()).not.toBe(await batch())
  })

  it("records them once when both presses arrive together", async () => {
    const answers = await Promise.all([send("record", both()), send("record", both())])
    expect(answers.map((r) => location(r).err)).toEqual([null, null])
    expect(payouts()).toHaveLength(2)
    expect(t.email.sent).toHaveLength(2)
  })
})

describe("refusing them, all or none", () => {
  it("names a balance that changed, unticks it, and keeps the rest", async () => {
    t.db.raw.prepare("UPDATE commissions SET amount_cents = 4000 WHERE partner_id = ?").run(tom)
    for (const step of ["review", "record"]) {
      const { html, why } = await refusal(await send(step, both()))
      expect(why).toEqual([
        "Tom&#39;s balance is $40.00 now, not $50.00. If you have already sent $50.00, record it on their page.",
      ])
      expect(html).toContain(`aria-label="Sarah, $30.00" checked>`)
      expect(html).toContain(`aria-label="Tom, $40.00">`)
    }
  })

  it("says a payout was recorded since the page was opened, and doesn't ask for it again", async () => {
    const page = (await t.get(`${PATH}?currency=usd`)).html
    const seen = /name="seen" value="([^"]+)"/.exec(page)![1]!
    await send("record", { ...both(), [`r${sarah}`]: "FIRST" })
    // More has become payable to Tom.
    insertCommission(t.db, { id: "pi_more", partner_id: tom, state: "payable", amount_cents: 2600 })
    const html = await (await send("review", { ...both(), seen, batch: "", ref: "Again" })).text()
    expect([...html.matchAll(/<li>(.*?)<\/li>/g)].map((m) => m[1])).toEqual([
      "Sarah&#39;s balance is gone now, so it isn&#39;t listed below. Recorded since you opened the page: $30.00 as FIRST.",
      `Tom&#39;s balance is $26.00 now, not $50.00. Recorded since you opened the page: $50.00 as Wise March/partner-${tom}.`,
    ])
    // The review carries it on, for when they are recorded.
    const latest = /name="seen" value="([^"]+)"/.exec(html)![1]!
    expect(latest).not.toBe(seen)
    const review = await (await send("review", { ...pick([tom, 2600]), seen: latest, batch: "", ref: "Again" })).text()
    expect(review).toContain("Record 1 payment, $26.00?")
    expect(review).toContain(`name="seen" value="${latest}"`)
  })

  describe("when a partner has been paid since the page was opened", () => {
    const seenIn = (html: string) => /name="seen" value="(\d+)"/.exec(html)![1]!
    const payTom = (cents: number, ref: string) => send("record", { ...pick([tom, cents]), ref, batch: ref })
    const owe = (cents: number) =>
      insertCommission(t.db, { id: crypto.randomUUID(), partner_id: tom, state: "payable", amount_cents: cents })
    const reasons = (html: string) => [...html.matchAll(/<li>(.*?)<\/li>/g)].map((m) => m[1])

    it.each(["review", "record", "edit"])(
      "doesn't take a new balance of the same amount for the old one: %s",
      async (step) => {
        const seen = seenIn((await t.get(`${PATH}?currency=usd`)).html)
        await payTom(5000, "FIRST")
        owe(5000)
        const html = await (await send(step, { ...both(), seen, batch: "b2" })).text()
        expect(reasons(html)).toEqual([
          `Tom&#39;s balance is a new one of $50.00. Recorded since you opened the page: $50.00 as FIRST/partner-${tom}. Tick it again only if you have sent this as well.`,
        ])
        expect(payouts()).toHaveLength(1)
        expect(html).toContain('aria-label="Sarah, $30.00" checked')
        expect(html).not.toContain('aria-label="Tom, $50.00" checked')
        // Ticked again, it is the new balance that is meant.
        const again = await send("record", { ...both(), seen: seenIn(html), batch: "b3" })
        expect(location(again).msg).toContain("Recorded 2 payouts, $80.00.")
      },
    )

    it.each(["the page's", "no"])("refuses it in the moment it is recorded too, with %s last payout", async (which) => {
      const page = seenIn((await t.get(`${PATH}?currency=usd`)).html)
      const real = t.db
      // Another admin records the payment, and Tom earns the same again, after the check.
      t.env.DB = beforeFirstBatch(real, () => {
        real.raw.exec(
          `INSERT INTO payouts VALUES ('po_x', ${tom}, 5000, 'usd', 'OTHER', '2026-01-01T00:00:00.000Z', 'x');
           UPDATE commissions SET state = 'paid', payout_id = 'po_x' WHERE partner_id = ${tom}`,
        )
        owe(5000)
      })
      const html = await (await send("record", { ...both(), seen: which === "no" ? "" : page })).text()
      expect(reasons(html)).toEqual([
        "Tom&#39;s balance is a new one of $50.00. Recorded since you opened the page: $50.00 as OTHER. Tick it again only if you have sent this as well.",
      ])
      expect(payouts()).toHaveLength(1)
      expect(all("SELECT * FROM payout_batches")).toEqual([])
      expect(t.email.sent).toEqual([])
    })

    it("still takes one paid since in another currency, and a file's payment", async () => {
      const page = seenIn((await t.get(`${PATH}?currency=usd`)).html)
      const paid = (id: string, currency: string) =>
        t.db.raw.exec(`INSERT INTO payouts VALUES ('${id}', ${tom}, 5000, '${currency}', '${id}', '2026-01-01', 'x')`)
      paid("po_eur", "eur")
      expect(location(await send("record", { ...pick([tom, 5000]), seen: page })).msg).toContain("Recorded 1 payout")
      await makeFile(t.env, "usd", [{ id: sarah, email: "sarah@example.com", cents: 3000 }])
      const at = (await openFiles(t.env)).get("usd")!.at
      t.db.raw.exec(`INSERT INTO payouts VALUES ('po_s', ${sarah}, 100, 'usd', 'po_s', '2026-01-01', 'x')`)
      const file = { ...pick([sarah, 3000]), file_at: at, seen: page, batch: "b2" }
      expect(location(await send("record", file)).msg).toContain("Recorded 1 payout")
    })

    it("lists every payout, and says what to do about one that isn't among them", async () => {
      const seen = seenIn((await t.get(`${PATH}?currency=usd`)).html)
      await payTom(5000, "FIRST")
      owe(2600)
      await payTom(2600, "SECOND")
      const since = `Recorded since you opened the page: $50.00 as FIRST/partner-${tom}, $26.00 as SECOND/partner-${tom}.`
      const why = async (cents: number) => reasons(await (await send("review", { ...pick([tom, cents]), seen })).text())
      expect(await why(5000)).toEqual([`Tom&#39;s balance is gone now, so it isn&#39;t listed below. ${since}`])
      expect(await why(4000)).toEqual([
        `Tom&#39;s balance is gone now, so it isn&#39;t listed below. ${since} If you have already sent $40.00, record it on their page.`,
      ])
    })

    it("counts a payout recorded while the page was being put together", async () => {
      const real = t.db
      let done = false
      let last = false
      // Between reading the last payout and the balances.
      t.env.DB = {
        batch: (statements) => real.batch(statements),
        prepare: (sql) => {
          if (last && !done) {
            done = true
            real.raw.exec(
              `INSERT INTO payouts VALUES ('po_x', ${tom}, 5000, 'usd', 'MEANWHILE', '2026-01-01T00:00:00.000Z', 'x')`,
            )
          }
          last ||= sql.includes("MAX(rowid)")
          return real.prepare(sql)
        },
      }
      const { html } = await t.get(`${PATH}?currency=usd`)
      expect(done).toBe(true)
      const again = await (await send("review", { ...both(), seen: seenIn(html) })).text()
      expect(reasons(again)[0]).toContain("$50.00 as MEANWHILE")
    })
  })

  it("notices a balance that changes in the moment it is recorded", async () => {
    t.env.DB = beforeFirstBatch(t.db, () => {
      t.db.raw.prepare("UPDATE commissions SET amount_cents = 4000 WHERE partner_id = ?").run(tom)
    })
    expect((await refusal(await send("record", both()))).why[0]).toContain("$40.00 now, not $50.00")
    expect(t.email.sent).toEqual([])
  })

  it("won't record a balance put in a PayPal file in that same moment, which would pay it again", async () => {
    const real = t.db
    t.env.DB = beforeFirstBatch(real, () => {
      real.raw
        .prepare("INSERT INTO paypal_file_rows VALUES ('usd', ?, 'sarah@example.com', 3000, '2026-01-01', NULL)")
        .run(sarah)
    })
    const { why } = await refusal(await send("record", both()))
    expect(why).toHaveLength(1)
    expect(why[0]).toContain("Sarah&#39;s balance is in the open PayPal file now")
  })

  it("names each one that can't be paid any more, and why", async () => {
    const on = (id: number, sql: string) => t.db.raw.prepare(sql).run(id)
    const ana = partner("Ana", 9000)
    const ben = partner("Ben", 9000)
    await makeFile(t.env, "usd", [{ id: ben, email: "ben@example.com", cents: 9000 }])
    on(sarah, "UPDATE partners SET paypal_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
    on(tom, "UPDATE commissions SET amount_cents = 2000 WHERE partner_id = ?")
    on(ana, "UPDATE commissions SET state = 'held' WHERE partner_id = ?")
    const { why } = await refusal(await send("record", { ...both(), ...pick([ana, 9000], [ben, 9000], [999, 100]) }))
    const already = (cents: string) =>
      `, so it isn&#39;t listed below. If you have already sent ${cents}, record it on their page.`
    expect(why).toEqual([
      `Ana&#39;s balance is gone now${already("$90.00")}`,
      `Ben&#39;s balance is in the open PayPal file now, so it isn&#39;t listed below. If you sent $90.00 with that file, record it with the file. If you sent it separately, record it on their page.`,
      `Sarah&#39;s balance is on hold, as their PayPal email changed${already("$30.00")}`,
      `Tom&#39;s balance is $20.00 now, below the minimum${already("$50.00")}`,
      "There is no partner 999.",
    ])
  })

  it.each([
    ["nothing ticked", () => ({}), "Tick the payments you have made."],
    ["no reference", () => ({ ...both(), ref: " " }), "Give a reference for them all, or one for each payment."],
    ["PayPal without an address", () => ({ ...both(), paid_with: "paypal" }), "Tom has no PayPal email."],
    [
      "one reference for two",
      () => ({ ...both(), [`r${sarah}`]: "W1", [`r${tom}`]: "w1" }),
      "Tom and Sarah have the same reference, W1.",
    ],
    [
      "a long reference",
      () => ({ ...pick([tom, 5000]), [`r${tom}`]: "x".repeat(101) }),
      "The reference for Tom is too long.",
    ],
  ])("asks again for %s", async (_, form, reason) => {
    expect((await refusal(await send("record", form()))).why).toEqual([reason])
  })

  it("names a reference that another payout has", async () => {
    const ana = partner("Ana", 4000)
    await send("record", { ...pick([ana, 4000]), [`r${ana}`]: "Überweisung-1" })
    // As the database does, only A to Z are the same in capitals: Ü isn't ü.
    const form = { ...both(), batch: "b2", [`r${tom}`]: "ÜBERWEISUNG-1" }
    for (const step of ["review", "record"])
      expect(await (await send(step, form)).text()).toContain(
        "The reference for Tom, Überweisung-1, is already recorded for a payout.",
      )
    expect(payouts()).toHaveLength(1)
  })

  it("refuses a form from another site", async () => {
    expect((await t.post(PATH, { ...both(), step: "record" }, "https://evil.example")).status).toBe(403)
    expect(payouts()).toEqual([])
  })
})

describe("the payments of a PayPal file", () => {
  let at: string
  let ana: number
  beforeEach(async () => {
    ana = partner("Ana", 4000)
    await makeFile(t.env, "usd", [
      { id: sarah, email: "sarah@example.com", cents: 3000 },
      { id: ana, email: "ana@example.com", cents: 4000 },
    ])
    at = (await openFiles(t.env)).get("usd")!.at
  })
  const inFile = (form: Record<string, string>) => ({ file_at: at, ref: "BATCH9", ...form })

  it("start ticked, and aren't among the other balances", async () => {
    const { html: page } = await t.get("/admin/payouts")
    expect(page).toContain(
      `href="${PATH}?currency=usd&amp;file=${encodeURIComponent(at)}">Record its payments together</a>`,
    )
    const { html } = await t.get(`${PATH}?currency=usd&file=${encodeURIComponent(at)}`)
    expect(html.match(/ checked>/g)).toHaveLength(2)
    expect(html).not.toContain("Paid with")
    const { html: others } = await t.get(`${PATH}?currency=usd`)
    expect(textRowsAfter(others, "<h1>Record USD payments</h1>").map((r) => r[1])).toEqual(["Tom tom@example.com"])
  })

  it("are recorded as the file has them, and one that failed stays waiting", async () => {
    // Part of Sarah's was refunded after the file went.
    t.db.raw.prepare("UPDATE commissions SET amount_cents = 1000 WHERE partner_id = ?").run(sarah)
    const form = inFile(pick([sarah, 3000]))
    expect(await (await send("review", form)).text()).toContain(
      "the balance is $10.00 now; the difference goes to their next payout",
    )
    expect(location(await send("record", form)).msg).toContain("Recorded 1 payout, $30.00.")
    expect(payouts()).toMatchObject([{ partner_id: sarah, amount_cents: 3000, paypal_ref: `BATCH9/partner-${sarah}` }])
    expect(
      all(`SELECT SUM(amount_cents) AS n FROM commissions WHERE state = 'payable' AND partner_id = ${sarah}`),
    ).toEqual([{ n: -2000 }])
    expect((await openFiles(t.env)).get("usd")!.waiting.map((w) => w.id)).toEqual([ana])
    expect(t.email.sent[0]!.text).toContain("through PayPal, to sarah@example.com, for")
  })

  it("can be a full file of 5,000, each with the longest reference", async () => {
    t.db.raw.exec(`WITH RECURSIVE n (i) AS (SELECT 10001 UNION ALL SELECT i + 1 FROM n WHERE i < 15000)
      INSERT INTO partners (id, name, email, paypal_email, status, created_at)
      SELECT i, 'P' || i, 'p' || i || '@example.com', 'p' || i || '@example.com', 'active', 'x' FROM n`)
    t.db.raw.exec(`INSERT INTO commissions (id, product, partner_id, code, plan, basis_cents, rate_bps, currency,
        earned_cents, amount_cents, paid_at, window_at, payable_at, state, created_at, updated_at)
      SELECT 'pi_' || id, 'harbor', id, 'x', 'x', 10000, 3000, 'gbp', 3000, 3000, 'x', 'x', 'x', 'payable', 'x', 'x'
      FROM partners WHERE id > 10000`)
    const ids = Array.from({ length: 5000 }, (_, i) => 10001 + i)
    await makeFile(
      t.env,
      "gbp",
      ids.map((id) => ({ id, email: `p${id}@example.com`, cents: 3000 })),
    )
    const form = {
      currency: "gbp",
      file_at: (await openFiles(t.env)).get("gbp")!.at,
      ...pick(...ids.map((id): [number, number] => [id, 3000])),
      ...Object.fromEntries(ids.map((id) => [`r${id}`, `${id}${"支".repeat(95)}`])),
    }
    const review = await send("review", { ...form, batch: "" })
    expect(review.status).toBe(200)
    expect(await review.text()).toContain("Record 5000 payments, £150,000.00?")
    expect(location(await send("record", form)).msg).toContain("Recorded 5000 payouts, £150,000.00.")
  }, 30_000)

  it("are recorded though the address was put on hold after it went", async () => {
    t.db.raw
      .prepare("UPDATE partners SET paypal_changed_at = ?, paypal_email = 'new@example.com' WHERE id = ?")
      .run(new Date().toISOString(), ana)
    expect(location(await send("record", inFile(pick([ana, 4000])))).msg).toContain("Recorded 1 payout")
    expect(t.email.sent[0]!.text).toContain("to ana@example.com")
  })

  it("are recorded once, and a finished or forgotten file has none", async () => {
    const form = inFile(pick([sarah, 3000], [ana, 4000]))
    await send("record", form)
    expect(location(await send("record", form)).msg).toBe("Those payments are already recorded.")
    const gone = "That PayPal file has no payments left to record, or was forgotten."
    expect(location(await send("record", { ...form, batch: "b2", ref: "OTHER" })).err).toBe(gone)
    expect(location(await t.call(`${PATH}?currency=usd&file=${encodeURIComponent(at)}`)).err).toBe(gone)
    expect(payouts()).toHaveLength(2)
  })
})

describe("the emails", () => {
  const daily = () => worker.scheduled(null, t.env, { waitUntil() {} })
  /** Enough partners for more than one run. */
  function crowd(n: number) {
    const ids = Array.from({ length: n }, (_, i) => partner(`P${String(i).padStart(2, "0")}`, 3000))
    return pick(...ids.map((id): [number, number] => [id, 3000]))
  }

  it("go 20 at a time, the rest with the daily run", async () => {
    expect(location(await send("record", crowd(23))).msg).toBe(
      "Recorded 23 payouts, $690.00. Some emails to partners haven't gone: see below.",
    )
    expect(t.email.sent).toHaveLength(20)
    expect((await t.get("/admin/payouts")).html).toContain("3 emails telling partners of a payout are waiting.")
    await daily()
    expect(new Set(t.email.sent.map((m) => m.to)).size).toBe(23)
    expect((await t.get("/admin/payouts")).html).not.toContain("telling partners of a payout")
  })

  it.each([1, 7, 1000])("go %i at a time when the config says so, and the page says how many", async (n) => {
    const example = program()
    onTestFinished(() => void configure(example))
    configure({ ...example, emailsPerRun: n })
    await send("record", crowd(30))
    expect(t.email.sent).toHaveLength(Math.min(n, 30))
    const { html } = await t.get("/admin/payouts")
    if (n < 30) expect(html).toContain(`The daily run sends up to ${n}.`)
    await daily()
    expect(t.email.sent).toHaveLength(Math.min(2 * n, 30))
  })

  it("stop after 15 seconds of a press, and go on for 10 minutes of a daily run", async () => {
    const example = program()
    onTestFinished(() => void configure(example))
    configure({ ...example, emailsPerRun: 1000 })
    vi.useFakeTimers({ toFake: ["Date"] })
    onTestFinished(() => void vi.useRealTimers())
    const { send: works } = t.env.EMAIL!
    let each = 4000
    t.env.EMAIL!.send = async (m) => {
      vi.advanceTimersByTime(each)
      return works(m)
    }
    await send("record", crowd(30))
    expect(t.email.sent).toHaveLength(4)
    each = 60_000
    await daily()
    expect(t.email.sent).toHaveLength(14)
    expect(all("SELECT state, COUNT(*) AS n FROM payout_emails GROUP BY state")).toEqual([{ state: "waiting", n: 16 }])
  })

  it("can be sent on without waiting for the daily run", async () => {
    await send("record", crowd(21))
    expect(location(await t.post("/admin/payouts/emails", { step: "send" })).msg).toBe(
      "Done. The partners were emailed.",
    )
    expect(t.email.sent).toHaveLength(21)
  })

  it("name the partners whose email failed, to send again or not", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { send: works } = t.env.EMAIL!
    const refuse = (async (m: { to: string }) => {
      if (m.to === "tom@example.com") throw new Error("bad address")
      return works(m as never)
    }) as typeof works
    t.env.EMAIL!.send = refuse
    expect(location(await send("record", both())).msg).toContain("Some emails to partners haven't gone")
    expect((await t.get("/admin/payouts")).html).toContain("though it may have arrived, for: Tom.")
    // The daily run doesn't try it again by itself.
    await daily()
    expect(t.email.sent).toHaveLength(1)
    t.env.EMAIL!.send = works
    await t.post("/admin/payouts/emails", { step: "retry" })
    expect(t.email.sent.map((m) => m.to)).toEqual(["sarah@example.com", "tom@example.com"])

    t.db.raw.exec("INSERT INTO payout_emails (payout_id, paypal, state) SELECT id, 1, 'failed' FROM payouts LIMIT 1")
    expect(location(await t.post("/admin/payouts/emails", { step: "drop" })).msg).toBe("Those emails won't be sent.")
    expect(all("SELECT * FROM payout_emails")).toEqual([])
  })

  it("keep waiting while the email service refuses everything", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { send: works } = t.env.EMAIL!
    t.env.EMAIL!.send = async () => {
      throw Object.assign(new Error("no"), { code: "E_DAILY_LIMIT_EXCEEDED" })
    }
    await send("record", both())
    expect(all("SELECT DISTINCT state FROM payout_emails")).toEqual([{ state: "waiting" }])
    t.env.EMAIL!.send = works
    await daily()
    expect(t.email.sent).toHaveLength(2)
  })

  it("count towards the weekly word on a service that refuses them, until one goes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const since = () => all("SELECT value FROM settings WHERE name = 'notices_refused_since'")
    const { send: works } = t.env.EMAIL!
    t.env.EMAIL!.send = async () => {
      throw Object.assign(new Error("no"), { code: "E_DAILY_LIMIT_EXCEEDED" })
    }
    await send("record", both())
    expect(since()).toHaveLength(1)
    const inThreeDays = new Date(Date.now() + 3 * 86_400_000).toISOString()
    expect(await longRefusal(t.env, inThreeDays)).toMatchObject({ waiting: 2 })
    t.env.EMAIL!.send = works
    await daily()
    expect(since()).toEqual([])
    expect(await longRefusal(t.env, inThreeDays)).toBeNull()
  })

  it("count towards that word still when a notice is stopped, unless none wait", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const since = () => all("SELECT value FROM settings WHERE name = 'notices_refused_since'")
    t.env.EMAIL!.send = async () => {
      throw Object.assign(new Error("no"), { code: "E_DAILY_LIMIT_EXCEEDED" })
    }
    await send("record", both())
    await stopNotice(t.env, "n1")
    expect(since()).toHaveLength(1)
    t.db.raw.exec("DELETE FROM payout_emails")
    // Another notice that waits counts as well.
    t.db.raw.exec(
      "INSERT INTO notices (id, subject, body, created_at, created_by) VALUES ('n2', 'News', 'Hello', 'x', 'x')",
    )
    t.db.raw.exec("INSERT INTO notice_recipients (notice_id, partner_id) SELECT 'n2', id FROM partners")
    await stopNotice(t.env, "n1")
    expect(since()).toHaveLength(1)
    await stopNotice(t.env, "n2")
    expect(since()).toEqual([])
  })

  it("are taken with all they need in one statement, so a failure strands none", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const real = t.db
    // Everything after the one statement that takes them fails.
    let taken = false
    t.env.DB = {
      batch: (statements) => real.batch(statements),
      prepare: (sql) => {
        if (taken && /^\s*SELECT.*payout_emails/s.test(sql)) throw new Error("D1_ERROR")
        taken ||= sql.includes("SET state = 'sending'")
        return real.prepare(sql)
      },
    }
    await send("record", both()).catch(() => {})
    expect(t.email.sent).toHaveLength(2)
    expect(all("SELECT * FROM payout_emails")).toEqual([])
  })

  it("aren't sent twice after a run is cut off: that one is the owner's to decide", async () => {
    await send("record", both())
    t.db.raw.exec(
      "INSERT INTO payout_emails (payout_id, paypal, state, tried_at) SELECT id, 1, 'sending', '2026-01-01' FROM payouts LIMIT 1",
    )
    await daily()
    expect(t.email.sent).toHaveLength(2)
    expect(all("SELECT state FROM payout_emails")).toEqual([{ state: "failed" }])
  })

  it("aren't kept for later when email isn't set up", async () => {
    t.env = Object.assign(t.env, { EMAIL: undefined }) as Env
    expect(location(await send("record", both())).msg).toBe(
      "Recorded 2 payouts, $80.00. Email isn't set up, so the partners weren't told.",
    )
    expect(all("SELECT * FROM payout_emails")).toEqual([])
  })

  it("take turns with a notice in the daily run, and take every day once it is done", async () => {
    await send("record", crowd(65))
    t.db.raw.exec(
      "INSERT INTO notices (id, subject, body, created_at, created_by) VALUES ('n1', 'News', 'Hello', 'x', 'x')",
    )
    t.db.raw.exec("INSERT INTO notice_recipients (notice_id, partner_id) SELECT 'n1', id FROM partners LIMIT 25")
    vi.useFakeTimers({ toFake: ["Date"] })
    onTestFinished(() => void vi.useRealTimers())
    const news = () => t.email.sent.filter((m) => m.subject === "News").length
    const days: [number, number][] = []
    for (let d = 0; d < 6; d++) {
      // An even day, then the days after it.
      vi.setSystemTime(Date.UTC(2027, 0, 1) + ((Date.UTC(2027, 0, 1) / 86_400_000) % 2) * 86_400_000 + d * 86_400_000)
      const before = [t.email.sent.length, news()] as const
      await daily()
      days.push([t.email.sent.length - before[0] - (news() - before[1]), news() - before[1]])
    }
    expect(days).toEqual([
      [20, 0],
      [0, 20],
      [20, 0],
      [0, 5],
      [5, 0],
      [0, 0],
    ])
  })
})
