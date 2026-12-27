import { beforeEach, describe, expect, it, vi } from "vitest"
import { planLabel } from "../src/stripe/invoices"
import { allRows } from "./helpers/ledger"
import { DAY, iso, T0 } from "./helpers/stripe-clock"
import { cbInvoice, commission, db, env, evt, send, useWebhookHandler } from "./helpers/stripe-handler"
import { setTerms } from "./helpers/terms"

useWebhookHandler()

describe("planLabel", () => {
  it("labels monthly, yearly and other intervals", () => {
    expect(planLabel("1 × Cadence Family (at $9.00 / month)")).toBe("Cadence Family, monthly")
    expect(planLabel("1 × Cadence Family (at $90.00 / year)")).toBe("Cadence Family, yearly")
    expect(planLabel("1 × Cadence Family (at $3.00 / week)")).toBe("Cadence Family, per week")
  })

  it("tolerates spacing and multi-digit quantities", () => {
    expect(planLabel("  12 ×   Cadence Plus   (at $9.00 /month)  ")).toBe("Cadence Plus, monthly")
    expect(planLabel("1×Cadence(at $9.00/month)")).toBe("Cadence, monthly")
  })

  it("passes other descriptions through, cut to 80 characters", () => {
    expect(planLabel("Cadence Family (at $9.00 / month)")).toBe("Cadence Family (at $9.00 / month)")
    expect(planLabel("1 × Cadence Family (at $9.00 / month) extra")).toBe("1 × Cadence Family (at $9.00 / month) extra")
    expect(planLabel("x × Plan (at $9.00 / month)")).toBe("x × Plan (at $9.00 / month)")
    expect(planLabel("Promo 2 × Plan (at $9.00 / month)")).toBe("Promo 2 × Plan (at $9.00 / month)")
    expect(planLabel("Something else")).toBe("Something else")
    expect(planLabel("a".repeat(100))).toBe("a".repeat(80))
  })

  it("is null for a missing or empty description", () => {
    expect(planLabel(null)).toBeNull()
    expect(planLabel("")).toBeNull()
  })
})

