import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program } from "../src/config"
import type { Env } from "../src/env"
import worker from "../src/service"
import { createD1 } from "./helpers/d1"
import { addPartner, allRows } from "./helpers/ledger"
import { acme, CLUB, WIDGET } from "./helpers/products-program"
import { deliver, event } from "./helpers/stripe"
import { DAY, iso, T0 } from "./helpers/stripe-clock"

const EXAMPLE = program()

let db: ReturnType<typeof createD1>

beforeEach(() => {
  db = createD1()
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  // Tests here replace the global program; put the example back.
  configure(EXAMPLE)
  vi.restoreAllMocks()
})

describe("a program with its own products", () => {
  let env: Env

  function session(over: Record<string, unknown> = {}) {
    return {
      id: "cs_1",
      payment_status: "paid",
      payment_intent: "pi_w1",
      client_reference_id: "SARAH",
      amount_total: 5400,
      currency: "usd",
      customer: "cus_w",
      total_details: { amount_tax: 400 },
      customer_details: { email: "buyer@example.com" },
      ...over,
    }
  }
  function invoice(id: string, at: number, over: Record<string, unknown> = {}) {
    return {
      id,
      amount_paid: 2000,
      total: 2000,
      total_excluding_tax: 2000,
      currency: "usd",
      customer: "cus_c",
      customer_email: "member@example.com",
      status_transitions: { paid_at: at },
      parent: { subscription_details: { metadata: { referral_code: "sarah" } } },
      lines: { data: [{ amount: 2000, description: "1 × Club (at $20.00 / month)", period: { start: at } }] },
      charge: null,
      payment_intent: `pi_${id}`,
      ...over,
    }
  }

  beforeEach(() => {
    configure(acme({ widget: WIDGET, club: CLUB, my_app2: { ...WIDGET, name: "My App", item: "gadget" } }))
    env = {
      DB: db,
      STRIPE_WEBHOOK_SECRET_WIDGET: "whsec_w",
      STRIPE_WEBHOOK_SECRET_CLUB: "whsec_c",
      STRIPE_WEBHOOK_SECRET_MY_APP2: "whsec_m",
    }
    addPartner(db, "sarah")
  })

  it("records a one-time sale on the config's terms", async () => {
    const r = await deliver(env, "widget", event("checkout.session.completed", session(), T0), "whsec_w")
    expect(r).toEqual({ status: 200, body: { received: true, outcome: "recorded" } })
    expect(allRows(db)).toMatchObject([
      {
        id: "pi_w1",
        product: "widget",
        plan: "Purchase",
        basis_cents: 5000,
        rate_bps: 1000,
        earned_cents: 500,
        paid_at: iso(T0),
        payable_at: iso(T0 + 14 * DAY),
        state: "held",
      },
    ])
  })

  it("takes a product id with a digit and an underscore", async () => {
    const r = await deliver(env, "my_app2", event("checkout.session.completed", session(), T0), "whsec_m")
    expect(r.body.outcome).toBe("recorded")
    expect(allRows(db)).toMatchObject([{ product: "my_app2" }])
  })

  it("labels a one-time sale with the config's item name", async () => {
    await deliver(env, "my_app2", event("checkout.session.completed", session(), T0), "whsec_m")
    expect(allRows(db)).toMatchObject([{ plan: "Gadget" }])
  })

  it("checks each product's events against that product's own secret", async () => {
    expect((await deliver(env, "widget", event("checkout.session.completed", session(), T0), "whsec_c")).status).toBe(
      400,
    )
    expect((await deliver(env, "club", event("invoice.paid", invoice("in_1", T0), T0), "whsec_w")).status).toBe(400)
    expect(allRows(db)).toHaveLength(0)
  })

  it("503s for a product whose secret isn't set", async () => {
    delete env.STRIPE_WEBHOOK_SECRET_WIDGET
    expect(await deliver(env, "widget", event("checkout.session.completed", session(), T0), "whsec_w")).toEqual({
      status: 503,
      body: { error: "Not configured." },
    })
    expect(allRows(db)).toHaveLength(0)
  })

  it("404s for a name that is neither a product nor has a secret", async () => {
    for (const product of ["cadence", "harbor", "other", "Widget", "my-app", "tostring", "__proto__"]) {
      const r = await deliver(env, product, event("checkout.session.completed", session(), T0), "whsec_w")
      expect(r.status, product).toBe(404)
    }
    expect(allRows(db)).toHaveLength(0)
    expect(allRows(db, "events")).toHaveLength(0)
  })

  describe("a product removed from the config with its secret still set", () => {
    const refund = () =>
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_w1", amount: 5400, amount_refunded: 5400 }, T0 + DAY)

    beforeEach(async () => {
      await deliver(env, "widget", event("checkout.session.completed", session(), T0), "whsec_w")
      configure(acme({ club: CLUB }))
    })

    it("still applies a refund to a commission it recorded", async () => {
      expect(await deliver(env, "widget", refund(), "whsec_w")).toEqual({
        status: 200,
        body: { received: true, outcome: "charge updated" },
      })
      expect(allRows(db)[0]).toMatchObject({ id: "pi_w1", state: "reversed", reversed_reason: "refund" })
    })

    it("records no new sale", async () => {
      const sold = await deliver(
        env,
        "widget",
        event("checkout.session.completed", session({ payment_intent: "pi_w2" }), T0 + DAY),
        "whsec_w",
      )
      expect(sold.body).toEqual({ received: true, outcome: "ignored" })
      expect(allRows(db)).toHaveLength(1)
    })

    it("still checks the signature", async () => {
      expect((await deliver(env, "widget", refund(), "whsec_c")).status).toBe(400)
      expect(allRows(db)[0]).toMatchObject({ state: "held" })
    })

    it("404s once its secret is removed too", async () => {
      delete env.STRIPE_WEBHOOK_SECRET_WIDGET
      expect((await deliver(env, "widget", refund(), "whsec_w")).status).toBe(404)
      expect(allRows(db)[0]).toMatchObject({ state: "held" })
    })
  })

  it("keeps paying a subscription whose terms have no end", async () => {
    const later = T0 + 3 * 365 * DAY
    expect((await deliver(env, "club", event("invoice.paid", invoice("in_1", T0), T0), "whsec_c")).body.outcome).toBe(
      "recorded",
    )
    expect(
      (await deliver(env, "club", event("invoice.paid", invoice("in_2", later), later), "whsec_c")).body.outcome,
    ).toBe("recorded")
    expect(allRows(db)).toMatchObject([
      {
        id: "in_1",
        product: "club",
        plan: "Club, monthly",
        rate_bps: 1500,
        earned_cents: 300,
        payable_at: iso(T0 + 30 * DAY),
      },
      { id: "in_2", product: "club", earned_cents: 300 },
    ])
  })

  it("ignores a checkout session for a subscription product", async () => {
    // Its first invoice is the sale; the session would count it twice.
    expect(
      (await deliver(env, "club", event("checkout.session.completed", session(), T0), "whsec_c")).body.outcome,
    ).toBe("ignored")
    expect(
      (await deliver(env, "club", event("checkout.session.async_payment_succeeded", session(), T0), "whsec_c")).body
        .outcome,
    ).toBe("ignored")
    expect(allRows(db)).toHaveLength(0)
  })

  it("ignores an invoice for a one-time product", async () => {
    expect((await deliver(env, "widget", event("invoice.paid", invoice("in_1", T0), T0), "whsec_w")).body.outcome).toBe(
      "ignored",
    )
    expect(allRows(db)).toHaveLength(0)
  })

  it("records a one-time sale from async_payment_succeeded", async () => {
    expect(
      (await deliver(env, "widget", event("checkout.session.async_payment_succeeded", session(), T0), "whsec_w")).body
        .outcome,
    ).toBe("recorded")
  })

  it("records a resent sale once the config's sale kind is corrected", async () => {
    // Club sells subscriptions, but the config said one_time when the invoice arrived.
    configure(acme({ club: { ...CLUB, sale: "one_time" } }))
    const paid = event("invoice.paid", invoice("in_1", T0), T0)
    expect((await deliver(env, "club", paid, "whsec_c")).body).toEqual({ received: true, outcome: "ignored" })
    expect(allRows(db, "events")).toHaveLength(0)
    configure(acme({ club: CLUB }))
    expect((await deliver(env, "club", paid, "whsec_c")).body).toEqual({ received: true, outcome: "recorded" })
    expect(allRows(db)).toMatchObject([{ id: "in_1", product: "club" }])
    // The event is recorded now, so a third delivery is a duplicate.
    expect((await deliver(env, "club", paid, "whsec_c")).body).toEqual({ received: true, duplicate: true })
    expect(allRows(db)).toHaveLength(1)
  })

  const unpaid = () => event("invoice.paid", invoice("in_1", T0, { payment_intent: null }), T0)

  it("fails for a retry when the product's own API key isn't set", async () => {
    env.STRIPE_KEY_WIDGET = "rk_widget"
    expect((await deliver(env, "club", unpaid(), "whsec_c")).status).toBe(500)
    expect(console.error).toHaveBeenLastCalledWith(
      expect.stringContaining("[stripe:club] invoice.paid"),
      "STRIPE_KEY_CLUB is not set, so the invoice's payment can't be looked up",
    )
  })

  it("looks up an invoice's payment with the product's own API key", async () => {
    env.STRIPE_KEY_CLUB = "rk_club"
    env.STRIPE_KEY_WIDGET = "rk_widget"
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ data: [{ payment: { type: "payment_intent", payment_intent: "pi_found" } }] })),
    )
    vi.stubGlobal("fetch", fetchMock)
    try {
      expect((await deliver(env, "club", unpaid(), "whsec_c")).body.outcome).toBe("recorded")
    } finally {
      vi.unstubAllGlobals()
    }
    expect(fetchMock.mock.calls[0]![1]!.headers).toEqual({ Authorization: "Bearer rk_club" })
    expect(allRows(db)).toMatchObject([{ id: "in_1", payment_intent: "pi_found" }])
  })

  it("records each sale on the terms configured when it arrives", async () => {
    await deliver(env, "widget", event("checkout.session.completed", session(), T0), "whsec_w")
    configure(acme({ widget: { ...WIDGET, terms: { rateBps: 2500, months: null, holdDays: 7 } } }))
    await deliver(
      env,
      "widget",
      event("checkout.session.completed", session({ payment_intent: "pi_w2" }), T0),
      "whsec_w",
    )
    expect(allRows(db)).toMatchObject([
      { id: "pi_w1", rate_bps: 1000, earned_cents: 500, payable_at: iso(T0 + 14 * DAY) },
      { id: "pi_w2", rate_bps: 2500, earned_cents: 1250, payable_at: iso(T0 + 7 * DAY) },
    ])
  })

  it("ends a subscription's earning at the config's months", async () => {
    configure(acme({ club: { ...CLUB, terms: { rateBps: 1500, months: 2, holdDays: 30 } } }))
    const month = 31 * DAY
    expect((await deliver(env, "club", event("invoice.paid", invoice("in_1", T0), T0), "whsec_c")).body.outcome).toBe(
      "recorded",
    )
    expect(
      (await deliver(env, "club", event("invoice.paid", invoice("in_2", T0 + month), T0 + month), "whsec_c")).body
        .outcome,
    ).toBe("recorded")
    expect(
      (await deliver(env, "club", event("invoice.paid", invoice("in_3", T0 + 3 * month), T0 + 3 * month), "whsec_c"))
        .body.outcome,
    ).toBe("outside_window")
    expect(allRows(db)).toHaveLength(2)
  })

  it("records a resent payment once the config's months cover it", async () => {
    const terms = (months: number) => acme({ club: { ...CLUB, terms: { rateBps: 1500, months, holdDays: 30 } } })
    configure(terms(2))
    await deliver(env, "club", event("invoice.paid", invoice("in_1", T0), T0), "whsec_c")
    const late = event("invoice.paid", invoice("in_4", T0 + 93 * DAY), T0 + 93 * DAY)
    expect((await deliver(env, "club", late, "whsec_c")).body.outcome).toBe("outside_window")
    configure(terms(12))
    expect((await deliver(env, "club", late, "whsec_c")).body).toEqual({ received: true, outcome: "recorded" })
    expect(allRows(db).map((r) => r.id)).toEqual(["in_1", "in_4"])
  })

  describe("an unlisted product", () => {
    const refund = (amount: number) =>
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_w1", amount: 5400, amount_refunded: amount }, T0 + DAY)

    beforeEach(async () => {
      await deliver(env, "widget", event("checkout.session.completed", session(), T0), "whsec_w")
      await deliver(env, "club", event("invoice.paid", invoice("in_1", T0), T0), "whsec_c")
      configure(acme({ widget: { ...WIDGET, unlisted: true }, club: { ...CLUB, unlisted: true }, other: WIDGET }))
    })

    it("still earns on a new sale through an existing link", async () => {
      const sold = await deliver(
        env,
        "widget",
        event("checkout.session.completed", session({ payment_intent: "pi_w2" }), T0 + DAY),
        "whsec_w",
      )
      expect(sold).toEqual({ status: 200, body: { received: true, outcome: "recorded" } })
      expect(allRows(db)).toMatchObject([
        { id: "pi_w1" },
        { id: "in_1" },
        { id: "pi_w2", rate_bps: 1000, earned_cents: 500 },
      ])
    })

    it("still earns on a renewal", async () => {
      const renewed = await deliver(
        env,
        "club",
        event("invoice.paid", invoice("in_2", T0 + 31 * DAY), T0 + 31 * DAY),
        "whsec_c",
      )
      expect(renewed.body.outcome).toBe("recorded")
      expect(allRows(db)).toMatchObject([
        { id: "pi_w1" },
        { id: "in_1" },
        { id: "in_2", rate_bps: 1500, earned_cents: 300 },
      ])
    })

    it("earns nothing on new sales once its rate is set to 0", async () => {
      configure(acme({ widget: { ...WIDGET, unlisted: true, terms: { ...WIDGET.terms, rateBps: 0 } }, other: WIDGET }))
      const sold = await deliver(
        env,
        "widget",
        event("checkout.session.completed", session({ payment_intent: "pi_w2" }), T0 + DAY),
        "whsec_w",
      )
      expect(sold.body.outcome).toBe("recorded")
      expect(allRows(db).at(-1)).toMatchObject({ id: "pi_w2", rate_bps: 0, earned_cents: 0, amount_cents: 0 })
      expect(allRows(db)[0]).toMatchObject({ id: "pi_w1", rate_bps: 1000, earned_cents: 500 })
    })

    it("pays a partner's own rate over a product rate of 0 until it is cleared", async () => {
      configure(acme({ widget: { ...WIDGET, unlisted: true, terms: { ...WIDGET.terms, rateBps: 0 } }, other: WIDGET }))
      db.raw
        .prepare("INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (1, 'widget', 2500, ?)")
        .run(iso(T0))
      await deliver(
        env,
        "widget",
        event("checkout.session.completed", session({ payment_intent: "pi_w2" }), T0 + DAY),
        "whsec_w",
      )
      expect(allRows(db).at(-1)).toMatchObject({ id: "pi_w2", rate_bps: 2500, earned_cents: 1250 })
      db.raw.prepare("DELETE FROM partner_rates").run()
      await deliver(
        env,
        "widget",
        event("checkout.session.completed", session({ payment_intent: "pi_w3" }), T0 + DAY),
        "whsec_w",
      )
      expect(allRows(db).at(-1)).toMatchObject({ id: "pi_w3", rate_bps: 0, earned_cents: 0 })
    })

    it("still applies a refund to a commission it recorded", async () => {
      expect((await deliver(env, "widget", refund(5400), "whsec_w")).body.outcome).toBe("charge updated")
      expect(allRows(db)[0]).toMatchObject({ id: "pi_w1", state: "reversed", reversed_reason: "refund" })
    })

    it("still checks its events against its own secret", async () => {
      expect((await deliver(env, "widget", refund(5400), "whsec_c")).status).toBe(400)
      expect(allRows(db)[0]).toMatchObject({ id: "pi_w1", state: "held" })
    })
  })

  it("runs the daily job without any terms in the database", async () => {
    await deliver(env, "widget", event("checkout.session.completed", session(), T0), "whsec_w")
    await worker.scheduled(null, { ...env }, { waitUntil() {} })
    expect(allRows(db)).toMatchObject([{ id: "pi_w1", product: "widget" }])
  })
})
