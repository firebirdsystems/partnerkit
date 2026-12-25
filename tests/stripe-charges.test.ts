import { beforeEach, describe, expect, it, vi } from "vitest"
import { settleRefundTotals } from "../src/stripe/charges"
import { allRows, postRaw, rowById } from "./helpers/ledger"
import { T0 } from "./helpers/stripe-clock"
import {
  SECRETS,
  cbInvoice,
  charge,
  commission,
  db,
  env,
  evt,
  hvSession,
  send,
  useWebhookHandler,
} from "./helpers/stripe-handler"

useWebhookHandler()

describe("charge.refunded", () => {
  it("stores the refund total of a charge with an expanded payment intent", async () => {
    const r = await send(
      "harbor",
      evt(
        "charge.refunded",
        { id: "ch_1", payment_intent: { id: "pi_x" }, amount: 4320, amount_refunded: 1000 },
        T0 + 5,
      ),
    )
    expect(r.body.outcome).toBe("charge updated")
    expect(charge("ch_1")).toMatchObject({
      payment_intent: "pi_x",
      amount: 4320,
      amount_refunded: 1000,
      refunded_at: T0 + 5,
    })
  })

  it("ignores a charge missing its id, amount or refund total", async () => {
    for (const object of [
      { amount: 100, amount_refunded: 0 },
      { id: "", amount: 100, amount_refunded: 0 },
      { id: "ch_1", amount_refunded: 0 },
      { id: "ch_1", amount: "100", amount_refunded: 0 },
      { id: "ch_1", amount: 100 },
      { id: "ch_1", amount: 100, amount_refunded: Number.NaN },
    ]) {
      expect((await send("harbor", evt("charge.refunded", object))).body.outcome).toBe("ignored")
    }
    expect(allRows(db, "charges")).toHaveLength(0)
  })

  it("ignores amounts that aren't finite numbers", async () => {
    const payload = (amount: string, refunded: string) =>
      `{"id":"evt_inf_${amount}_${refunded}","type":"charge.refunded","created":${T0},"livemode":true,` +
      `"data":{"object":{"id":"ch_1","amount":${amount},"amount_refunded":${refunded}}}}`
    for (const [a, r] of [
      ["1e999", "0"],
      ["100", "-1e999"],
    ]) {
      const res = await postRaw(env, "harbor", payload(a, r), { secret: SECRETS.harbor })
      expect(res.body.outcome).toBe("ignored")
    }
    expect(allRows(db, "charges")).toHaveLength(0)
  })

  it("accepts a zero amount and a zero refund", async () => {
    expect(
      (await send("harbor", evt("charge.refunded", { id: "ch_0", amount: 0, amount_refunded: 0 }))).body.outcome,
    ).toBe("charge updated")
  })
})

describe.each(["charge.refund.updated", "refund.updated", "refund.failed"])("%s", (type) => {
  const refund = (over: Record<string, unknown> = {}) => ({
    id: "re_1",
    charge: "ch_1",
    amount: 500,
    created: T0,
    status: "failed",
    ...over,
  })

  it("records a failed or cancelled refund", async () => {
    expect((await send("harbor", evt(type, refund(), T0 + 60))).body.outcome).toBe("charge updated")
    expect(rowById(db, "re_1", "refund_failures")).toMatchObject({
      charge_id: "ch_1",
      amount: 500,
      created: T0,
      failed_at: T0 + 60,
    })
    const r = await send("harbor", evt(type, refund({ id: "re_2", status: "canceled", charge: { id: "ch_2" } })))
    expect(r.body.outcome).toBe("charge updated")
    expect(rowById(db, "re_2", "refund_failures")).toMatchObject({ charge_id: "ch_2" })
  })

  it("ignores a refund that hasn't failed", async () => {
    for (const object of [
      refund({ status: "succeeded" }),
      refund({ status: "pending" }),
      refund({ status: undefined }),
    ]) {
      expect((await send("harbor", evt(type, object))).body.outcome).toBe("ignored")
    }
    expect(allRows(db, "refund_failures")).toHaveLength(0)
  })

  it("ignores a failed refund missing its id, charge, amount or created time", async () => {
    for (const object of [
      refund({ id: undefined }),
      refund({ charge: null }),
      refund({ amount: undefined }),
      refund({ created: undefined }),
    ]) {
      expect((await send("harbor", evt(type, object))).body.outcome).toBe("ignored")
    }
    expect(allRows(db, "refund_failures")).toHaveLength(0)
  })
})