describe("Cadence invoices", () => {
  const paid = async (inv: Record<string, unknown>, created = T0) =>
    (await send("cadence", evt("invoice.paid", inv, created))).body.outcome

  it("records the sale with its plan, customer, payment and dates", async () => {
    expect(
      await paid(cbInvoice("in_1", { currency: "EUR", charge: { id: "ch_9" }, payment_intent: { id: "pi_9" } })),
    ).toBe("recorded")
    expect(commission("in_1")).toMatchObject({
      product: "cadence",
      plan: "Cadence Family, monthly",
      customer_ref: "cus_cb",
      charge_id: "ch_9",
      payment_intent: "pi_9",
      basis_cents: 1000,
      currency: "eur",
      paid_at: iso(T0),
      window_at: iso(T0),
    })
  })

  it("defaults the currency to usd", async () => {
    await paid(cbInvoice("in_1", { currency: undefined }))
    expect(commission("in_1").currency).toBe("usd")
  })

  it("ignores an invoice with no id or nothing paid", async () => {
    expect(await paid(cbInvoice("", {}))).toBe("ignored")
    expect(await paid(cbInvoice("in_1", { amount_paid: null }))).toBe("ignored")
    expect(await paid(cbInvoice("in_1", { amount_paid: -100 }))).toBe("ignored")
  })

  it("records an invoice with one cent paid", async () => {
    expect(await paid(cbInvoice("in_1", { amount_paid: 1 }))).toBe("recorded")
  })

  it("reads the code from the pre-2025 subscription_details when parent has none", async () => {
    const inv = cbInvoice("in_1", {
      parent: { quote_details: null },
      subscription_details: { metadata: { referral_code: "sarah" } },
    })
    expect(await paid(inv)).toBe("recorded")
  })

  it('answers "no code" when neither place has a usable code', async () => {
    expect(await paid(cbInvoice("in_2", { parent: null, subscription_details: null }))).toBe("no code")
    expect(
      await paid(cbInvoice("in_3", { parent: { subscription_details: { metadata: { referral_code: "x" } } } })),
    ).toBe("no code")
  })

  it("uses the whole pre-tax total when paid in full or when total is missing", async () => {
    await paid(cbInvoice("in_1", { total: undefined, amount_paid: 500 }))
    expect(commission("in_1").basis_cents).toBe(1000)
    await paid(cbInvoice("in_2", { total: 1080, amount_paid: 2000, customer: "cus_2" }))
    expect(commission("in_2").basis_cents).toBe(1000)
  })

  it("scales the pre-tax total by the share of the invoice that was paid", async () => {
    await paid(cbInvoice("in_3", { total: 1080, amount_paid: 540 }))
    expect(commission("in_3").basis_cents).toBe(500)
  })

  it("takes the paid time from status_transitions, else the event", async () => {
    await paid(cbInvoice("in_1", { status_transitions: { paid_at: T0 + 100 }, lines: { data: [] } }), T0 + 999)
    expect(commission("in_1")).toMatchObject({
      paid_at: iso(T0 + 100),
      window_at: iso(T0 + 100),
      plan: "Subscription",
    })
    expect(commission("in_1").payable_at).toBe(iso(T0 + 100 + 60 * DAY))
    await paid(cbInvoice("in_2", { status_transitions: null, lines: undefined }), T0 + 999)
    expect(commission("in_2")).toMatchObject({
      paid_at: iso(T0 + 999),
      window_at: iso(T0 + 999),
      plan: "Subscription",
    })
  })

  it("windows from the paid time when the line has no period", async () => {
    await paid(cbInvoice("in_1", { lines: { data: [{ amount: 1080, description: "1 × A (at $1.00 / month)" }] } }))
    expect(commission("in_1").window_at).toBe(iso(T0))
  })

  describe("choosing the line", () => {
    const line = (amount: number, plan: string, start: number, extra: Record<string, unknown> = {}) => ({
      amount,
      description: `1 × ${plan} (at $1.00 / month)`,
      period: { start },
      ...extra,
    })
    const choose = async (data: unknown[]) => {
      await paid(cbInvoice("in_l", { lines: { data } }))
      return commission("in_l")
    }

    it("skips a positive proration line flagged the pre-2025 way", async () => {
      const c = await choose([line(300, "Old", T0 - 10 * DAY, { proration: true }), line(900, "New", T0)])
      expect(c).toMatchObject({ plan: "New, monthly", window_at: iso(T0) })
    })

    it("skips a positive proration line flagged under parent.subscription_item_details", async () => {
      const c = await choose([
        line(300, "Old", T0 - 10 * DAY, { parent: { subscription_item_details: { proration: true } } }),
        line(900, "New", T0),
      ])
      expect(c).toMatchObject({ plan: "New, monthly", window_at: iso(T0) })
    })

    it("doesn't count a line as proration unless the flag is true", async () => {
      const c = await choose([
        line(300, "First", T0 - DAY, {
          proration: false,
          parent: { subscription_item_details: { proration: false } },
        }),
        line(900, "Second", T0),
      ])
      expect(c.plan).toBe("First, monthly")
    })

    it("skips credit and zero lines", async () => {
      const c = await choose([line(-500, "Credit", T0 - DAY), line(0, "Free", T0 - DAY), line(900, "Paid", T0)])
      expect(c.plan).toBe("Paid, monthly")
    })

    it("falls back to a positive proration line when that is all there is", async () => {
      const c = await choose([line(-500, "Credit", T0 - DAY), line(300, "Prorated", T0 - 2 * DAY, { proration: true })])
      expect(c).toMatchObject({ plan: "Prorated, monthly", window_at: iso(T0 - 2 * DAY) })
    })

    it("falls back to the first line when none is positive", async () => {
      const c = await choose([line(-5, "Neg", T0 - 2 * DAY), line(0, "Zero", T0 - DAY)])
      expect(c).toMatchObject({ plan: "Neg, monthly", window_at: iso(T0 - 2 * DAY) })
    })

    it("passes over lines that aren't objects", async () => {
      expect(await choose([null, line(900, "Paid", T0)])).toMatchObject({ plan: "Paid, monthly" })
    })

    const fee = { amount: 500, description: "Setup fee", period: { start: T0 - 40 * DAY } }

    it("prefers the subscription's own line to a one-off item listed first", async () => {
      expect(
        await choose([fee, line(900, "Family", T0, { parent: { type: "subscription_item_details" } })]),
      ).toMatchObject({ plan: "Family, monthly", window_at: iso(T0) })
    })

    it("prefers the subscription's line when flagged by the pre-2025 type field", async () => {
      expect(
        await choose([{ ...fee, type: "invoiceitem" }, line(900, "Family", T0, { type: "subscription" })]),
      ).toMatchObject({ plan: "Family, monthly", window_at: iso(T0) })
    })

    it("takes the first charged line when none is marked as the subscription's", async () => {
      expect(await choose([line(500, "First", T0 - DAY), line(900, "Second", T0)])).toMatchObject({
        plan: "First, monthly",
      })
    })

    it("takes a plain line over a subscription's proration line", async () => {
      const c = await choose([
        line(300, "Old", T0 - 10 * DAY, { proration: true, type: "subscription" }),
        line(900, "New", T0, { parent: { type: "invoice_item_details" } }),
      ])
      expect(c).toMatchObject({ plan: "New, monthly" })
    })

    it("passes over lines that aren't objects when falling back to a proration line", async () => {
      expect(await choose([null, line(300, "Prorated", T0, { proration: true })])).toMatchObject({
        plan: "Prorated, monthly",
      })
    })
  })

  it("counts a self-referral from the invoice's customer email", async () => {
    expect(await paid(cbInvoice("in_1", { customer_email: "Sarah@Example.com" }))).toBe("self_referral")
  })

  it("records an invoice that has no customer", async () => {
    expect(await paid(cbInvoice("in_1", { customer: null }))).toBe("recorded")
    expect(commission("in_1").customer_ref).toBeNull()
  })

  describe("finding the payment", () => {
    beforeEach(() => {
      env.STRIPE_KEY_CADENCE = "rk_test_x"
    })
    const reply = (body: unknown, status = 200) =>
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status }))

    it("asks Stripe for the invoice's paid payment, with the restricted key", async () => {
      const f = reply({ data: [{ payment: { payment_intent: { id: "pi_found" }, charge: { id: "ch_found" } } }] })
      expect(await paid(cbInvoice("in/1", { payment_intent: null }))).toBe("recorded")
      expect(f).toHaveBeenCalledTimes(1)
      const [url, init] = f.mock.calls[0] as [string, RequestInit]
      expect(url).toBe("https://api.stripe.com/v1/invoice_payments?invoice=in%2F1&status=paid&limit=100")
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer rk_test_x")
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(commission("in/1")).toMatchObject({ payment_intent: "pi_found", charge_id: "ch_found" })
    })

    it("records each payment of an invoice settled by two, with its share", async () => {
      reply({
        data: [
          { amount_paid: 270, payment: { payment_intent: "pi_a" } },
          { amount_paid: 810, payment: { payment_intent: "pi_b" } },
        ],
      })
      expect(await paid(cbInvoice("in_1", { payment_intent: null }))).toBe("recorded")
      expect(commission("in_1")).toMatchObject({ payment_intent: "pi_a", basis_cents: 250 })
      expect(commission("in_1:pay:2")).toMatchObject({ payment_intent: "pi_b", basis_cents: 750 })
    })

    it("follows every page of an invoice's payments", async () => {
      const pay = (n: number) => ({ id: `inpay_${n}`, amount_paid: 10, payment: { payment_intent: `pi_${n}` } })
      const all = Array.from({ length: 101 }, (_, i) => pay(i))
      const f = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        const after = new URL(String(url)).searchParams.get("starting_after")
        const from = after === null ? 0 : all.findIndex((p) => p.id === after) + 1
        return new Response(JSON.stringify({ data: all.slice(from, from + 100), has_more: from + 100 < all.length }))
      })
      expect(await paid(cbInvoice("in_1", { payment_intent: null }))).toBe("recorded")
      expect(f).toHaveBeenCalledTimes(2)
      expect(String(f.mock.calls[1]![0])).toContain("&starting_after=inpay_99")
      expect(allRows(db).map((r) => r.payment_intent)).toContain("pi_100")
      expect(allRows(db)).toHaveLength(101)
    })

    it("fails for a retry when a further page can't be read", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
        String(url).includes("starting_after")
          ? new Response("{}", { status: 500 })
          : new Response(
              JSON.stringify({ data: [{ id: "inpay_1", payment: { payment_intent: "pi_1" } }], has_more: true }),
            ),
      )
      const inv = cbInvoice("in_1", { payment_intent: null })
      expect((await send("cadence", evt("invoice.paid", inv))).status).toBe(500)
      expect(allRows(db)).toHaveLength(0)
    })

    it("fails for a retry when a page gives no id to continue from", async () => {
      for (const data of [[], [{ payment: { payment_intent: "pi_1" } }]]) {
        const f = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(async () => new Response(JSON.stringify({ data, has_more: true })))
          .mockImplementation(async () => new Response(JSON.stringify({ data: [], has_more: false })))
        f.mockClear()
        const inv = cbInvoice("in_1", { payment_intent: null })
        expect((await send("cadence", evt("invoice.paid", inv))).status).toBe(500)
        expect(f).toHaveBeenCalledTimes(1)
      }
      expect(allRows(db)).toHaveLength(0)
    })

    it("doesn't ask when the invoice names a charge or payment intent", async () => {
      const f = reply({ data: [] })
      await paid(cbInvoice("in_1", { payment_intent: null, charge: "ch_1" }))
      await paid(cbInvoice("in_2", { payment_intent: "pi_2", customer: "cus_2" }))
      expect(f).not.toHaveBeenCalled()
      expect(commission("in_1")).toMatchObject({ charge_id: "ch_1", payment_intent: null })
    })

    it("asks when paid_out_of_band is anything but true", async () => {
      const f = reply({ data: [{ payment: { payment_intent: "pi_f" } }] })
      await paid(cbInvoice("in_1", { payment_intent: null, paid_out_of_band: false }))
      expect(f).toHaveBeenCalledTimes(1)
    })

    it("doesn't ask for a sale that won't earn", async () => {
      const f = reply({ data: [] })
      expect(
        await paid(
          cbInvoice("in_1", {
            payment_intent: null,
            parent: { subscription_details: { metadata: { referral_code: "nobody" } } },
          }),
        ),
      ).toBe("unknown_code")
      expect(f).not.toHaveBeenCalled()
    })

    const inv = cbInvoice("in_1", { payment_intent: null })

    it("fails for a retry without the restricted key", async () => {
      delete env.STRIPE_KEY_CADENCE
      const f = reply({ data: [{ payment: { payment_intent: "pi_x" } }] })
      expect((await send("cadence", evt("invoice.paid", inv))).status).toBe(500)
      expect(f).not.toHaveBeenCalled()
      expect(console.error).toHaveBeenLastCalledWith(
        expect.any(String),
        "STRIPE_KEY_CADENCE is not set, so the invoice's payment can't be looked up",
      )
      expect(allRows(db)).toHaveLength(0)
    })

    it("fails for a retry when Stripe answers with an error", async () => {
      reply({}, 404)
      expect((await send("cadence", evt("invoice.paid", inv))).status).toBe(500)
      expect(console.error).toHaveBeenLastCalledWith(expect.any(String), "Stripe returned 404 for the payments of in_1")
      expect(allRows(db)).toHaveLength(0)
    })

    it("fails for a retry when Stripe lists no paid payment", async () => {
      reply({ data: [] })
      expect((await send("cadence", evt("invoice.paid", inv))).status).toBe(500)
      expect(console.error).toHaveBeenLastCalledWith(expect.any(String), "no paid payment found for in_1")
      reply({})
      expect((await send("cadence", evt("invoice.paid", inv))).status).toBe(500)
      expect(console.error).toHaveBeenLastCalledWith(expect.any(String), "no paid payment found for in_1")
      reply({ data: [{}] })
      expect((await send("cadence", evt("invoice.paid", inv))).status).toBe(500)
      expect(console.error).toHaveBeenLastCalledWith(expect.any(String), "no paid payment found for in_1")
      expect(allRows(db)).toHaveLength(0)
    })

    it("records a payment with neither intent nor charge", async () => {
      reply({ data: [{ payment: { type: "payment_record", payment_record: "pr_1" } }] })
      expect(await paid(cbInvoice("in_1", { payment_intent: null }))).toBe("recorded")
      expect(commission("in_1")).toMatchObject({ payment_intent: null, charge_id: null })
    })
  })
})

