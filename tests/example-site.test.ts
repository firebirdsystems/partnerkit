/** Runs examples/product-site/worker.ts, which adopters copy, against the real partner lookup. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import site from "../examples/product-site/worker"
import { lookupPartner } from "../src/lookup"
import { createD1 } from "./helpers/d1"
import { addPartner } from "./helpers/ledger"

const ORIGIN = "https://cadence.example"
let env: Parameters<typeof site.fetch>[1]
let stripe: MockInstance<typeof fetch>

beforeEach(() => {
  const db = createD1()
  addPartner(db, "sarah")
  env = {
    PARTNERS: { partner: (code) => lookupPartner({ DB: db }, code), visit: vi.fn(async () => {}) },
    STRIPE_SECRET_KEY: "sk_1",
    PRICE_ID: "price_1",
  }
  stripe = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ url: "https://checkout.stripe.com/c/1" }))
})
afterEach(() => vi.restoreAllMocks())

/** Waits for what the site left running after its response, as the runtime does. */
async function fetchAll(req: Request) {
  const pending: Promise<unknown>[] = []
  const res = await site.fetch(req, env, { waitUntil: (p) => void pending.push(p) })
  await Promise.all(pending)
  return res
}
const visit = (path: string, cookie = "") => fetchAll(new Request(ORIGIN + path, { headers: { Cookie: cookie } }))
const buy = (cookie = "") =>
  fetchAll(new Request(`${ORIGIN}/checkout`, { method: "POST", headers: { Cookie: cookie } }))
const sent = () => Object.fromEntries(stripe.mock.calls[0]![1]!.body as URLSearchParams)

describe("the example product site", () => {
  it("carries a partner's code from the link to the subscription's metadata", async () => {
    const page = await visit("/?ref=SARAH")
    expect(await page.text()).toContain("Pricing")
    const cookie = page.headers.get("Set-Cookie")!.split(";")[0]
    const res = await buy(cookie)
    expect([res.status, res.headers.get("Location")]).toEqual([303, "https://checkout.stripe.com/c/1"])
    const [url, init] = stripe.mock.calls[0]!
    expect(url).toBe("https://api.stripe.com/v1/checkout/sessions")
    expect(init).toMatchObject({ method: "POST", headers: { Authorization: "Bearer sk_1" } })
    // Where the service's invoice handler reads the code.
    expect(sent()).toMatchObject({
      mode: "subscription",
      "line_items[0][price]": "price_1",
      "line_items[0][quantity]": "1",
      "subscription_data[metadata][referral_code]": "sarah",
      success_url: `${ORIGIN}/welcome`,
      cancel_url: `${ORIGIN}/pricing`,
    })
  })

  it("sets no cookie for a code that is no partner's", async () => {
    expect((await visit("/?ref=nobody")).headers.get("Set-Cookie")).toBeNull()
    expect((await visit("/")).headers.get("Set-Cookie")).toBeNull()
  })

  it("reports an arrival by a partner's link once, and not a reload or a stranger's code", async () => {
    const page = await visit("/?ref=SARAH")
    expect(env.PARTNERS.visit).toHaveBeenCalledExactlyOnceWith("sarah", "notes")
    await visit("/?ref=sarah", page.headers.get("Set-Cookie")!.split(";")[0])
    await visit("/pricing", "ref=sarah")
    await visit("/?ref=nobody")
    await buy("ref=sarah")
    expect(env.PARTNERS.visit).toHaveBeenCalledTimes(1)
  })

  it("sells without a referral too", async () => {
    expect((await buy()).status).toBe(303)
    expect(JSON.stringify(sent())).not.toContain("referral")
  })

  it("starts a checkout only for a POST to /checkout", async () => {
    expect((await visit("/checkout")).headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect((await fetchAll(new Request(`${ORIGIN}/contact`, { method: "POST" }))).status).toBe(200)
    expect(stripe).not.toHaveBeenCalled()
  })

  it("says so when Stripe refuses the checkout", async () => {
    stripe.mockImplementation(async () => new Response("{}", { status: 400 }))
    expect((await buy()).status).toBe(502)
  })
})
