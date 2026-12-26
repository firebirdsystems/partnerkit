/** Accepting terms, partner emails and final payouts on real D1, whose SQLite and batches could differ from Node's. */
import { env } from "cloudflare:test"
import { afterEach, beforeEach, expect, it } from "vitest"
import { acceptInPortal, acceptances } from "../../src/agreement"
import { recordPayout } from "../../src/commissions"
import { configure, program } from "../../src/config"
import { audienceSize, createNotice, sendNotice } from "../../src/notices"
import type { SessionPartner } from "../../src/partner-data"
import { addPartner, all, insertCommission, isoIn, resetDb, workerEnv } from "./helpers"

const EXAMPLE = program()
const agreement = { url: "https://works.example/terms", version: "v1" }
beforeEach(async () => {
  await resetDb()
  configure({ ...EXAMPLE, agreement })
})
afterEach(() => void configure(EXAMPLE))

it("records an acceptance, then emails only the partner who hasn't accepted, once", async () => {
  const id = await addPartner("sarah")
  await addPartner("benny")
  await env.DB.prepare("INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES ('s1', ?, ?, ?)")
    .bind(id, isoIn(0), isoIn(1))
    .run()
  const sarah: SessionPartner = { id, name: "Sarah", email: "sarah@example.com", paypal_email: null, session: "s1" }
  const form: Record<string, string> = { version: "v1", agree: "1" }
  const accept = (p: SessionPartner) => acceptInPortal(workerEnv, p, (k) => form[k] ?? "")
  expect((await accept({ ...sarah, session: "ended" })).status).toBe(403)
  expect((await accept(sarah)).status).toBe(303)
  expect((await accept(sarah)).status).toBe(303)
  expect(await acceptances(workerEnv, id)).toHaveLength(1)

  expect(await audienceSize(workerEnv, "unaccepted")).toBe(1)
  expect(await audienceSize(workerEnv, "active")).toBe(2)
  const sent: string[] = []
  const mail = {
    ...workerEnv,
    EMAIL_FROM: "partners@works.example",
    EMAIL: { send: async (m: { to: string | string[] }) => (sent.push(String(m.to)), { messageId: "" }) },
  }
  const notice = { id: "n1", subject: "S", body: "B", audience: "unaccepted" as const, admin: "a@works.example" }
  await createNotice(mail, notice)
  await createNotice(mail, notice)
  await Promise.all([sendNotice(mail, "n1"), sendNotice(mail, "n1")])
  expect(sent).toEqual(["benny@example.com"])
  expect(await all("SELECT state, email FROM notice_recipients")).toEqual([
    { state: "sent", email: "benny@example.com" },
  ])
})

it("stores a notice's recipients once, though it had none the first time", async () => {
  const notice = { id: "n1", subject: "S", body: "B", audience: "active" as const, admin: "a@works.example" }
  await createNotice(workerEnv, notice)
  await addPartner("sarah")
  await createNotice(workerEnv, notice)
  expect(await all("SELECT partner_id FROM notice_recipients")).toEqual([])
  await createNotice(workerEnv, { ...notice, id: "n2" })
  expect(await all("SELECT notice_id FROM notice_recipients")).toEqual([{ notice_id: "n2" }])
})

it("records a final payout under the minimum once nothing is held", async () => {
  const id = await addPartner("sarah", undefined, "disabled")
  await insertCommission({ id: "a", partner_id: id, state: "payable", amount_cents: 700 })
  await insertCommission({ id: "b", partner_id: id, state: "held", amount_cents: 100 })
  expect((await recordPayout(workerEnv, id, "usd", "TX1", "a", 700)).ok).toBe(false)
  await env.DB.prepare("UPDATE commissions SET state = 'reversed' WHERE id = 'b'").run()
  expect(await recordPayout(workerEnv, id, "usd", "TX1", "a", 700)).toMatchObject({ ok: true, amountCents: 700 })
})
