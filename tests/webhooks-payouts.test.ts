import { describe, expect, it } from "vitest"
import { addMonths, insideWindow, minimumPayout, recordPayout, sweep } from "../src/commissions"
import { addPartner } from "./helpers/ledger"
import { deliver, event } from "./helpers/stripe"
import { DAY, T0 } from "./helpers/stripe-clock"
import { db, env, hvSession, row, rows, useWorker } from "./helpers/stripe-worker"

useWorker()

describe("sweep and payouts", () => {
  it("moves held rows past their hold to payable", async () => {
    addPartner(db, "sarah")
    await deliver(env, "harbor", event("checkout.session.completed", hvSession(), T0))
    expect(await sweep(env, new Date((T0 + 59 * DAY) * 1000).toISOString())).toBe(0)
    expect(await sweep(env, new Date((T0 + 60 * DAY) * 1000).toISOString())).toBe(1)
    expect(row("pi_hv_1").state).toBe("payable")
  })

  it("nets a clawback against the payable balance without waiting for the sweep", async () => {
    const id = addPartner(db, "sarah")
    await deliver(env, "harbor", event("checkout.session.completed", hvSession({ amount_total: 10320 }), T0))
    await sweep(env, "2100-01-01T00:00:00.000Z")
    expect((await recordPayout(env, id, "usd", "PP-1", "me@x")).ok).toBe(true)

    // A second $30 sale turns payable, then the first (already paid out) is refunded after the sweep.
    await deliver(
      env,
      "harbor",
      event("checkout.session.completed", hvSession({ payment_intent: "pi_hv_2", amount_total: 10320 }), T0),
    )
    await sweep(env, "2100-01-01T00:00:00.000Z")
    await deliver(
      env,
      "harbor",
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_hv_1", amount: 10320, amount_refunded: 10320 }),
    )

    // $30 payable less the $30 clawback leaves nothing to pay.
    expect(await recordPayout(env, id, "usd", "PP-2", "me@x")).toMatchObject({ ok: false })
    expect(await recordPayout(env, id, "usd", "PP-2", "me@x", 3000)).toMatchObject({ ok: false })
  })

  it("won't pay out under the $25 minimum", async () => {
    const id = addPartner(db, "sarah")
    await deliver(env, "harbor", event("checkout.session.completed", hvSession(), T0)) // $12
    await sweep(env, "2100-01-01T00:00:00.000Z")
    expect(await recordPayout(env, id, "usd", "PP-1", "me@x")).toMatchObject({ ok: false })
    expect(row("pi_hv_1").state).toBe("payable")
  })

  it("pays everything payable in one payout", async () => {
    const id = addPartner(db, "sarah")
    await deliver(env, "harbor", event("checkout.session.completed", hvSession(), T0))
    await deliver(env, "harbor", event("checkout.session.completed", hvSession({ payment_intent: "pi_hv_2" }), T0))
    await deliver(env, "harbor", event("checkout.session.completed", hvSession({ payment_intent: "pi_hv_3" }), T0))
    await sweep(env, "2100-01-01T00:00:00.000Z")
    const res = await recordPayout(env, id, "usd", "PP-2", "me@x")
    expect(res).toMatchObject({ ok: true, amountCents: 3600 })
    expect(rows().every((r) => r.state === "paid")).toBe(true)
  })
})

describe("commission helpers", () => {
  it("scales the payout minimum to each currency's decimal places", () => {
    expect(minimumPayout("usd")).toBe(2500)
    expect(minimumPayout("jpy")).toBe(25)
    expect(minimumPayout("kwd")).toBe(25000)
  })

  it("adds months without spilling over the end of a month", () => {
    expect(addMonths("2026-01-31T00:00:00.000Z", 1).toISOString()).toBe("2026-02-28T00:00:00.000Z")
  })

  it("treats a payment a minute before the window's end as outside it", () => {
    expect(insideWindow("2026-01-15T00:00:00.000Z", "2026-12-15T00:00:00.000Z", 12)).toBe(true)
    expect(insideWindow("2026-01-15T00:00:00.000Z", "2027-01-14T23:59:00.000Z", 12)).toBe(false)
  })
})
