import { describe, expect, it } from "vitest"
import { allRows, postRaw } from "./helpers/ledger"
import { T0 } from "./helpers/stripe-clock"
import { cbInvoice, db, env, evt, hvSession, SECRETS, send, useWebhookHandler } from "./helpers/stripe-handler"

useWebhookHandler()

describe("the endpoint", () => {
  const signedSession = () => JSON.stringify(evt("checkout.session.completed", hvSession()))

  it("503s without a database", async () => {
    const r = await postRaw({ ...env, DB: undefined }, "harbor", signedSession(), { secret: SECRETS.harbor })
    expect(r.status).toBe(503)
  })

  it("503s without the product's secret", async () => {
    const e = signedSession()
    const noSecret = { ...env, STRIPE_WEBHOOK_SECRET_HARBOR: undefined }
    expect(await postRaw(noSecret, "harbor", e, { secret: SECRETS.harbor })).toEqual({
      status: 503,
      body: { error: "Not configured." },
    })
  })

  it("doesn't need the other product's secret", async () => {
    const r = await postRaw({ ...env, STRIPE_WEBHOOK_SECRET_CADENCE: undefined }, "harbor", signedSession(), {
      secret: SECRETS.harbor,
    })
    expect(r.status).toBe(200)
  })

  it("checks the signature against the product's own secret", async () => {
    const e = JSON.stringify(evt("checkout.session.completed", hvSession()))
    expect(await postRaw(env, "harbor", e, { secret: SECRETS.cadence })).toEqual({
      status: 400,
      body: { error: "Invalid signature." },
    })
    expect((await postRaw(env, "harbor", e, { header: null })).status).toBe(400)
    expect(allRows(db)).toHaveLength(0)
  })

  it("refuses a body over 512 KiB", async () => {
    const big = JSON.stringify({ ...evt("checkout.session.completed", hvSession()), pad: "x".repeat(512 * 1024) })
    const r = await postRaw(env, "harbor", big, { secret: SECRETS.harbor })
    expect(r).toEqual({ status: 413, body: { error: "Payload too large." } })
  })

  it("takes a body of just under 512 KiB", async () => {
    const e = evt("checkout.session.completed", hvSession())
    const base = JSON.stringify({ ...e, pad: "" })
    const body = JSON.stringify({ ...e, pad: "x".repeat(512 * 1024 - base.length) })
    expect(body.length).toBe(512 * 1024)
    expect((await postRaw(env, "harbor", body, { secret: SECRETS.harbor })).body.outcome).toBe("recorded")
  })

  it("400s on a signed body that isn't JSON", async () => {
    expect(await postRaw(env, "harbor", "{nope", { secret: SECRETS.harbor })).toEqual({
      status: 400,
      body: { error: "Invalid JSON." },
    })
  })

  const testModeSession = () => evt("checkout.session.completed", hvSession(), T0, { livemode: false })

  it("ignores a test-mode event unless ALLOW_TEST_EVENTS is exactly 1", async () => {
    const e = testModeSession()
    env.ALLOW_TEST_EVENTS = "true"
    expect(await send("harbor", e)).toEqual({ status: 200, body: { received: true, ignored: "test mode" } })
    expect(allRows(db)).toHaveLength(0)
    expect(allRows(db, "events")).toHaveLength(0)
  })

  it("acts on a test-mode event when ALLOW_TEST_EVENTS is 1", async () => {
    env.ALLOW_TEST_EVENTS = "1"
    expect((await send("harbor", testModeSession())).body).toEqual({ received: true, outcome: "recorded" })
  })

  it("acts on live events whatever ALLOW_TEST_EVENTS says", async () => {
    expect((await send("harbor", evt("checkout.session.completed", hvSession()))).body.outcome).toBe("recorded")
  })

  it("answers a redelivered event as a duplicate", async () => {
    const e = evt("charge.refunded", { id: "ch_1", amount: 100, amount_refunded: 0 })
    expect(await send("harbor", e)).toEqual({ status: 200, body: { received: true, outcome: "charge updated" } })
    const [stored] = allRows(db, "events")
    expect(stored).toMatchObject({ account: "harbor", id: e.id, type: "charge.refunded" })
    expect(Date.parse(stored.handled_at)).toBeGreaterThan(Date.now() - 60_000)
    expect(await send("harbor", e)).toEqual({ status: 200, body: { received: true, duplicate: true } })
  })

  it("treats the same event id on another account as a new event", async () => {
    const e = evt("charge.refunded", { id: "ch_1", amount: 100, amount_refunded: 0 })
    await send("harbor", e)
    expect((await send("cadence", e)).body).toEqual({ received: true, outcome: "charge updated" })
    expect(allRows(db, "events")).toHaveLength(2)
  })

  it("500s on a failed handler without marking the event handled", async () => {
    const e = evt("invoice.paid", cbInvoice("in_1", { total_excluding_tax: null }))
    expect(await send("cadence", e)).toEqual({ status: 500, body: { error: "Not handled; will retry." } })
    expect(allRows(db, "events")).toHaveLength(0)
    expect(console.error).toHaveBeenCalledWith(
      "[stripe:cadence] invoice.paid " + e.id + " failed:",
      "invoice in_1 has no total_excluding_tax",
    )
  })

  it("ignores an event type it doesn't handle, without recording it", async () => {
    const e = evt("customer.created", { id: "cus_1" })
    expect((await send("harbor", e)).body).toEqual({ received: true, outcome: "ignored" })
    expect(allRows(db, "events")).toHaveLength(0)
    // Unrecorded, so a redelivery is handled again rather than answered as a duplicate.
    expect((await send("harbor", e)).body).toEqual({ received: true, outcome: "ignored" })
  })

  it("records the events it handles, but not a sale that recorded nothing", async () => {
    await send(
      "harbor",
      evt("charge.refunded", { id: "ch_1", payment_intent: "pi_x", amount: 4320, amount_refunded: 1000 }),
    )
    await send("harbor", evt("checkout.session.completed", hvSession({ client_reference_id: null })))
    expect(allRows(db, "events").map((r) => r.type)).toEqual(["charge.refunded"])
  })

  it("records a resent sale once its code exists and its partner is active", async () => {
    const e = evt("checkout.session.completed", hvSession({ client_reference_id: "late-code" }))
    expect((await send("harbor", e)).body.outcome).toBe("unknown_code")
    db.raw.exec(
      "INSERT INTO codes (code, partner_id, created_at, disabled_at) SELECT 'late-code', id, 'x', 'x' FROM partners",
    )
    db.raw.exec("UPDATE partners SET status = 'disabled'")
    expect((await send("harbor", e)).body.outcome).toBe("inactive_partner")
    db.raw.exec("UPDATE partners SET status = 'active'")
    expect((await send("harbor", e)).body.outcome).toBe("recorded")
    expect((await send("harbor", e)).body.duplicate).toBe(true)
  })
})
