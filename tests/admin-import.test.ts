/** Adding many partners from a CSV in the admin. */
import { beforeEach, describe, expect, it } from "vitest"
import { configure, program } from "../src/config"
import { IMPORT_FORM_BYTES, IMPORT_PATH, IMPORT_ROWS } from "../src/admin/import"
import { beforeFirstBatch, location, setupAdmin, textRowsAfter } from "./helpers/admin-harness"

const t = setupAdmin()
const OURS = program()
const all = (sql: string) => t.db.raw.prepare(sql).all() as Record<string, unknown>[]
/** What a review's form carries to say who it showed. */
const reviewed = async (csv: string) =>
  /name="reviewed" value="(\w+)"/.exec(await (await t.post(IMPORT_PATH, { csv })).text())?.[1] ?? ""
/** Sends a step. "add" confirms a review made just before. */
const send = async (csv: string, step = "") =>
  t.post(IMPORT_PATH, { csv, step, reviewed: step === "add" ? await reviewed(csv) : "" })
const names = () => all("SELECT name FROM partners ORDER BY id").map((p) => p.name)
/** Why nothing was added. */
async function refusal(csv: string, step = "add") {
  const before = names()
  const res = await send(csv, step)
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain("Nothing has been added.")
  expect(names()).toEqual(before)
  return [
    ...html.slice(html.indexOf("Nothing has been added."), html.indexOf("</div>")).matchAll(/<li>(.*?)<\/li>/g),
  ].map((m) => m[1]!.replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&#60;/g, "<").replace(/&#62;/g, ">"))
}

const CSV = `name,email,paypal_email,code,rate:harbor,notes
Sarah Lee,Sarah@Example.com,pay@example.com,SARAH,22.5,"Podcast, weekly"
Tom,tom@example.com,,1234,,`

beforeEach(() => {
  configure(OURS)
  return () => void configure(OURS)
})

describe("the form", () => {
  it("is linked from the Partners page, and names the columns for this program's products", async () => {
    expect((await t.get("/admin")).html).toContain(`href="${IMPORT_PATH}"`)
    const { html } = await t.get(IMPORT_PATH)
    for (const id of Object.keys(OURS.products)) expect(html).toContain(`<code>rate:${id}</code>`)
  })

  it("refuses a form from another site", async () => {
    expect((await t.post(IMPORT_PATH, { csv: CSV, step: "add" }, "https://evil.example")).status).toBe(403)
    expect(names()).toEqual([])
  })

  it("takes a longer form than the others do, up to its own limit", async () => {
    const rows = Array.from({ length: 800 }, (_, i) => `Person ${i},p${i}@example.com,code${i},${"x".repeat(50)}`)
    expect((await send(`name,email,code,notes\n${rows.join("\n")}`)).status).toBe(200)
    expect((await send("x".repeat(IMPORT_FORM_BYTES))).status).toBe(413)
  })
})

describe("reviewing", () => {
  it("shows what will be added and saves nothing", async () => {
    const html = await (await send(CSV)).text()
    expect(html).toContain("<h1>Add 2 partners?</h1>")
    const [sarah, tom] = textRowsAfter(html, "Add 2 partners?</h1>")
    expect(sarah).toEqual(["Sarah Lee", "sarah@example.com", "pay@example.com", "SARAH", "22.5%", "Podcast, weekly"])
    expect(tom).toEqual(["Tom", "tom@example.com", "none", "1234", expect.stringMatching(/^program \d+%$/), ""])
    expect(names()).toEqual([])
  })

  it("shows each product's own column, and names them all", async () => {
    const csv = "name,email,code,rate:cadence,rate:harbor\nSarah,s@example.com,sarah,11,22"
    const html = await (await send(csv)).text()
    expect(textRowsAfter(html, "Add 1 partner?</h1>")[0]!.slice(4, 6)).toEqual(["11%", "22%"])
    expect([...html.matchAll(/<th>(.*?)<\/th>/g)].map((m) => m[1])).toEqual([
      "Name",
      "Email",
      "PayPal email",
      "Code",
      `${OURS.products.cadence!.name} rate`,
      `${OURS.products.harbor!.name} rate`,
      "Notes",
    ])
  })

  it("escapes what was pasted", async () => {
    const html = await (await send("name,email,code\n</textarea><b>x</b>,a@example.com,abcd")).text()
    expect(html).not.toContain("<b>x</b>")
  })

  it("goes back with the text as it was", async () => {
    const html = await (await send(CSV, "edit")).text()
    expect(html).toContain("Sarah Lee,Sarah@Example.com")
    expect(html).not.toContain("Nothing has been added.")
  })

  it("warns of codes that are only digits where a checkout's own id could match one", async () => {
    const warning = "Some of these codes are only digits."
    const only = (sale: "one_time" | "subscription", codeIn?: "metadata") =>
      configure({ ...OURS, products: { harbor: { ...OURS.products.harbor!, sale, ...(codeIn && { codeIn }) } } })
    only("one_time")
    expect(await (await send(CSV)).text()).toContain(warning)
    expect(await (await send(CSV.replace("1234", "tom-1"))).text()).not.toContain(warning)
    only("one_time", "metadata")
    expect(await (await send(CSV)).text()).not.toContain(warning)
    only("subscription")
    expect(await (await send(CSV)).text()).not.toContain(warning)
  })
})

describe("adding", () => {
  it("adds active partners with their codes, rates and notes, and emails nobody", async () => {
    const to = location(await send(CSV, "add"))
    expect(to.path).toBe("/admin")
    expect(to.msg).toMatch(/^Added 2 partners\. Nobody has been emailed/)
    expect(all("SELECT id, name, email, paypal_email, status, notes FROM partners ORDER BY id")).toEqual([
      {
        id: 1,
        name: "Sarah Lee",
        email: "sarah@example.com",
        paypal_email: "pay@example.com",
        status: "active",
        notes: "Podcast, weekly",
      },
      { id: 2, name: "Tom", email: "tom@example.com", paypal_email: null, status: "active", notes: null },
    ])
    expect(all("SELECT code, partner_id, disabled_at, campaign FROM codes ORDER BY partner_id")).toEqual([
      { code: "sarah", partner_id: 1, disabled_at: null, campaign: null },
      { code: "1234", partner_id: 2, disabled_at: null, campaign: null },
    ])
    expect(all("SELECT partner_id, product, rate_bps FROM partner_rates")).toEqual([
      { partner_id: 1, product: "harbor", rate_bps: 2250 },
    ])
    expect(all("SELECT approved_at FROM partners").every((p) => p.approved_at)).toBe(true)
    expect(t.email.sent).toEqual([])
  })

  it("adds amounts of their own for a product that pays fixed amounts", async () => {
    configure({
      ...OURS,
      products: {
        harbor: { ...OURS.products.harbor!, terms: { amounts: { usd: 1500, jpy: 2000 }, months: null, holdDays: 60 } },
      },
    } as typeof OURS)
    const csv =
      "name,email,code,amount:harbor:usd,amount:harbor:jpy\nSarah,s@example.com,sarah,12.50,\nTom,t@example.com,tomd,,900"
    expect((await t.get(IMPORT_PATH)).html).toContain(
      "<code>amount:harbor:usd</code>, <code>amount:harbor:jpy</code>: what this partner earns on Harbor, if it isn't the program's amount",
    )
    expect(textRowsAfter(await (await send(csv)).text(), "Add 2").map((r) => r.slice(4, 6))).toEqual([
      ["$12.50", "program ¥2,000"],
      ["program $15.00", "¥900"],
    ])
    await send(csv, "add")
    expect(all("SELECT partner_id, currency, cents FROM partner_amounts ORDER BY partner_id")).toEqual([
      { partner_id: 1, currency: "usd", cents: 1250 },
      { partner_id: 2, currency: "jpy", cents: 900 },
    ])
    expect(await refusal("name,email,code,rate:harbor\nA,a@example.com,abcd,3")).toEqual([
      expect.stringContaining("Use amount:harbor:usd."),
    ])
    expect(await refusal("name,email,code,amount:harbor:eur\nA,a@example.com,abcd,3")).toEqual([
      expect.stringContaining("needs a currency Harbor has an amount for: usd, jpy."),
    ])
    expect(await refusal("name,email,code,amount:harbor:usd\nA,a@example.com,abcd,$3")).toEqual([
      expect.stringContaining("Line 2: Harbor, USD is a plain amount"),
    ])
  })

  it("leaves those already here as they are, so the same file can be sent again", async () => {
    t.partner({ name: "Tom now", email: "tom@example.com", status: "pending", approved_at: null })
    const html = await (await send(CSV)).text()
    expect(textRowsAfter(html, "Already here</h2>")).toEqual([
      ["Tom", "tom@example.com", "has applied", "1234 isn't theirs, so links with it won't credit them"],
    ])
    expect(location(await send(CSV, "add")).msg).toContain("Added 1 partner. 1 already here, left as they were.")
    expect(names()).toEqual(["Tom now", "Sarah Lee"])
    // A second press of the button.
    const again = await (await send(CSV, "add")).text()
    expect(again).toContain("<h1>Nobody to add</h1>")
    expect(textRowsAfter(again, "Already here</h2>").map((r) => r[3])).toEqual([
      "SARAH",
      "1234 isn't theirs, so links with it won't credit them",
    ])
    expect(names()).toEqual(["Tom now", "Sarah Lee"])
  })

  it("adds nobody when someone takes a code or an email as they are added", async () => {
    t.env.DB = beforeFirstBatch(t.db, () => {
      const id = t.partner({ name: "Other", email: "other@example.com" })
      t.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('1234', ?, '2026-01-01')").run(id)
    })
    const html = await (await send(CSV, "add")).text()
    expect(html).toContain("Line 3: the code 1234 is already Other&#39;s (other@example.com).")
    expect(names()).toEqual(["Other"])

    t.env.DB = beforeFirstBatch(t.db, () => void t.partner({ name: "Sarah", email: "sarah@example.com" }))
    const again = await (await send(CSV.replace("1234", "tomd"), "add")).text()
    expect(again).toContain("<h1>Add 1 partner?</h1>")
    expect(names()).toEqual(["Other", "Sarah"])
  })

  it("adds nobody the review didn't show, and asks for another review", async () => {
    const id = t.partner({ name: "Sarah", email: "sarah@example.com" })
    const shown = await reviewed(CSV)
    // Frees the address the review said was already here.
    t.db.raw.prepare("UPDATE partners SET email = 'new@example.com' WHERE id = ?").run(id)
    const html = await (await t.post(IMPORT_PATH, { csv: CSV, step: "add", reviewed: shown })).text()
    expect(html).toContain("has changed since you reviewed it")
    expect(html).toContain("<h1>Add 2 partners?</h1>")
    expect(names()).toEqual(["Sarah"])
  })

  it("adds nothing for a file changed since its review, or never reviewed", async () => {
    const other = await reviewed(CSV.replace("22.5", "12.5"))
    for (const shown of [other, ""]) {
      const res = await t.post(IMPORT_PATH, { csv: CSV, step: "add", reviewed: shown })
      expect(await res.text()).toContain("has changed since you reviewed it")
    }
    expect(names()).toEqual([])
    expect(await (await send(CSV)).text()).not.toContain("has changed since")
  })

  it("doesn't show the same review again for a conflict it can't explain", async () => {
    t.env.DB = beforeFirstBatch(t.db, () =>
      t.db.raw.exec(
        "CREATE TRIGGER no BEFORE INSERT ON partner_rates BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: x'); END",
      ),
    )
    await expect(send(CSV, "add")).rejects.toThrow("UNIQUE constraint failed")
    expect(names()).toEqual([])
  })

  it("shows a partner you disabled as disabled, and doesn't bring them back", async () => {
    t.partner({ name: "Tom", email: "tom@example.com", status: "disabled" })
    expect(textRowsAfter(await (await send(CSV)).text(), "Already here</h2>")[0]![2]).toBe("disabled")
    await send(CSV, "add")
    expect(all("SELECT status FROM partners WHERE name = 'Tom'")).toEqual([{ status: "disabled" }])
  })

  it("doesn't take another database error for someone getting there first", async () => {
    t.env.DB = beforeFirstBatch(t.db, () => t.db.raw.exec("DROP TABLE partner_amounts"))
    await expect(send(CSV, "add")).rejects.toThrow(/partner_amounts/)
    expect(names()).toEqual([])
  })

  it("says the portal will ask them to accept the terms, when there are terms", async () => {
    configure({ ...OURS, agreement: { url: "https://works.example/terms", version: "1" } })
    expect(location(await send(CSV, "add")).msg).toContain("ask them to accept your terms")
  })
})

describe("refusing a file", () => {
  const H = "name,email,code"
  it.each([
    ["", "Paste the column names on the first line"],
    [H, "Paste the column names on the first line"],
    [
      `${H}\n"A,a@example.com,abcd`,
      "Line 2: a cell starts with a quotation mark and doesn't end with one on the same line.",
    ],
    ["name,email\nA,a@example.com", 'There is no "code" column.'],
    [`${H},name\nA,a@example.com,abcd,B`, 'The column "name" is there twice.'],
    [`${H},rate:harbor,rate:harbor:\nA,a@example.com,abcd,1,2`, "The column for Harbor rate is there twice."],
    [`${H},phone\nA,a@example.com,abcd,1`, 'There is no column "phone".'],
    [`${H},rate\nA,a@example.com,abcd,1`, '"rate" names no product. Yours are'],
    [`${H},rate:nope\nA,a@example.com,abcd,1`, '"rate:nope" names no product. Yours are'],
    [`${H},rate:constructor\nA,a@example.com,abcd,1`, "names no product"],
    [`${H},amount:harbor:usd\nA,a@example.com,abcd,1`, "Use rate:harbor."],
    [`${H}\nA,a@example.com,abcd,extra`, "Line 2: it has more cells than there are columns."],
    [`${H}\nA,nope,abcd`, "Line 2: A name (one line"],
    [`${H}\nA,a@example.com,abc`, "Line 2: Codes are 4–64"],
    [`${H}\nA,a@example.com,test-ab12cd34ef`, "kept for test referrals"],
    [`${H},rate:harbor\nA,a@example.com,abcd,101`, "Line 2: Harbor rate is a percentage from 0 to 100"],
    [`${H},notes\nA,a@example.com,abcd,${"x".repeat(2001)}`, "Line 2: the notes are over 2000"],
    [`${H}\nA,a@example.com,abcd\nB,A@example.com,bcde`, "Line 3: the email a@example.com is on line 2 too."],
    [`${H}\nA,a@example.com,abcd\nB,b@example.com,ABCD`, "Line 3: the code abcd is on line 2 too."],
  ])("%j", async (csv, why) => {
    expect(await refusal(csv)).toEqual([expect.stringContaining(why)])
  })

  it("for a code that is or was someone's", async () => {
    const id = t.partner()
    t.db.raw
      .prepare(
        "INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('1234', ?, '2026-01-01', '2026-02-01')",
      )
      .run(id)
    expect(await refusal(CSV.replace("Sarah@", "sarah2@"), "")).toEqual([
      "Line 3: the code 1234 is already Sarah's (sarah@example.com). If that is who this is, take out the line.",
    ])
  })

  it("for too many partners", async () => {
    const rows = Array.from({ length: IMPORT_ROWS + 1 }, (_, i) => `P,p${i}@example.com,code${i}`)
    expect(await refusal(`${H}\n${rows.join("\n")}`)).toEqual([expect.stringContaining("That is 1001 partners.")])
  })

  it("shows the first problems of many", async () => {
    const lines = (n: number) => `${H}\n${"A,nope,abcd1\n".repeat(n)}`
    expect(await refusal(lines(50))).toHaveLength(50)
    expect(await (await send(lines(50))).text()).not.toMatch(/And \d+ more/)
    expect(await refusal(lines(53))).toHaveLength(50)
    expect(await (await send(lines(53))).text()).toContain("And 3 more.")
  })

  it("takes a percent sign, and empty columns at the end", async () => {
    await send(`${H},rate:harbor,,\nA,a@example.com,abcd,30 %,,`, "add")
    expect(all("SELECT rate_bps FROM partner_rates")).toEqual([{ rate_bps: 3000 }])
  })
})
