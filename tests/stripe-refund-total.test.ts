import { describe, expect, it, vi } from "vitest"
import { T0 } from "./helpers/stripe-clock"
import { recordPayout, sweep } from "../src/commissions"
import worker from "../src/service"
import { charge, commission, env, evt, hvSession, send, useWebhookHandler } from "./helpers/stripe-handler"

useWebhookHandler()

// A $43.20 Harbor sale earning $12.00. Two $20 refunds: one stood, one failed.
// Stripe's report of the total and the failure carry the same second, so the
// events alone can't say whether the total counts the failed refund.
const REPORT = evt(
  "charge.refunded",
  { id: "ch_1", payment_intent: "pi_hv", amount: 4000, amount_refunded: 2000 },
  T0 + 60,
)
const FAILURE = evt(
  "charge.refund.updated",
  { id: "re_1", charge: "ch_1", amount: 2000, created: T0 + 50, status: "failed" },
  T0 + 60,
)
const sale = () => send("harbor", evt("checkout.session.completed", hvSession()))
const earned = () => commission("pi_hv").amount_cents

/** Stripe's answer for the charge, and the requests made for it. */
function stripeSays(body: object, status = 200) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(body), { status }))
}
const TRUE_TOTAL = { id: "ch_1", amount: 4000, amount_refunded: 2000, payment_intent: "pi_hv" }

