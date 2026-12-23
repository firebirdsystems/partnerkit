/**
 * A sale end to end in the Workers runtime, using captured Stripe events
 * (tests/fixtures/stripe): signed webhooks through the Worker's fetch, the
 * ledger on D1, the daily cron, a payout, a refund after the payout, and what
 * the partner then sees in the portal.
 */
import { createExecutionContext, createScheduledController, env, SELF, waitOnExecutionContext } from "cloudflare:test"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { recordPayout } from "../../src/commissions"
import { sha256Hex } from "../../src/tokens"
import worker from "../../src/service"
import { fixtures } from "../fixtures/stripe"
import { addPartner, all, commission, deliver, ORIGIN, resetDb, workerEnv } from "./helpers"

let f: ReturnType<typeof fixtures>

beforeEach(async () => {
  await resetDb()
  f = fixtures()
  vi.spyOn(console, "warn").mockImplementation(() => {})
  // The invoice event doesn't name its payment; the Worker asks Stripe.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin === "https://api.stripe.com" && url.pathname === "/v1/invoice_payments") {
      return new Response(JSON.stringify(f.invoicePayments))
    }
    throw new Error(`unexpected outbound fetch: ${url}`)
  })
})
afterEach(() => vi.restoreAllMocks())

/** Signs in as the partner through a login link and returns the session cookie. */
async function signIn(partnerId: number): Promise<string> {
  const token = "t".repeat(43)
  await env.DB.prepare("INSERT INTO login_links (token_hash, partner_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), partnerId, new Date().toISOString(), new Date(Date.now() + 600_000).toISOString())
    .run()
  const res = await SELF.fetch(`${ORIGIN}/portal/login/${token}`, {
    method: "POST",
    headers: { Origin: ORIGIN },
    redirect: "manual",
  })
  expect(res.status).toBe(303)
  const cookie = res.headers.get("Set-Cookie")!
  expect(cookie).toMatch(/^__Host-partner_session=[A-Za-z0-9_-]{43};.*HttpOnly; Secure; SameSite=Lax/)
  return cookie.split(";")[0]
}

describe("a Cadence subscription sale, end to end", () => {
  it("runs from invoice.paid to a clawback the partner sees in the portal", async () => {
    const partner = await addPartner("sarah")
    const invoiceId = f.invoicePaid.data.object.id

    // 1. invoice.paid: the commission, on the payment Stripe names for the invoice.
    expect(await deliver("cadence", f.invoicePaid)).toEqual({
      status: 200,
      body: { received: true, outcome: "recorded" },
    })
    expect(await commission(invoiceId)).toMatchObject({
      state: "held",
      amount_cents: 200,
      plan: "Cadence Family, monthly",
    })

    // A redelivered event is recognized and changes nothing.
    expect((await deliver("cadence", f.invoicePaid)).body).toEqual({ received: true, duplicate: true })
    // Stripe resends invoice.paid under a new event id on retries; the existing row guards against that.
    expect((await deliver("cadence", { ...f.invoicePaid, id: "evt_again" })).body.outcome).toBe("duplicate")

    // 2. The hold ends; the cron makes it payable.
    await env.DB.prepare("UPDATE commissions SET payable_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), invoiceId)
      .run()
    const ctx = createExecutionContext()
    await worker.scheduled(createScheduledController({ cron: "15 6 * * *", scheduledTime: new Date() }), workerEnv, ctx)
    await waitOnExecutionContext(ctx)
    expect((await commission(invoiceId))!.state).toBe("payable")

    // 3. A payout, with the amount raised above the minimum.
    await env.DB.prepare("UPDATE commissions SET amount_cents = 2500, earned_cents = 2500 WHERE id = ?")
      .bind(invoiceId)
      .run()
    const payout = await recordPayout(workerEnv, partner, "usd", "PAYPAL-1", "admin@works.example")
    expect(payout).toMatchObject({ ok: true, amountCents: 2500 })

    // 4. A partial refund after the payout: an adjustment row nets it against the next payout.
    expect((await deliver("cadence", f.refundedPartial)).body.outcome).toBe("charge updated")
    const charge = f.refundedPartial.data.object
    const clawback = -Math.round(2500 * (charge.amount_refunded / charge.amount))
    expect(
      await all("SELECT id, parent_id, plan, amount_cents, state FROM commissions WHERE parent_id IS NOT NULL"),
    ).toEqual([
      { id: `${invoiceId}:adj:1`, parent_id: invoiceId, plan: "Refund", amount_cents: clawback, state: "payable" },
    ])
    expect((await commission(invoiceId))!.state).toBe("paid")

    // 5. The partner signs in and sees both rows.
    const cookie = await signIn(partner)
    const page = await SELF.fetch(`${ORIGIN}/portal/referrals`, { headers: { Cookie: cookie } })
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain("Cadence Family, monthly")
    expect(html).toContain("$25.00")
    expect(html).toContain(`-$${(-clawback / 100).toFixed(2)}`)
    // The portal shows public ids only, never Stripe ids.
    expect(html).not.toContain(invoiceId)
    expect(html).not.toContain(charge.payment_intent)
  })
})

describe("a Harbor license sale", () => {
  it("is recorded from the captured Checkout session", async () => {
    await addPartner("sarah")
    const session = f.sessionCompleted.data.object
    expect((await deliver("harbor", f.sessionCompleted)).body.outcome).toBe("recorded")
    expect(await commission(session.payment_intent)).toMatchObject({
      product: "harbor",
      plan: "License",
      earned_cents: 900,
    })
  })

  /** Records a 43.20 sale on the given payment, for the captured refund and dispute events to act on. */
  const sale = (pi: string) =>
    deliver("harbor", {
      ...f.sessionCompleted,
      id: `evt_${pi}`,
      data: { object: { ...f.sessionCompleted.data.object, payment_intent: pi, amount_total: 4320 } },
    })

  it("is reversed by a dispute", async () => {
    await addPartner("sarah")
    await sale(f.disputeCreated.data.object.payment_intent)
    await deliver("harbor", f.disputeCreated)
    expect(await commission(f.disputeCreated.data.object.payment_intent)).toMatchObject({
      state: "reversed",
      reversed_reason: "dispute",
    })
  })

  it("is restored when the refund behind a full refund fails", async () => {
    await addPartner("sarah")
    await sale(f.refundedFull.data.object.payment_intent)
    await deliver("harbor", f.refundedFull)
    expect(await commission(f.refundedFull.data.object.payment_intent)).toMatchObject({
      state: "reversed",
      reversed_reason: "refund",
    })
    await deliver("harbor", f.refundFailed)
    expect(await commission(f.refundedFull.data.object.payment_intent)).toMatchObject({
      state: "held",
      reversed_reason: null,
      amount_cents: 1296,
    })
  })
})

describe("the portal's account page", () => {
  const save = (cookie: string, paypal: string) =>
    SELF.fetch(`${ORIGIN}/portal/account`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Sarah", email: "sarah@example.com", paypal_email: paypal }),
      redirect: "manual",
    })
  const partner = () => env.DB.prepare("SELECT paypal_email, paypal_changed_at FROM partners").first()

  it("saves a new PayPal email under a hold, and nothing once the session is gone", async () => {
    const cookie = await signIn(await addPartner("sarah"))
    const res = await save(cookie, "pay@example.com")
    expect(res.headers.get("Location")).toBe("/portal/account?msg=Saved.")
    expect(await partner()).toEqual({ paypal_email: "pay@example.com", paypal_changed_at: expect.any(String) })

    await env.DB.prepare("DELETE FROM sessions").run()
    expect((await save(cookie, "thief@example.com")).status).toBe(403)
    expect(await partner()).toMatchObject({ paypal_email: "pay@example.com" })
  })

  it("makes a login link only for the partner's current email", async () => {
    const id = await addPartner("sarah")
    const ask = (email: string) =>
      SELF.fetch(`${ORIGIN}/portal/login`, {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email }),
        redirect: "manual",
      })
    await ask("sarah@example.com")
    await ask("nobody@example.com")
    await vi.waitFor(async () => {
      expect(await env.DB.prepare("SELECT partner_id, purpose FROM login_links").all()).toMatchObject({
        results: [{ partner_id: id, purpose: "sign_in" }],
      })
    })
  })
})

describe("webhook signatures in the Workers runtime", () => {
  it("refuse a wrong signature", async () => {
    const payload = JSON.stringify(f.sessionCompleted)
    const res = await SELF.fetch(`${ORIGIN}/webhooks/harbor`, {
      method: "POST",
      body: payload,
      headers: { "Stripe-Signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}` },
    })
    expect(res.status).toBe(400)
  })

  it("refuse an oversized streamed body without reading it all", async () => {
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024))
    let sent = 0
    const body = new ReadableStream({
      pull(c) {
        if (sent++ < 20) c.enqueue(chunk)
        else c.close()
      },
    })
    const res = await SELF.fetch(`${ORIGIN}/webhooks/cadence`, {
      method: "POST",
      body,
      headers: { "Stripe-Signature": "t=1,v1=00" },
    })
    expect(res.status).toBe(413)
    expect(sent).toBeLessThan(20)
  })
})
