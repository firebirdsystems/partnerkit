import { beforeEach, describe, expect, it } from "vitest"
import { insertCommission } from "./helpers/fixtures"
import { harness, location, type Harness } from "./helpers/portal-harness"

let h: Harness
let made: number
beforeEach(() => {
  h = harness()
  made = 0
})

/** Creates a feed token from the account page's form, as a browser would. */
async function feedToken(cookie: string, label = `token ${++made}`): Promise<string> {
  const html = await (await h.post("/portal/feed-token", { label }, { cookie })).text()
  return /id="feed-token" class="token" readonly value="([A-Za-z0-9_-]{43})"/.exec(html)![1]
}
const feed = (path: string, token: string) => h.call(path, { headers: { Authorization: `Bearer ${token}` } })
const json = async (path: string, token: string) => (await feed(path, token)).json() as Promise<any>

describe("feed tokens", () => {
  it("refuses a request without a token", async () => {
    h.addPartner()
    expect((await h.call("/feed/v1/summary")).status).toBe(401)
  })

  it("shows a token only when it is made", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    const token = await feedToken(cookie)
    expect(await (await h.call("/portal/account", { cookie })).text()).not.toContain(token)
  })

  it("stops a token revoked on the account page, leaving the partner's others", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    const first = await feedToken(cookie, "Script")
    const second = await feedToken(cookie, "Dashboard")
    expect((await feed("/feed/v1/summary", first)).status).toBe(200)
    expect((await feed("/feed/v1/summary", second)).status).toBe(200)
    const page = await (await h.call("/portal/account", { cookie })).text()
    const ref = /<td>Script<\/td>[\s\S]*?name="ref" value="([0-9a-f]{16})"/.exec(page)![1]
    await h.post("/portal/feed-token/revoke", { ref }, { cookie })
    expect((await feed("/feed/v1/summary", first)).status).toBe(401)
    expect((await feed("/feed/v1/summary", second)).status).toBe(200)
  })

  it("lets a token revoke itself", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    const token = await feedToken(cookie)
    const gone = await h.call("/feed/v1/token", { method: "DELETE", headers: { Authorization: `Bearer ${token}` } })
    expect(gone.status).toBe(200)
    expect(await gone.json()).toEqual({ revoked: true })
    expect((await feed("/feed/v1/summary", token)).status).toBe(401)
    expect(await (await h.call("/portal/account", { cookie })).text()).toContain("No token yet.")
  })

  const notices = () => h.email.sent.filter((m) => m.subject === "Your partner account details changed")

  it("emails the partner about a new token without repeating its name", async () => {
    h.addPartner()
    await feedToken(await h.signIn(), "Dash <board>")
    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toMatchObject({ to: "sarah@example.com", replyTo: "admin@works.example" })
    expect(notices()[0]!.text).toContain(
      "- A feed token was made. It can read your earnings until you revoke it on the portal's Account page, where your tokens are listed.",
    )
    // The name is free text from the form, so it stays out of mail sent in the program's name.
    expect(notices()[0]!.text).not.toContain("Dash")
  })

  it("sends no email for a token that wasn't made", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    await feedToken(cookie, "Dash <board>")
    await h.post("/portal/feed-token", { label: "Dash <board>" }, { cookie })
    await h.post("/portal/feed-token", { label: "" }, { cookie })
    expect(notices()).toHaveLength(1)
  })

  it("keeps the first token working when its form is sent again", async () => {
    h.addPartner()
    const cookie = await h.signIn()
    const first = await feedToken(cookie, "Script")
    // A reload of the page showing the token resends that form.
    const resent = await h.post("/portal/feed-token", { label: "Script" }, { cookie })
    expect(location(resent)).toContain("no new one was created")
    expect((await feed("/feed/v1/summary", first)).status).toBe(200)
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM feed_tokens").get()).toEqual({ n: 1 })
  })
})

describe("rate limits", () => {
  /** A limiter that allows each key one request. */
  function allowOnePerKey() {
    const counts = new Map<string, number>()
    h.env.FEED_LIMITER = {
      limit: async ({ key }) => {
        counts.set(key, (counts.get(key) ?? 0) + 1)
        return { success: counts.get(key)! <= 1 }
      },
    }
  }

  it("limits each token on its own budget, even from one IP", async () => {
    allowOnePerKey()
    h.addPartner()
    h.addPartner({ email: "other@example.com", code: "other" })
    const a = await feedToken(await h.signIn())
    const b = await feedToken(await h.signIn("other@example.com"))
    expect((await feed("/feed/v1/summary", a)).status).toBe(200)
    expect((await feed("/feed/v1/summary", b)).status).toBe(200)
    expect((await feed("/feed/v1/summary", a)).status).toBe(429)
  })

  it("limits bad tokens by IP", async () => {
    allowOnePerKey()
    h.addPartner()
    const good = await feedToken(await h.signIn())
    // Requests with a good token don't use up the IP's budget for bad ones.
    expect((await feed("/feed/v1/summary", good)).status).toBe(200)
    expect((await feed("/feed/v1/summary", "x".repeat(43))).status).toBe(401)
    expect((await feed("/feed/v1/summary", "y".repeat(43))).status).toBe(429)
  })
})