describe("a refund report and a failed refund in the same second", () => {
  for (const [name, order] of [
    ["report first", [REPORT, FAILURE]],
    ["failure first", [FAILURE, REPORT]],
  ] as const) {
    it(`reads the charge's total from Stripe (${name})`, async () => {
      env.STRIPE_KEY_HARBOR = "rk_test_1"
      const stripe = stripeSays(TRUE_TOTAL)
      await sale()
      const full = earned()
      for (const e of order) expect((await send("harbor", e)).status).toBe(200)
      expect(stripe).toHaveBeenCalledTimes(1)
      const [url, init] = stripe.mock.calls[0]!
      expect(String(url)).toBe("https://api.stripe.com/v1/charges/ch_1")
      expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer rk_test_1")
      // The standing $20 refund halves the commission.
      expect(earned()).toBe(full / 2)
      expect(charge("ch_1")).toMatchObject({ amount_refunded: 2000 })
      expect(charge("ch_1")!.refunded_at).toBeGreaterThan(T0 + 60)
    })
  }

  it("uses Stripe's total when the report had counted the failed refund", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    stripeSays({ ...TRUE_TOTAL, amount_refunded: 0 })
    await sale()
    const full = earned()
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    expect(earned()).toBe(full)
  })

  it("keeps its guess and says so when the product has no key", async () => {
    const stripe = stripeSays(TRUE_TOTAL)
    await sale()
    const full = earned()
    await send("harbor", REPORT)
    expect((await send("harbor", FAILURE)).status).toBe(200)
    expect(stripe).not.toHaveBeenCalled()
    // The guess: the failed refund was in the total.
    expect(earned()).toBe(full)
    expect(console.warn).toHaveBeenCalledWith(
      "[stripe:harbor] the refund total of ch_1 is a guess: a refund and a failed refund share a second. Set STRIPE_KEY_HARBOR (Charges read) to have it read from Stripe.",
    )
  })

  // A key without Charges read (403), or one for another Stripe account (404).
  // Trying again would get the same answer, so the event is accepted.
  it.each([401, 403, 404])("keeps its guess and says so when Stripe refuses the key with %i", async (status) => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    stripeSays({ error: {} }, status)
    await sale()
    await send("harbor", REPORT)
    expect((await send("harbor", FAILURE)).status).toBe(200)
    expect(console.error).toHaveBeenCalledWith(
      `[stripe:harbor] the refund total of ch_1 is a guess: a refund and a failed refund share a second, and STRIPE_KEY_HARBOR can't read the charge (Stripe returned ${status})`,
    )
    // Accepted, so a redelivery is a duplicate and Stripe isn't asked again.
    await send("harbor", FAILURE)
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  })

  it.each([429, 503])("asks for the event again when Stripe answers %i", async (status) => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    await sale()
    await send("harbor", REPORT)
    stripeSays({}, status)
    expect((await send("harbor", FAILURE)).status).toBe(500)
  })

  it("asks for the event again when Stripe can't be reached or sends no total", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    await sale()
    await send("harbor", REPORT)
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("timed out"))
    expect((await send("harbor", FAILURE)).status).toBe(500)
    vi.mocked(globalThis.fetch).mockRestore()
    stripeSays({ id: "ch_1", amount: 4000 })
    expect((await send("harbor", FAILURE)).status).toBe(500)
  })

  it("asks for the event again when Stripe sends a total but no amount to compare it to", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    stripeSays({ ...TRUE_TOTAL, amount: undefined })
    await sale()
    await send("harbor", REPORT)
    expect((await send("harbor", FAILURE)).status).toBe(500)
    expect(charge("ch_1")).toMatchObject({ amount: 4000, refunded_at: T0 + 60 })
  })

  it("asks for a refund report again too, then settles on the redelivery", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    await sale()
    const full = earned()
    await send("harbor", FAILURE)
    stripeSays({}, 500)
    expect((await send("harbor", REPORT)).status).toBe(500)
    vi.mocked(globalThis.fetch).mockRestore()
    stripeSays(TRUE_TOTAL)
    expect((await send("harbor", REPORT)).status).toBe(200)
    expect(earned()).toBe(full / 2)
  })

  it("asks even when the failed refunds together are too large to all be in the total", async () => {
    // $10 and $30 refunds failed; the report of $20 counted only the $10 one.
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    const stripe = stripeSays({ ...TRUE_TOTAL, amount_refunded: 1000 })
    await sale()
    const full = earned()
    const failed = (id: string, amount: number) => ({
      ...FAILURE,
      id: `evt_${id}`,
      data: { object: { ...FAILURE.data.object, id, amount } },
    })
    await send("harbor", failed("re_a", 1000))
    await send("harbor", failed("re_b", 3000))
    await send("harbor", REPORT)
    expect(stripe).toHaveBeenCalledTimes(1)
    expect(earned()).toBe((full * 3) / 4)
  })

  it("keeps a newer report that arrives while Stripe is being asked", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    await sale()
    const full = earned()
    await send("harbor", REPORT)
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      // Stripe answers with the total as it was. A third refund is reported
      // before the answer comes back, over a second later.
      const now = Math.floor(Date.now() / 1000)
      await send("harbor", evt("charge.refunded", { ...REPORT.data.object, amount_refunded: 3000 }, now))
      await new Promise((done) => setTimeout(done, 1100))
      return new Response(JSON.stringify(TRUE_TOTAL))
    })
    await send("harbor", FAILURE)
    expect(charge("ch_1")).toMatchObject({ amount_refunded: 3000 })
    expect(earned()).toBe(full / 4)
  })

  it("dates Stripe's answer when it was asked for, after the shared second is over", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    await sale()
    // The events carry the current second, so the handler has to wait it out.
    const second = Math.floor(Date.now() / 1000)
    const stripe = stripeSays(TRUE_TOTAL)
    await send("harbor", { ...REPORT, created: second })
    await send("harbor", { ...FAILURE, created: second })
    expect(stripe).toHaveBeenCalledTimes(1)
    expect(charge("ch_1")!.refunded_at).toBeGreaterThan(second)
    expect(earned()).toBe(commission("pi_hv").earned_cents / 2)
  })

  it("leaves a charge with no sale alone", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    const stripe = stripeSays(TRUE_TOTAL)
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    expect(stripe).not.toHaveBeenCalled()
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining("is a guess"))
  })

  it("takes a later report from Stripe over the total it read", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    stripeSays(TRUE_TOTAL)
    await sale()
    const full = earned()
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    const later = Math.floor(Date.now() / 1000) + 5
    await send("harbor", evt("charge.refunded", { ...REPORT.data.object, amount_refunded: 3000 }, later))
    expect(earned()).toBe(full / 4)
  })

  it("asks for the event again when Stripe can't answer", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    await sale()
    await send("harbor", REPORT)
    stripeSays({}, 500)
    expect((await send("harbor", { ...FAILURE, id: "evt_retry" })).status).toBe(500)
    vi.mocked(globalThis.fetch).mockRestore()
    const stripe = stripeSays(TRUE_TOTAL)
    expect((await send("harbor", { ...FAILURE, id: "evt_retry" })).status).toBe(200)
    expect(stripe).toHaveBeenCalledTimes(1)
  })
})