describe("Cadence invoices, on terms beyond a rate for some months", () => {
  const deliver = async (e: object) => (await send("cadence", e)).body.outcome
  const events = () => allRows(db, "events").length

  it("earns a fixed amount on what Stripe sends", async () => {
    setTerms("cadence", { amounts: { usd: 1500 }, months: 12, holdDays: 60 })
    expect(await deliver(evt("invoice.paid", cbInvoice("in_1")))).toBe("recorded")
    expect(commission("in_1")).toMatchObject({ basis_cents: 1000, rate_bps: 0, fixed_cents: 1500, amount_cents: 1500 })
  })

  it("leaves a sale in a currency with no amount to be sent again once there is one", async () => {
    setTerms("cadence", { amounts: { usd: 1500 }, months: 12, holdDays: 60 })
    const eur = evt("invoice.paid", cbInvoice("in_1", { currency: "eur" }))
    expect(await deliver(eur)).toBe("no_amount")
    expect(events()).toBe(0)
    expect(allRows(db, "unrecorded").map((r) => [r.product, r.sale, r.code])).toEqual([["cadence", "in_1", "sarah"]])
    setTerms("cadence", { amounts: { usd: 1500, eur: 1400 }, months: 12, holdDays: 60 })
    expect(await deliver(eur)).toBe("recorded")
    expect(commission("in_1")).toMatchObject({ currency: "eur", amount_cents: 1400 })
    expect(allRows(db, "unrecorded")).toEqual([])
  })

  it("pays a fixed amount for a billing period, and not for a change within one", async () => {
    setTerms("cadence", { amounts: { usd: 500 }, months: 12, holdDays: 60 })
    const invoice = (id: string, reason: string | undefined, paid = 60) =>
      evt(
        "invoice.paid",
        cbInvoice(id, { amount_paid: paid, total: paid, total_excluding_tax: paid, billing_reason: reason }),
      )
    expect(await deliver(invoice("in_1", "subscription_create", 1000))).toBe("recorded")
    expect(await deliver(invoice("in_2", "subscription_cycle"))).toBe("recorded")
    const seat = invoice("in_seat", "subscription_update")
    for (const reason of [
      "subscription_update",
      "automatic_pending_invoice_item_invoice",
      "manual",
      "subscription_threshold",
      "subscription",
      undefined,
    ])
      expect(await deliver(invoice("in_seat", reason)), reason).toBe("between_periods")
    const eur = evt("invoice.paid", cbInvoice("in_eur", { currency: "eur", billing_reason: "subscription_update" }))
    expect(await deliver(eur)).toBe("between_periods")
    // A subscription line that isn't a proration starts a period.
    const sub = (proration: boolean) => ({
      amount: 60,
      period: { start: T0 },
      parent: { type: "subscription_item_details", subscription_item_details: { proration } },
    })
    const lines = (id: string, reason: string, data: object[]) =>
      evt("invoice.paid", cbInvoice(id, { billing_reason: reason, lines: { data } }))
    expect(await deliver(lines("in_seat", "subscription_update", [sub(true)]))).toBe("between_periods")
    const old = { amount: 60, period: { start: T0 }, type: "subscription", proration: true }
    expect(await deliver(lines("in_seat", "subscription_update", [old]))).toBe("between_periods")
    const free = { ...sub(false), amount: 0 }
    expect(await deliver(lines("in_seat", "subscription_update", [free, sub(true)]))).toBe("between_periods")
    expect(await deliver(lines("in_seat", "subscription_threshold", [sub(false)]))).toBe("between_periods")
    expect(await deliver(lines("in_3", "subscription_update", [sub(true), sub(false)]))).toBe("recorded")
    db.raw.exec("DELETE FROM commissions WHERE id = 'in_3'")
    expect(events()).toBe(3)
    expect(allRows(db, "unrecorded")).toEqual([])
    expect(allRows(db).map((r) => [r.id, r.amount_cents])).toEqual([
      ["in_1", 500],
      ["in_2", 500],
    ])
    setTerms("cadence", { rateBps: 2000, months: 12, holdDays: 60 })
    expect(await deliver(seat)).toBe("recorded")
    expect(commission("in_seat")).toMatchObject({ basis_cents: 60, amount_cents: 12 })
  })

  it("pays the first payment only, and not a free trial's invoice before it", async () => {
    setTerms("cadence", { amounts: { usd: 1500 }, payments: 1, holdDays: 60 })
    const period = (start: number) => ({ lines: { data: [{ amount: 1080, period: { start } }] } })
    const trial = cbInvoice("in_0", { amount_paid: 0, total: 0, total_excluding_tax: 0, ...period(T0) })
    expect(await deliver(evt("invoice.paid", trial))).toBe("ignored")
    expect(await deliver(evt("invoice.paid", cbInvoice("in_1", period(T0 + 14 * DAY)), T0 + 14 * DAY))).toBe("recorded")
    const renewal = evt("invoice.paid", cbInvoice("in_2", period(T0 + 44 * DAY)), T0 + 44 * DAY)
    expect(await deliver(renewal)).toBe("outside_window")
    // Not marked as handled: it is recorded if it is sent again after the terms change.
    expect(events()).toBe(1)
    expect(allRows(db).map((r) => [r.id, r.amount_cents, r.window_payments])).toEqual([["in_1", 1500, 1]])
    setTerms("cadence", { amounts: { usd: 1500 }, months: 12, holdDays: 60 })
    expect(await deliver(renewal)).toBe("recorded")
  })
})