describe("feed data", () => {
  it("summarizes per product with the partner's terms", async () => {
    const id = h.addPartner()
    insertCommission(h.db, { id: "pi_1", partner_id: id, customer_ref: "cus_1", state: "payable" })
    const token = await feedToken(await h.signIn())
    const body = (await (await feed("/feed/v1/summary", token)).json()) as any
    const hv = body.products.find((p: any) => p.product === "harbor")
    expect(hv).toMatchObject({
      terms: { rate_bps: 3000, months: null, hold_days: 60 },
      currency: "usd",
      payable: 3000,
      lifetime: { referrals: 1, paid_sales: 1, earned: 3000, paid_out: 0 },
    })
    expect(body.products.find((p: any) => p.product === "cadence")).toMatchObject({
      terms: { rate_bps: 2000, months: 12 },
      held: 0,
    })
  })

  /** Five commissions, one a month from January to May 2026; returns a token to read them. */
  async function fiveMonths(): Promise<string> {
    const id = h.addPartner()
    for (let i = 1; i <= 5; i++) {
      insertCommission(h.db, {
        id: `pi_${i}`,
        partner_id: id,
        paid_at: `2026-0${i}-01T00:00:00.000Z`,
        updated_at: `2026-0${i}-01T00:00:00.000Z`,
      })
    }
    return feedToken(await h.signIn())
  }
  const months = (rows: any[]) => rows.map((r) => r.paid_at.slice(0, 7))

  it("pages commissions newest first with a cursor", async () => {
    const token = await fiveMonths()
    const one = await json("/feed/v1/commissions?limit=2", token)
    expect(months(one.data)).toEqual(["2026-05", "2026-04"])
    const two = await json(`/feed/v1/commissions?limit=2&cursor=${one.next_cursor}`, token)
    const three = await json(`/feed/v1/commissions?limit=2&cursor=${two.next_cursor}`, token)
    expect(months([...two.data, ...three.data])).toEqual(["2026-03", "2026-02", "2026-01"])
    expect(three.next_cursor).toBeNull()
  })

  it("gives each commission its public fields, with no Stripe id", async () => {
    const one = await json("/feed/v1/commissions?limit=2", await fiveMonths())
    expect(Object.keys(one.data[0]).sort()).toEqual([
      "amount_cents",
      "currency",
      "id",
      "paid_at",
      "payable_at",
      "payout_id",
      "plan",
      "product",
      "reversed_reason",
      "state",
      "updated_at",
    ])
    expect(JSON.stringify(one)).not.toContain("pi_")
  })

  it("returns only the rows changed at or after since", async () => {
    const token = await fiveMonths()
    const since = await json("/feed/v1/commissions?since=2026-03-15T00:00:00Z", token)
    expect(since.data).toHaveLength(2)
    // Nothing has changed after the server's own generated_at.
    const { generated_at } = await json("/feed/v1/commissions?limit=2", token)
    const next = await json(`/feed/v1/commissions?since=${generated_at}`, token)
    expect(next.data).toHaveLength(0)
    // A row changed in the same millisecond as generated_at still comes back.
    h.db.raw.prepare("UPDATE commissions SET updated_at = ? WHERE id = 'pi_1'").run(generated_at)
    const same = await json(`/feed/v1/commissions?since=${generated_at}`, token)
    expect(same.data).toHaveLength(1)
  })

  it("rejects a bad limit or cursor", async () => {
    const token = await fiveMonths()
    expect((await feed("/feed/v1/commissions?limit=0", token)).status).toBe(400)
    expect((await feed("/feed/v1/commissions?cursor=junk", token)).status).toBe(400)
  })

  it("sets next_since five minutes back to catch writes still committing", async () => {
    const id = h.addPartner()
    const token = await feedToken(await h.signIn())
    const pull = (await (await feed("/feed/v1/commissions", token)).json()) as any
    expect(Date.parse(pull.generated_at) - Date.parse(pull.next_since)).toBe(5 * 60_000)
    // A webhook stamped its row a second before the pull but committed after it.
    insertCommission(h.db, {
      id: "pi_late",
      partner_id: id,
      updated_at: new Date(Date.parse(pull.generated_at) - 1000).toISOString(),
    })
    const next = (await (await feed(`/feed/v1/commissions?since=${pull.next_since}`, token)).json()) as any
    expect(next.data).toHaveLength(1)
  })
})