describe("a failed refund at another time than the report", () => {
  it("doesn't ask Stripe", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    const stripe = stripeSays(TRUE_TOTAL)
    await sale()
    const full = earned()
    await send("harbor", { ...REPORT, data: { object: { ...REPORT.data.object, amount_refunded: 4000 } } })
    await send("harbor", { ...FAILURE, created: T0 + 90 })
    expect(stripe).not.toHaveBeenCalled()
    expect(earned()).toBe(full / 2)
  })
})

const daily = () => worker.scheduled({}, env, { waitUntil() {} })
const payout = (ref = "PP-1") => recordPayout(env, commission("pi_hv").partner_id, "usd", ref, "a@x")

// The same sale ten times over ($120.00 earned), so its half clears the payout minimum.
describe("while a refund total is a guess", () => {
  const BIG = { id: "ch_1", payment_intent: "pi_hv", amount: 40000 }
  const REPORT = evt("charge.refunded", { ...BIG, amount_refunded: 20000 }, T0 + 60)
  const FAILURE = evt(
    "charge.refund.updated",
    { id: "re_1", charge: "ch_1", amount: 20000, created: T0 + 50, status: "failed" },
    T0 + 60,
  )
  const TRUE_TOTAL = { ...BIG, amount_refunded: 20000 }
  const sale = () =>
    send(
      "harbor",
      evt("checkout.session.completed", hvSession({ amount_total: 43200, total_details: { amount_tax: 3200 } })),
    )

  it("pays the commission out when nothing is unclear", async () => {
    await sale()
    await daily()
    expect(await payout()).toMatchObject({ ok: true, amountCents: 12000 })
  })

  it("keeps the commission held past its hold, and out of a payout", async () => {
    await sale()
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    await daily()
    expect(commission("pi_hv").state).toBe("held")
    expect(await payout()).toMatchObject({ ok: false })
  })

  it("keeps it held when Stripe can't be read", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    stripeSays({}, 403)
    await sale()
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    stripeSays({}, 500)
    await daily()
    expect(commission("pi_hv").state).toBe("held")
    expect(await payout()).toMatchObject({ ok: false })
  })

  it("takes a payable commission back to held", async () => {
    await sale()
    await sweep(env)
    expect(commission("pi_hv").state).toBe("payable")
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    expect(commission("pi_hv").state).toBe("held")
    expect(await payout()).toMatchObject({ ok: false })
  })

  it("holds a sale that arrives after the refund events", async () => {
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    await sale()
    await daily()
    expect(commission("pi_hv").state).toBe("held")
  })

  it("holds what is given back on a paid commission, and leaves the clawback payable", async () => {
    await sale()
    await sweep(env)
    expect(await payout()).toMatchObject({ ok: true })
    await send("harbor", evt("charge.refunded", { ...BIG, amount_refunded: 40000 }, T0 + 30))
    expect(commission("pi_hv:adj:1")).toMatchObject({ state: "payable", amount_cents: -12000 })
    // Half comes back with the smaller total, and the rest on the guess that it counts the failed $200.
    await send("harbor", REPORT)
    expect(commission("pi_hv:adj:2")).toMatchObject({ state: "payable", amount_cents: 6000 })
    await send("harbor", FAILURE)
    expect(commission("pi_hv:adj:1").state).toBe("payable")
    expect(commission("pi_hv:adj:2").state).toBe("held")
    expect(commission("pi_hv:adj:3")).toMatchObject({ state: "held", amount_cents: 6000 })
    await daily()
    expect(commission("pi_hv:adj:2").state).toBe("held")
    expect(commission("pi_hv:adj:3").state).toBe("held")
  })

  it("makes the commission payable in the run that reads Stripe's total", async () => {
    await sale()
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    stripeSays(TRUE_TOTAL)
    await daily()
    expect(await payout()).toMatchObject({ ok: true, amountCents: 6000 })
  })

  it("leaves other charges' commissions to the sweep", async () => {
    await sale()
    await send("harbor", evt("checkout.session.completed", hvSession({ id: "cs_2", payment_intent: "pi_2" })))
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    await daily()
    expect(commission("pi_2").state).toBe("payable")
  })
})

