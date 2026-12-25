/** A test referral on real D1: what is noted, twice over, and an untouched ledger. */
import { exports } from "cloudflare:workers"
import { beforeEach, expect, it } from "vitest"
import { latestTest, startTest, testSale, untested } from "../../src/test-referral"
import { all, deliver, resetDb, workerEnv } from "./helpers"

beforeEach(resetDb)

it("follows a code from the site's lookup to a worked-out commission", async () => {
  const code = await startTest(workerEnv, "harbor")
  expect(await exports.PartnerLookup.partner(code)).toEqual({ code, name: "Test referral" })
  const sale = {
    id: "evt_test_1",
    type: "checkout.session.completed",
    created: 1_790_000_000,
    livemode: true,
    data: {
      object: {
        id: "cs_1",
        payment_status: "paid",
        payment_intent: "pi_1",
        client_reference_id: code,
        amount_total: 5000,
        currency: "usd",
        total_details: { amount_tax: 0 },
      },
    },
  }
  for (let i = 0; i < 2; i++)
    expect((await deliver("harbor", sale)).body).toEqual({ received: true, outcome: "test referral" })
  const { events } = (await latestTest(workerEnv, "harbor"))!
  expect(testSale(events)).toMatchObject({ id: "pi_1", seen: { state: "worked" }, takers: [] })
  expect(await untested(workerEnv, ["harbor", "cadence"])).toEqual(["cadence"])
  expect(events.map((e) => e.step).sort()).toEqual(["asked", "event", "sale"])
  expect(await all("SELECT * FROM commissions")).toEqual([])
})

it("keeps the newest twenty sales without a code", async () => {
  await startTest(workerEnv, "harbor")
  for (let i = 0; i < 22; i++) {
    const object = { id: `cs_${i}`, payment_status: "paid", payment_intent: `pi_${i}`, amount_total: 5000 }
    const event = { type: "checkout.session.completed", created: 1_790_000_000, livemode: true, data: { object } }
    expect((await deliver("harbor", { id: `evt_${i}`, ...event })).body.outcome).toBe("no code")
  }
  const { events } = (await latestTest(workerEnv, "harbor"))!
  expect(events.filter((e) => e.step === "uncoded")).toHaveLength(20)
})
