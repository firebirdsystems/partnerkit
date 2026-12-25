/**
 * Campaigns on real D1: the statements the unit suite runs on Node's SQLite, where D1's own
 * SQLite, its error text and its batches could differ.
 */
import { env } from "cloudflare:test"
import { exports } from "cloudflare:workers"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { archiveCampaign, campaignStats, campaignsOf, makeCampaign } from "../../src/campaigns"
import { configure, program } from "../../src/config"
import { approve } from "../../src/connect"
import type { SessionPartner } from "../../src/partner-data"
import { newToken, sha256Hex } from "../../src/tokens"
import { addPartner, all, insertCommission, isoIn, resetDb, workerEnv } from "./helpers"

const EXAMPLE = program()
let sarah: SessionPartner

beforeEach(async () => {
  await resetDb()
  const id = await addPartner("sarah")
  const stamp = new Date().toISOString()
  await env.DB.prepare("INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES ('s1', ?, ?, ?)")
    .bind(id, stamp, isoIn(1))
    .run()
  sarah = { id, name: "Sarah", email: "sarah@example.com", paypal_email: null, session: "s1" }
})
afterEach(() => void configure(EXAMPLE))

describe("a partner's campaigns on D1", () => {
  it("are made beside the main code, and refused by name or by code when taken", async () => {
    expect(await makeCampaign(workerEnv, sarah, "Spring", "spring")).toEqual({ code: "sarah-spring" })
    // D1's error for the name's index and for the primary key are both read as "taken".
    expect(await makeCampaign(workerEnv, sarah, "SPRING", "other")).toEqual({
      error: 'You already have a campaign called "SPRING". Pick another name.',
    })
    expect(await makeCampaign(workerEnv, sarah, "Another", "spring")).toEqual({
      error: "The code sarah-spring is taken. Choose another ending.",
    })
    const random = await makeCampaign(workerEnv, sarah, "Podcast", "")
    expect(random).toMatchObject({ code: expect.stringMatching(/^campaign-[a-z2-9]{10}$/) })
    expect(await all("SELECT code FROM codes WHERE campaign IS NULL AND disabled_at IS NULL")).toEqual([
      { code: "sarah" },
    ])
    expect((await campaignsOf(workerEnv, sarah.id)).map((c) => c.campaign)).toEqual(["Podcast", "Spring"])
  })

  it("make nothing without a live session", async () => {
    expect(await makeCampaign(workerEnv, { ...sarah, session: "gone" }, "Spring", "spring")).toBeNull()
    expect(await campaignsOf(workerEnv, sarah.id)).toEqual([])
  })

  it("are archived and restored", async () => {
    await makeCampaign(workerEnv, sarah, "Spring", "spring")
    expect(await archiveCampaign(workerEnv, sarah, "sarah-spring", true)).toBe(true)
    expect(await archiveCampaign(workerEnv, sarah, "sarah-spring", true)).toBe(false)
    expect((await campaignsOf(workerEnv, sarah.id))[0].disabled_at).not.toBeNull()
    expect(await archiveCampaign(workerEnv, sarah, "sarah", true)).toBe(false)
    expect(await archiveCampaign(workerEnv, sarah, "sarah-spring", false)).toBe(true)
    expect((await campaignsOf(workerEnv, sarah.id))[0].disabled_at).toBeNull()
  })

  it("have their sales, new customers and clicks added up", async () => {
    configure({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, harbor: { ...EXAMPLE.products.harbor!, countClicks: true } },
    })
    await makeCampaign(workerEnv, sarah, "Spring", "spring")
    await insertCommission({
      id: "pi_1",
      partner_id: sarah.id,
      customer_ref: "c1",
      paid_at: "2026-01-01T00:00:00.000Z",
    })
    await insertCommission({
      id: "pi_2",
      partner_id: sarah.id,
      code: "sarah-spring",
      customer_ref: "c2",
      paid_at: "2026-01-02T00:00:00.000Z",
    })
    await insertCommission({
      id: "pi_3",
      partner_id: sarah.id,
      code: "sarah",
      customer_ref: "c2",
      paid_at: "2026-01-03T00:00:00.000Z",
    })
    await env.DB.prepare(
      "INSERT INTO clicks (day, code, product, n) VALUES ('2026-01-02', 'sarah-spring', 'harbor', 4)",
    ).run()
    const stats = await campaignStats(workerEnv, { partnerId: sarah.id })
    expect(stats.map((s) => [s.campaign, s.clicks, s.converted, ...s.totals])).toEqual([
      // c2 came by the campaign first, so their later sale by the plain link is no new customer.
      [null, 0, 0, { currency: "usd", referrals: 1, sales: 2, revenue: 20000, earned: 6000 }],
      ["Spring", 4, 1, { currency: "usd", referrals: 1, sales: 1, revenue: 10000, earned: 3000 }],
    ])
    const later = await campaignStats(workerEnv, { from: "2026-01-03T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z" })
    expect(later.map((s) => [s.campaign, s.clicks, ...s.totals])).toEqual([
      [null, 0, { currency: "usd", referrals: 0, sales: 1, revenue: 10000, earned: 3000 }],
    ])
  })
})

describe("counting clicks over the service binding", () => {
  it("adds to the day's number, for a product that counts them", async () => {
    configure({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, harbor: { ...EXAMPLE.products.harbor!, countClicks: true } },
    })
    expect(await exports.PartnerLookup.visit("SARAH", "harbor")).toBeUndefined()
    await exports.PartnerLookup.visit("sarah", "harbor")
    await exports.PartnerLookup.visit("sarah", "cadence")
    await exports.PartnerLookup.visit("nobody", "harbor")
    await exports.PartnerLookup.visit({ code: "sarah" }, ["harbor"])
    expect(await all("SELECT code, product, n FROM clicks")).toEqual([{ code: "sarah", product: "harbor", n: 2 }])
  })
})

describe("a grant's scope on D1", () => {
  const SITE = "https://partnerkit.example"
  async function request(grant: string, scope: string) {
    const { token, hash } = await newToken()
    await env.DB.prepare(
      "INSERT INTO grant_requests (token_hash, id_hash, partner_id, site, asked_at, scope) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(hash, grant, sarah.id, SITE, new Date().toISOString(), scope)
      .run()
    return token
  }

  it("is replaced when the partner approves more under the same grant id, or under a new one", async () => {
    configure({ ...EXAMPLE, connect: [SITE] })
    const grant = await sha256Hex("g".repeat(43))
    expect((await approve(workerEnv, await request(grant, "totals"))).status).toBe(200)
    expect(await all("SELECT id_hash, scope FROM grants")).toEqual([{ id_hash: grant, scope: "totals" }])
    // The same row, by its primary key.
    expect((await approve(workerEnv, await request(grant, "campaigns"))).status).toBe(200)
    expect(await all("SELECT id_hash, scope FROM grants")).toEqual([{ id_hash: grant, scope: "campaigns" }])
    // The same row, by partner and site.
    const next = await sha256Hex("h".repeat(43))
    expect((await approve(workerEnv, await request(next, "totals"))).status).toBe(200)
    expect(await all("SELECT id_hash, scope FROM grants")).toEqual([{ id_hash: next, scope: "totals" }])
    expect(await all("SELECT COUNT(*) AS open FROM grant_requests WHERE closed_at IS NULL")).toEqual([{ open: 0 }])
  })
})