describe("the daily run", () => {
  it("gets to every charge when the first batch can't be read", async () => {
    // 51 unclear charges, one more than a run asks about. Stripe answers only for the last.
    const ids = Array.from({ length: 51 }, (_, i) => String(i).padStart(2, "0"))
    for (const i of ids) {
      await send("harbor", evt("checkout.session.completed", hvSession({ id: `cs_${i}`, payment_intent: `pi_${i}` })))
      const c = { id: `ch_${i}`, payment_intent: `pi_${i}`, amount: 4000, amount_refunded: 2000 }
      await send("harbor", evt("charge.refunded", c, T0 + 60))
      const failed = { id: `re_${i}`, charge: `ch_${i}`, amount: 2000, created: T0 + 50, status: "failed" }
      await send("harbor", evt("charge.refund.updated", failed, T0 + 60))
    }
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    const stripe = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) =>
        String(url).endsWith("/ch_50")
          ? new Response(JSON.stringify({ id: "ch_50", amount: 4000, amount_refunded: 2000, payment_intent: "pi_50" }))
          : new Response("{}", { status: 500 }),
      )
    await daily()
    expect(stripe).toHaveBeenCalledTimes(50)
    expect(commission("pi_50").state).toBe("held")
    await daily()
    expect(commission("pi_50")).toMatchObject({ state: "payable", amount_cents: 600 })
    // The run after starts again with the ones asked longest ago.
    stripe.mockClear()
    await daily()
    expect(stripe).toHaveBeenCalledTimes(50)
  })

  it("reads a total left as a guess once the product has a key", async () => {
    await sale()
    const full = earned()
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    expect(earned()).toBe(full)
    const stripe = stripeSays(TRUE_TOTAL)
    await daily()
    expect(stripe).not.toHaveBeenCalled()
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    await daily()
    expect(earned()).toBe(full / 2)
    // Settled, so the next run has nothing to ask.
    await daily()
    expect(stripe).toHaveBeenCalledTimes(1)
  })

  it("reads a total whose sale arrived after the refund events", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    const stripe = stripeSays(TRUE_TOTAL)
    await send("harbor", REPORT)
    await send("harbor", FAILURE)
    await sale()
    expect(stripe).not.toHaveBeenCalled()
    await daily()
    expect(stripe).toHaveBeenCalledTimes(1)
    expect(commission("pi_hv").amount_cents).toBe(commission("pi_hv").earned_cents / 2)
  })

  it("still runs the sweep when Stripe can't answer", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_1"
    await sale()
    await send("harbor", REPORT)
    stripeSays({}, 403)
    await send("harbor", FAILURE)
    stripeSays({}, 500)
    await expect(daily()).resolves.toBeUndefined()
    expect(console.error).toHaveBeenCalledWith(
      "[stripe:harbor] reading charge ch_1 failed:",
      "Stripe returned 500 for charge ch_1",
    )
  })
})