describe("disputes", () => {
  const dispute = (over: Record<string, unknown> = {}) => ({
    id: "dp_1",
    charge: "ch_1",
    payment_intent: "pi_hv",
    amount: 4320,
    status: "needs_response",
    ...over,
  })

  it("stores the dispute status from created, updated and closed events", async () => {
    await send("harbor", evt("charge.dispute.created", dispute(), T0))
    expect(charge("ch_1")).toMatchObject({
      payment_intent: "pi_hv",
      amount: null,
    })
    const stored = () => rowById(db, "dp_1", "disputes")
    expect(stored()).toMatchObject({ charge_id: "ch_1", amount: 4320, status: "needs_response", status_at: T0 })
    await send("harbor", evt("charge.dispute.updated", dispute({ status: "under_review" }), T0 + 1))
    expect(stored()).toMatchObject({ status: "under_review" })
    const r = await send(
      "harbor",
      evt("charge.dispute.closed", dispute({ status: "won", charge: { id: "ch_1" } }), T0 + 2),
    )
    expect(r.body.outcome).toBe("charge updated")
    expect(stored()).toMatchObject({ status: "won", status_at: T0 + 2 })
  })

  it("ignores a dispute missing its id, charge, status or amount", async () => {
    for (const object of [
      dispute({ id: null }),
      dispute({ charge: undefined }),
      dispute({ status: "" }),
      dispute({ amount: null }),
    ]) {
      expect((await send("harbor", evt("charge.dispute.created", object))).body.outcome).toBe("ignored")
    }
    expect(allRows(db, "charges")).toHaveLength(0)
  })

  it("reverses the sale on its charge's payment intent", async () => {
    await send("harbor", evt("checkout.session.completed", hvSession()))
    await send("harbor", evt("charge.dispute.created", dispute()))
    expect(commission("pi_hv")).toMatchObject({ state: "reversed", reversed_reason: "dispute" })
  })

  describe("on a subscription payment whose charge isn't known yet", () => {
    // $50 of a $100 payment went to this invoice; the rest to one no partner referred.
    const invoice = cbInvoice("in_1", {
      payment_intent: "pi_hv",
      amount_paid: 5000,
      total: 5000,
      total_excluding_tax: 5000,
    })
    const disputed = (over = {}) => evt("charge.dispute.created", dispute({ amount: 5000, ...over }))
    const stripeSays = (body: unknown, status = 200) =>
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(body), { status }))
    beforeEach(async () => {
      env.STRIPE_KEY_CADENCE = "rk_test_x"
      await send("cadence", evt("invoice.paid", invoice))
    })

    it("reads the charge's amount from Stripe", async () => {
      const f = stripeSays({ amount: 10000, amount_refunded: 0 })
      expect((await send("cadence", disputed())).body.outcome).toBe("charge updated")
      expect(String(f.mock.calls[0]![0])).toBe("https://api.stripe.com/v1/charges/ch_1")
      expect(commission("in_1")).toMatchObject({ state: "held", amount_cents: 500 })
      // Known now, so not asked again.
      await send("cadence", evt("charge.dispute.closed", dispute({ amount: 5000, status: "lost" }), T0 + 9))
      expect(f).toHaveBeenCalledTimes(1)
    })

    it("goes by the invoice's own share when the key can't read charges", async () => {
      stripeSays({}, 403)
      expect((await send("cadence", disputed())).body.outcome).toBe("charge amount unknown")
      expect(commission("in_1")).toMatchObject({ state: "reversed", reversed_reason: "dispute" })
      expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining("Charges read"))
    })

    it("holds the commission back, and asks again, when Stripe is down", async () => {
      stripeSays({}, 503)
      const e = disputed()
      expect((await send("cadence", e)).status).toBe(500)
      expect(commission("in_1").state).toBe("reversed")
      stripeSays({ amount: 10000, amount_refunded: 0 })
      expect((await send("cadence", e)).status).toBe(200)
      expect(commission("in_1")).toMatchObject({ reversed_reason: null, amount_cents: 500 })
    })

    describe("once the key can read charges after all", () => {
      const e = disputed()
      beforeEach(async () => {
        stripeSays({}, 403)
        await send("cadence", e)
        expect(commission("in_1").amount_cents).toBe(0)
      })

      it("is corrected by the daily run, and then left alone", async () => {
        await settleRefundTotals(env)
        expect(commission("in_1").amount_cents).toBe(0)
        const f = stripeSays({ amount: 10000, amount_refunded: 0 })
        f.mockClear()
        await settleRefundTotals(env)
        expect(commission("in_1")).toMatchObject({ reversed_reason: null, amount_cents: 500 })
        await settleRefundTotals(env)
        expect(f).toHaveBeenCalledTimes(1)
      })

      it("is corrected by resending the event", async () => {
        stripeSays({ amount: 10000, amount_refunded: 0 })
        expect((await send("cadence", e)).body.outcome).toBe("charge updated")
        expect(commission("in_1").amount_cents).toBe(500)
        expect((await send("cadence", e)).body.duplicate).toBe(true)
      })

      it("gives back the difference on a commission already paid out", async () => {
        db.raw.exec("UPDATE commissions SET state = 'paid', amount_cents = 1000, reversed_reason = NULL")
        await send("cadence", evt("charge.dispute.updated", dispute({ amount: 5000 }), T0 + 1))
        expect(commission("in_1:adj:1").amount_cents).toBe(-1000)
        stripeSays({ amount: 10000, amount_refunded: 0 })
        await settleRefundTotals(env)
        expect(commission("in_1:adj:2")).toMatchObject({ plan: "Reinstated", amount_cents: 500, state: "payable" })
      })

      it("isn't asked about once the dispute is won", async () => {
        await send("cadence", evt("charge.dispute.closed", dispute({ amount: 5000, status: "won" }), T0 + 1))
        const f = stripeSays({})
        f.mockClear()
        await settleRefundTotals(env)
        expect(f).not.toHaveBeenCalled()
      })
    })

    it("is corrected by the daily run once a missing key is set", async () => {
      delete env.STRIPE_KEY_CADENCE
      await send("cadence", disputed())
      expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining("Set STRIPE_KEY_CADENCE"))
      env.STRIPE_KEY_CADENCE = "rk_test_x"
      stripeSays({ amount: 10000, amount_refunded: 0 })
      await settleRefundTotals(env)
      expect(commission("in_1").amount_cents).toBe(500)
    })

    it("doesn't ask about a dispute that takes nothing", async () => {
      const f = stripeSays({})
      await send("cadence", disputed({ status: "warning_needs_response" }))
      expect(f).not.toHaveBeenCalled()
    })
  })

  it("never asks Stripe about a one-time sale, whose payment is all its own", async () => {
    env.STRIPE_KEY_HARBOR = "rk_test_x"
    const f = vi.spyOn(globalThis, "fetch")
    await send("harbor", evt("checkout.session.completed", hvSession()))
    await send("harbor", evt("charge.dispute.created", dispute({ amount: 1080 })))
    await settleRefundTotals(env)
    expect(f).not.toHaveBeenCalled()
  })

  it("takes off a partial dispute's share of what the customer paid, tax included", async () => {
    await send("harbor", evt("checkout.session.completed", hvSession()))
    await send("harbor", evt("charge.dispute.created", dispute({ amount: 1080 })))
    expect(commission("pi_hv")).toMatchObject({ state: "held", charged_cents: 4320, amount_cents: 900 })
  })
})
