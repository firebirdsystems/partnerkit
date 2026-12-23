import { beforeEach, describe, expect, it } from "vitest"
import { recordPayout, sweep } from "../src/commissions"
import { insertCommission } from "./helpers/fixtures"
import { addPartner } from "./helpers/ledger"
import { deliver, event } from "./helpers/stripe"
import { T0 } from "./helpers/stripe-clock"
import { db, env, hvSession, row, rows, useWorker } from "./helpers/stripe-worker"

useWorker()

describe("refunds and disputes", () => {
  const refund = (amountRefunded: number, pi = "pi_hv_1", amount = 4320, created?: number) =>
    event(
      "charge.refunded",
      { id: "ch_1", object: "charge", payment_intent: pi, amount, amount_refunded: amountRefunded },
      created,
    )
  const dispute = (status: string, created: number) =>
    event(
      `charge.dispute.${status === "won" || status === "lost" ? "closed" : "created"}`,
      { id: "dp_1", charge: "ch_1", payment_intent: "pi_hv_1", amount: 4320, status },
      created,
    )

  beforeEach(() => void addPartner(db, "sarah"))

  it("reduces the commission pro rata on a partial refund", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(env, "harbor", refund(1080))
    expect(row("pi_hv_1")).toMatchObject({ amount_cents: 900, state: "held" })
  })

  it("reverses the commission once the refund is full", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(env, "harbor", refund(1080))
    await deliver(env, "harbor", refund(4320))
    expect(row("pi_hv_1")).toMatchObject({ state: "reversed", reversed_reason: "refund" })
  })

  it("applies a refund that arrived before the sale", async () => {
    await deliver(env, "harbor", refund(4320))
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    expect(row("pi_hv_1").state).toBe("reversed")
  })

  it("applies an earlier refund when a sale is redelivered after its insert", async () => {
    await deliver(env, "harbor", refund(4320))
    // The first delivery inserted the row, then failed before applying the refund.
    insertCommission(db, {
      id: "pi_hv_1",
      payment_intent: "pi_hv_1",
      basis_cents: 4000,
      earned_cents: 1200,
      amount_cents: 1200,
    })
    expect((await deliver(env, "harbor", event("checkout.session.completed", hvSession()))).body.outcome).toBe(
      "duplicate",
    )
    expect(row("pi_hv_1").state).toBe("reversed")
  })

  it("doesn't let an older refund total undo a newer one", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    // Explicit times, so the second delivery is the older report.
    await deliver(env, "harbor", refund(2160, "pi_hv_1", 4320, T0 + 10))
    await deliver(env, "harbor", refund(1080, "pi_hv_1", 4320, T0 + 5))
    expect(row("pi_hv_1").amount_cents).toBe(600)
  })

  it("reverses the commission while a dispute is open", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(env, "harbor", dispute("needs_response", T0))
    expect(row("pi_hv_1")).toMatchObject({ state: "reversed", reversed_reason: "dispute" })
  })

  it("restores the commission when the dispute is won", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(env, "harbor", dispute("needs_response", T0))
    await deliver(env, "harbor", dispute("won", T0 + 10))
    expect(row("pi_hv_1")).toMatchObject({ state: "held", reversed_reason: null, amount_cents: 1200 })
  })

  it("doesn't reverse on an inquiry", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(env, "harbor", dispute("warning_needs_response", T0))
    expect(row("pi_hv_1").state).toBe("held")
  })

  it("ignores an open dispute status that arrives after a later won", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(env, "harbor", dispute("warning_needs_response", T0))
    await deliver(env, "harbor", dispute("won", T0 + 10))
    await deliver(env, "harbor", dispute("needs_response", T0 + 5))
    expect(row("pi_hv_1").state).toBe("held")
  })

  it("lets a final dispute status beat an open one from the same second", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(env, "harbor", dispute("won", T0))
    await deliver(
      env,
      "harbor",
      event(
        "charge.dispute.updated",
        { id: "dp_1", charge: "ch_1", payment_intent: "pi_hv_1", amount: 4320, status: "under_review" },
        T0,
      ),
    )
    expect(row("pi_hv_1").state).toBe("held")
  })

  async function refundThenFail() {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(
      env,
      "harbor",
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_hv_1", amount: 4320, amount_refunded: 4320 }, T0),
    )
    expect(row("pi_hv_1").state).toBe("reversed")
    await deliver(
      env,
      "harbor",
      event(
        "charge.refund.updated",
        { id: "re_1", object: "refund", charge: "ch_1", amount: 4320, status: "failed", created: T0 },
        T0 + 3600,
      ),
    )
  }

  it("gives the commission back when a refund fails", async () => {
    await refundThenFail()
    expect(row("pi_hv_1")).toMatchObject({ state: "held", amount_cents: 1200, reversed_reason: null })
  })

  it("still counts a later refund after one has failed", async () => {
    await refundThenFail()
    await deliver(
      env,
      "harbor",
      event(
        "charge.refunded",
        { id: "ch_1", payment_intent: "pi_hv_1", amount: 4320, amount_refunded: 2160 },
        T0 + 7200,
      ),
    )
    expect(row("pi_hv_1").amount_cents).toBe(600)
  })

  it("keeps the newest refund total when an older report arrives late", async () => {
    await deliver(env, "harbor", event("checkout.session.completed", hvSession()))
    await deliver(
      env,
      "harbor",
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_hv_1", amount: 4320, amount_refunded: 0 }, T0 + 100),
    )
    await deliver(
      env,
      "harbor",
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_hv_1", amount: 4320, amount_refunded: 4320 }, T0),
    )
    expect(row("pi_hv_1").state).toBe("held")
  })

  it("reinstates a paid-out clawback when the refund fails", async () => {
    const partner = db.raw.prepare("SELECT id FROM partners").get() as { id: number }
    await deliver(env, "harbor", event("checkout.session.completed", hvSession({ amount_total: 10320 })))
    await sweep(env, "2100-01-01T00:00:00.000Z")
    await recordPayout(env, partner.id, "usd", "PP-1", "me@x")
    await deliver(
      env,
      "harbor",
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_hv_1", amount: 10320, amount_refunded: 10320 }, T0),
    )
    await sweep(env, "2100-01-01T00:00:00.000Z")
    // Force the clawback to paid, as if a payout had already netted it, before the refund fails.
    db.raw.prepare("UPDATE commissions SET state = 'paid' WHERE parent_id IS NOT NULL").run()
    await deliver(
      env,
      "harbor",
      event(
        "charge.refund.updated",
        { id: "re_1", charge: "ch_1", amount: 10320, status: "canceled", created: T0 },
        T0 + 60,
      ),
    )
    expect(row("pi_hv_1:adj:2")).toMatchObject({ amount_cents: 3000, plan: "Reinstated", state: "payable" })
  })

  async function payOutTwoSales() {
    const partner = db.raw.prepare("SELECT id FROM partners").get() as { id: number }
    await deliver(env, "harbor", event("checkout.session.completed", hvSession({ amount_total: 10320 })))
    await deliver(
      env,
      "harbor",
      event("checkout.session.completed", hvSession({ payment_intent: "pi_hv_2", amount_total: 10320 })),
    )
    db.raw.prepare("UPDATE commissions SET payable_at = '2000-01-01T00:00:00.000Z'").run()
    await sweep(env)
    expect((await recordPayout(env, partner.id, "usd", "PP-1", "me@x")).ok).toBe(true)
  }

  it("claws back a paid commission with a payable adjustment row", async () => {
    await payOutTwoSales()
    await deliver(env, "harbor", refund(10320, "pi_hv_1", 10320))
    const adj = row("pi_hv_1:adj:1")
    expect(adj).toMatchObject({ amount_cents: -3000, state: "payable", plan: "Refund", parent_id: "pi_hv_1" })
    expect(row("pi_hv_1").state).toBe("paid")
  })

  it("makes one adjustment when the refund arrives again under a new event id", async () => {
    await payOutTwoSales()
    await deliver(env, "harbor", refund(10320, "pi_hv_1", 10320))
    await deliver(env, "harbor", refund(10320, "pi_hv_1", 10320))
    expect(rows().filter((r) => r.parent_id)).toHaveLength(1)
  })
})
