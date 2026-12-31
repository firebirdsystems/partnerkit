/** Emails from the owner to every partner. */
import { EMAIL_GROUP, EMAIL_RUN } from "../src/email-run"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program } from "../src/config"
import { noticeAction } from "../src/admin/notices"
import { noticeEmail, resumeNotices, sendNotice, stopNotice } from "../src/notices"
import worker from "../src/service"
import { sendSummary } from "../src/summary"
import { location, setupAdmin } from "./helpers/admin-harness"

const EXAMPLE = program()
const t = setupAdmin()
afterEach(() => {
  configure(EXAMPLE)
  vi.useRealTimers()
})

const ID = "abcdefghjkmnpqrstuvw"
const DRAFT = { subject: "New terms", body: "Hello.\r\n\r\nRead:\r\nhttps://works.example/terms", audience: "active" }
const send = (form: Record<string, string> = {}) =>
  t.post("/admin/email", {
    ...DRAFT,
    id: ID,
    step: "send",
    version: form.audience === "unaccepted" ? (program().agreement?.version ?? "") : "",
    ...form,
  })
const crowd = (n: number) => {
  for (let i = 1; i <= n; i++) t.partner({ name: `P${i}`, email: `p${i}@example.com` })
}
const states = () =>
  Object.fromEntries(
    (
      t.db.raw.prepare("SELECT state, COUNT(*) AS n FROM notice_recipients GROUP BY state").all() as {
        state: string
        n: number
      }[]
    ).map((r) => [r.state, r.n]),
  )
const to = () => t.email.sent.map((m) => m.to)
/** Runs `before` ahead of each email, which isn't sent if it throws. Returns a function that ends this. */
function beforeEmail(before: (to: string) => unknown) {
  const works = t.email.send
  t.email.send = async (m) => {
    await before(String(m.to))
    return works(m)
  }
  return () => void (t.email.send = works)
}
const refuse = (...addresses: string[]) =>
  beforeEmail((address) => {
    if (addresses.includes(address)) throw new Error("refused")
  })

describe("writing a notice", () => {
  it("previews without sending", async () => {
    crowd(2)
    t.partner({ name: "Gone", email: "gone@example.com", status: "disabled" })
    t.partner({ name: "New", email: "new@example.com", status: "pending" })
    const html = await (await t.post("/admin/email", DRAFT)).text()
    expect(html).toContain("Send to 2 partners")
    expect(html).toContain("Hi Sarah,")
    expect(html).toContain(`<a href="https://works.example/terms"`)
    expect(html).toMatch(/name="id" value="[a-z0-9]{20}"/)
    expect(t.email.sent).toEqual([])
    expect(states()).toEqual({})
  })

  it("escapes what was typed, and Edit gives it back", async () => {
    crowd(1)
    const draft = { ...DRAFT, subject: `"<b>`, body: "</textarea><script>" }
    const preview = await (await t.post("/admin/email", draft)).text()
    expect(preview).not.toContain("<script>")
    const edit = await (await t.post("/admin/email", { ...draft, step: "edit" })).text()
    expect(edit).toContain("&#60;/textarea&#62;&#60;script&#62;</textarea>")
  })

  it.each([
    [{ subject: "" }, "Give it a subject"],
    [{ subject: "a\nb" }, "Give it a subject"],
    [{ body: "" }, "Write a message"],
    [{ body: "x".repeat(3001) }, "Write a message"],
    [{ body: "- (say what changed, and from when)" }, "Replace"],
    [{ audience: "unaccepted" }, "Choose who"],
    [{ audience: "" }, "Choose who"],
  ])("refuses %j, even at the last step", async (form, message) => {
    crowd(1)
    expect(await (await send(form)).text()).toContain(message)
    expect(t.email.sent).toEqual([])
  })

  it("says when no one matches or email isn't set up", async () => {
    expect(await (await t.post("/admin/email", DRAFT)).text()).toContain("No partner matches")
    delete t.env.EMAIL
    expect((await t.get("/admin/email")).html).toContain("Email isn't set up")
    expect(location(await send()).err).toContain("nothing was sent")
  })

  it("starts a notice about new terms from the agreement", async () => {
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v2" } })
    const { html } = await t.get("/admin/email?about=terms")
    expect(html).toContain("https://works.example/terms")
    expect(html).toContain("https://partners.works.example/portal")
    expect(html).toContain('<option value="unaccepted" selected>')
  })
})

describe("sending a notice", () => {
  it("emails each active partner by name, separately", async () => {
    crowd(2)
    t.partner({ name: "Gone", email: "gone@example.com", status: "disabled" })
    t.env.ADMIN_EMAIL = "owner@works.example"
    expect(location(await send()).path).toBe(`/admin/email/${ID}`)
    expect(to()).toEqual(["p1@example.com", "p2@example.com"])
    expect(t.email.sent[0]).toMatchObject({ subject: "New terms", replyTo: "owner@works.example" })
    expect(t.email.sent[0].text).toBe(
      "Hi P1,\n\nHello.\n\nRead:\n\nhttps://works.example/terms\n\nYou're getting this because you're a partner of Example Works.\n",
    )
    expect((await t.get("/admin/email")).html).toContain("2 of 2")
    expect((await t.get(`/admin/email/${ID}`)).html).not.toContain("Send the next ones")
  })

  it("isn't sent twice by a double click, nor to partners added since", async () => {
    crowd(2)
    await Promise.all([send(), send()])
    t.partner({ name: "Late", email: "late@example.com" })
    await send()
    expect(to().sort()).toEqual(["p1@example.com", "p2@example.com"])
  })

  it("adds no one when a notice that had no one to go to is sent again", async () => {
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v2" } })
    crowd(1)
    // Accepted between the preview and Send.
    t.db.raw.prepare("INSERT INTO agreements VALUES (1, 'v2', 'u', 'e', 'x', 'portal')").run()
    await send({ audience: "unaccepted" })
    t.partner({ name: "Late", email: "late@example.com" })
    await send({ audience: "unaccepted" })
    expect(to()).toEqual([])
    expect(states()).toEqual({})
  })

  it("reaches only those who haven't accepted, if asked", async () => {
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v2" } })
    crowd(3)
    const add = t.db.raw.prepare("INSERT INTO agreements VALUES (?, ?, 'u', 'e', 'x', 'portal')")
    add.run(1, "v2")
    add.run(2, "v1")
    await send({ audience: "unaccepted" })
    expect(to()).toEqual(["p2@example.com", "p3@example.com"])
  })

  it("sends nothing if the terms changed after the preview", async () => {
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v3" } })
    crowd(3)
    const preview = await (await t.post("/admin/email", { ...DRAFT, audience: "unaccepted" })).text()
    expect(preview).toContain('name="version" value="v3"')
    expect(await (await send({ audience: "unaccepted", version: "v2" })).text()).toContain("changed after the preview")
    expect(t.email.sent).toEqual([])
  })

  it("goes out a run at a time, by hand or by the daily run, skipping partners disabled since", async () => {
    crowd(EMAIL_RUN * 2 + 5)
    await send()
    expect(states()).toEqual({ sent: EMAIL_RUN, waiting: EMAIL_RUN + 5 })
    t.db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(EMAIL_RUN * 2 + 5)
    await t.post(`/admin/email/${ID}`, { step: "more" })
    expect(states()).toEqual({ sent: EMAIL_RUN * 2, waiting: 4, skipped: 1 })
    await resumeNotices(t.env)
    expect(states()).toEqual({ sent: EMAIL_RUN * 2 + 4, skipped: 1 })
    expect(new Set(to()).size).toBe(EMAIL_RUN * 2 + 4)
  })

  it("finishes the oldest notice first, one to a daily run", async () => {
    crowd(EMAIL_RUN + 1)
    await send()
    t.db.raw.prepare("UPDATE notices SET created_at = '2020-01-01T00:00:00.000Z'").run()
    await send({ id: "b".repeat(20) })
    t.email.sent.length = 0
    const waiting = () => t.db.raw.prepare("SELECT notice_id FROM notice_recipients WHERE state = 'waiting'").all()
    await resumeNotices(t.env)
    expect(waiting()).toEqual([{ notice_id: "b".repeat(20) }])
    await resumeNotices(t.env)
    expect(waiting()).toEqual([])
    expect(t.email.sent).toHaveLength(2)
  })

  it("moves on in the same daily run from notices with no one left to email", async () => {
    const terms = (version: string) =>
      configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version } })
    crowd(EMAIL_RUN + 3)
    terms("v2")
    await send({ audience: "unaccepted" })
    await send({ id: "b".repeat(20) })
    await send({ id: "c".repeat(20) })
    const at = t.db.raw.prepare("UPDATE notices SET created_at = ? WHERE id = ?")
    for (const [i, id] of [ID, "b".repeat(20), "c".repeat(20)].entries()) at.run(`2027-01-0${i + 1}`, id)
    // The first is about other terms than the deployed ones. The second has only what a cut-off run left.
    terms("v3")
    t.db.raw
      .prepare(
        "UPDATE notice_recipients SET state = 'sending', tried_at = '2020-01-01' WHERE state = 'waiting' AND notice_id = ?",
      )
      .run("b".repeat(20))
    t.email.sent.length = 0
    const prepare = vi.spyOn(t.db, "prepare")
    await resumeNotices(t.env)
    expect(t.email.sent).toHaveLength(3)
    expect(states()).toEqual({ sent: EMAIL_RUN * 3 + 3, waiting: 3, failed: 3 })
    expect(prepare.mock.calls.length).toBeLessThan(15)
  })

  it("doesn't try the next notice once requests run out", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(EMAIL_RUN + 1)
    await send()
    await send({ id: "b".repeat(20) })
    const refused = vi.fn(() => {
      throw new Error("Too many subrequests.")
    })
    beforeEmail(refused)
    await resumeNotices(t.env)
    expect(refused).toHaveBeenCalledTimes(1)
    expect(states()).toEqual({ sent: EMAIL_RUN * 2, waiting: 2 })
  })

  it("goes out as many at a time as the config says", async () => {
    configure({ ...program(), emailsPerRun: 30 })
    crowd(70)
    await send()
    expect(states()).toEqual({ sent: 30, waiting: 40 })
    expect((await t.get(`/admin/email/${ID}`)).html).toContain("Up to 30 go at a time.")
    await resumeNotices(t.env)
    expect(states()).toEqual({ sent: 60, waiting: 10 })
  })

  it("starts no more emails once a run has gone on too long", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    crowd(5)
    beforeEmail(() => vi.advanceTimersByTime(10_000))
    await send()
    expect(states()).toEqual({ sent: 2, waiting: 3 })
  })

  it("carries on if the admin leaves while it is sending", async () => {
    crowd(1)
    const kept: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => void kept.push(p) }
    const form: Record<string, string> = { ...DRAFT, id: ID, step: "send" }
    const field = Object.assign((k: string) => form[k] ?? "", {
      has: (k: string) => k in form,
      keys: () => Object.keys(form),
    })
    await noticeAction(t.env, ctx, "a@works.example", field)
    expect(kept).toHaveLength(1)
  })

  it("tries a refused address once, tells the owner, and sends again only when asked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(2)
    const accept = refuse("p1@example.com")
    await send()
    await resumeNotices(t.env)
    expect(states()).toEqual({ sent: 1, failed: 1 })
    expect((await t.get(`/admin/email/${ID}`)).html).toContain("p1@example.com")
    accept()
    t.env.ADMIN_EMAIL = "owner@works.example"
    await sendSummary(t.env)
    expect(t.email.sent.at(-1)!.text).toContain('- "New terms", to 1 partner')
    // Told once.
    const told = t.email.sent.length
    await sendSummary(t.env, new Date(Date.now() + 8 * 86_400_000).toISOString())
    expect(t.email.sent).toHaveLength(told)
    await t.post(`/admin/email/${ID}`, { step: "retry" })
    expect(states()).toEqual({ sent: 2 })
  })

  it("tries everyone once in a run, so bad addresses don't stop the rest", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(8)
    refuse("p1@example.com", "p2@example.com", "p3@example.com", "p4@example.com")
    await send()
    expect(states()).toEqual({ sent: 4, failed: 4 })
  })

  it("skips partners who are disabled or accept the terms before their turn", async () => {
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v2" } })
    crowd(EMAIL_RUN + 3)
    await send({ audience: "unaccepted" })
    t.db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(EMAIL_RUN + 1)
    t.db.raw.prepare("INSERT INTO agreements VALUES (?, 'v2', 'u', 'e', 'x', 'portal')").run(EMAIL_RUN + 2)
    await resumeNotices(t.env)
    expect(states()).toEqual({ sent: EMAIL_RUN + 1, skipped: 2 })
  })

  it("skips partners who become ineligible while earlier emails of the same run go out", async () => {
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v2" } })
    crowd(EMAIL_GROUP + 4)
    beforeEmail((address) => {
      if (address !== "p2@example.com") return
      t.db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").run(EMAIL_GROUP + 1)
      t.db.raw.prepare("INSERT INTO agreements VALUES (?, 'v2', 'u', 'e', 'x', 'portal')").run(EMAIL_GROUP + 3)
    })
    await send({ audience: "unaccepted" })
    expect(states()).toEqual({ sent: EMAIL_GROUP + 2, skipped: 2 })
    expect(to()).not.toContain(`p${EMAIL_GROUP + 1}@example.com`)
    expect(to()).not.toContain(`p${EMAIL_GROUP + 3}@example.com`)
  })

  it("holds a notice while other terms than those it is about are deployed", async () => {
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v2" } })
    crowd(EMAIL_RUN + 3)
    await send({ audience: "unaccepted" })
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v3" } })
    await resumeNotices(t.env)
    expect(location(await t.post(`/admin/email/${ID}`, { step: "more" })).err).toContain("isn't the current one")
    expect(states()).toEqual({ sent: EMAIL_RUN, waiting: 3 })
    const { html } = await t.get(`/admin/email/${ID}`)
    expect(html).toContain("No more go out unless it is again")
    expect(html).not.toContain("Send the next ones")
    // A rolled back deploy, made again.
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v2" } })
    await resumeNotices(t.env)
    expect(states()).toEqual({ sent: EMAIL_RUN + 3 })
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v3" } })
    expect((await t.get(`/admin/email/${ID}`)).html).not.toContain("No more go out")
  })

  it("doesn't retry a held notice, and keeps its failed ones and its stop", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v2" } })
    crowd(2)
    refuse("p1@example.com")
    await send({ audience: "unaccepted" })
    await stopNotice(t.env, ID)
    configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version: "v3" } })
    const { html } = await t.get(`/admin/email/${ID}`)
    expect(html).toContain("No more go out unless it is again")
    expect(html).toContain("p1@example.com")
    expect(html).not.toContain("Try these again")
    expect(location(await t.post(`/admin/email/${ID}`, { step: "retry" })).err).toContain("isn't the current one")
    expect(states()).toEqual({ sent: 1, failed: 1 })
    expect(t.db.raw.prepare("SELECT stopped_at IS NULL AS going FROM notices").get()).toEqual({ going: 0 })
  })

  it("stops when the owner says so", async () => {
    crowd(EMAIL_RUN + 3)
    await send()
    expect((await t.get(`/admin/email/${ID}`)).html).toContain("Stop sending")
    await t.post(`/admin/email/${ID}`, { step: "stop" })
    await resumeNotices(t.env)
    expect(states()).toEqual({ sent: EMAIL_RUN, skipped: 3 })
  })

  it("stops though a run is under way, after the group it has claimed", async () => {
    crowd(12)
    beforeEmail((address) => address === "p2@example.com" && stopNotice(t.env, ID))
    await send()
    expect(states()).toEqual({ sent: EMAIL_GROUP, skipped: 12 - EMAIL_GROUP })
  })

  it("retries only the failed ones of a stopped notice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(12)
    const accept = beforeEmail(async (address) => {
      if (address === "p1@example.com") throw new Error("refused")
      await stopNotice(t.env, ID)
      throw new Error("Too many subrequests.")
    })
    await send()
    expect(states()).toEqual({ failed: 1, skipped: 11 })
    accept()
    await t.post(`/admin/email/${ID}`, { step: "retry" })
    expect(to()).toEqual(["p1@example.com"])
  })

  it("won't retry while a run is under way, which could undo a stop", async () => {
    crowd(3)
    await send()
    t.email.sent.length = 0
    t.db.raw.prepare("UPDATE notice_recipients SET state = 'failed' WHERE partner_id = 1").run()
    t.db.raw.prepare("UPDATE notice_recipients SET state = 'sending' WHERE partner_id = 2").run()
    await stopNotice(t.env, ID)
    expect(location(await t.post(`/admin/email/${ID}`, { step: "retry" })).err).toContain("being sent right now")
    expect(t.db.raw.prepare("SELECT stopped_at IS NULL AS going FROM notices").get()).toEqual({ going: 0 })
    expect(states()).toEqual({ failed: 1, sending: 1, sent: 1 })
    expect(to()).toEqual([])
    // A run that was cut off doesn't block it for good.
    t.db.raw.prepare("UPDATE notice_recipients SET tried_at = '2020-01-01T00:00:00.000Z' WHERE partner_id = 2").run()
    await t.post(`/admin/email/${ID}`, { step: "retry" })
    expect(to()).toEqual(["p1@example.com", "p2@example.com"])
  })

  it("leaves the rest waiting when the Worker may make no more requests", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(8)
    const limit = vi.fn(() => {
      if (t.email.sent.length === 3) throw new Error("Too many subrequests.")
    })
    beforeEmail(limit)
    await send()
    expect(states()).toEqual({ sent: 3, waiting: 5 })
    expect(limit).toHaveBeenCalledTimes(4)
  })

  it.each(["not_offered", "E_DAILY_LIMIT_EXCEEDED"])(
    "waits when the email service refuses everything (%s)",
    async (code) => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      crowd(EMAIL_GROUP + 3)
      const refused = vi.fn(() => {
        throw Object.assign(new Error("over quota"), { code })
      })
      const recover = beforeEmail(refused)
      expect(location(await send()).err).toContain("No more can be sent for now")
      await resumeNotices(t.env)
      expect(refused).toHaveBeenCalledTimes(2)
      expect(states()).toEqual({ waiting: EMAIL_GROUP + 3 })
      recover()
      await resumeNotices(t.env)
      expect(states()).toEqual({ sent: EMAIL_GROUP + 3 })
    },
  )

  it("goes on past addresses that Cloudflare's Free plan won't send to", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(3)
    let n = 0
    beforeEmail(() => {
      if (++n < 3) throw Object.assign(new Error("not verified"), { code: "E_RECIPIENT_PLAN_RESTRICTED" })
    })
    await send()
    expect(states()).toEqual({ failed: 2, sent: 1 })
  })

  describe("when the email service goes on refusing", () => {
    const START = Date.parse("2026-06-01T06:15:00.000Z")
    const REFUSED = "the email service has refused your emails to partners"
    /** The daily run, a little later each day, as it isn't always on the minute. */
    const daily = async (day: number) => {
      vi.setSystemTime(START + day * 86_402_000)
      t.email.sent.length = 0
      const kept: Promise<unknown>[] = []
      await worker.scheduled({}, t.env, { waitUntil: (p) => void kept.push(p) })
      await Promise.all(kept)
      return t.email.sent.map((m) => m.text).join("\n")
    }
    /** Refuses partners only: the owner's address may still be let through. */
    const refusePartners = () =>
      beforeEmail((address) => {
        if (address !== "owner@works.example") throw Object.assign(new Error("over quota"), { code: "not_offered" })
      })
    beforeEach(async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      vi.useFakeTimers({ toFake: ["Date"], now: START })
      t.env.ADMIN_EMAIL = "owner@works.example"
      crowd(EMAIL_RUN * 2 + 2)
      await send()
    })

    it("tells the owner after two days, with the date and how many wait", async () => {
      refusePartners()
      expect(await daily(1)).toBe("")
      expect(await daily(2)).toBe("")
      expect(await daily(4)).toContain(`Since 2026-06-02, ${REFUSED}, and ${EMAIL_RUN + 2} are waiting.`)
    })

    it("forgets a refusal when the notice is stopped, so a later one isn't dated from it", async () => {
      refusePartners()
      await daily(1)
      await stopNotice(t.env, ID)
      vi.setSystemTime(START + 60 * 86_400_000)
      await send({ id: "b".repeat(20) })
      expect(await daily(61)).not.toContain(REFUSED)
    })

    it("says nothing of one refused day", async () => {
      const recover = refusePartners()
      await daily(1)
      recover()
      expect(await daily(2)).not.toContain(REFUSED)
      expect(states()).toEqual({ sent: EMAIL_RUN * 2, waiting: 2 })
      expect(await daily(9)).not.toContain(REFUSED)
    })

    it("says nothing of a notice that only waited for its terms to be deployed again", async () => {
      const terms = (version: string) =>
        configure({ ...EXAMPLE, agreement: { url: "https://works.example/terms", version } })
      terms("v2")
      await send({ id: "b".repeat(20), audience: "unaccepted" })
      terms("v1")
      for (const day of [1, 2, 3, 4]) await daily(day)
      terms("v2")
      expect(await daily(5)).not.toContain(REFUSED)
    })

    it("counts from the latest refusal when some get through each day", async () => {
      for (const day of [1, 2, 3]) {
        let n = 0
        const restore = beforeEmail((address) => {
          if (address !== "owner@works.example" && n++ === 2) throw new Error("Too many subrequests.")
        })
        expect(await daily(day)).not.toContain(REFUSED)
        restore()
      }
    })
  })

  it("offers to retry a run that was cut off in its last group, on the notice's page", async () => {
    crowd(1)
    await send()
    t.db.raw.prepare("UPDATE notice_recipients SET state = 'sending', tried_at = '2020-01-01T00:00:00.000Z'").run()
    const { html } = await t.get(`/admin/email/${ID}`)
    expect(html).toContain("Try these again")
    expect(html).toContain("p1@example.com")
  })

  it("tells the owner again about one that fails again after a retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(1)
    t.env.ADMIN_EMAIL = "owner@works.example"
    refuse("p1@example.com")
    await send()
    await sendSummary(t.env)
    expect(to()).toEqual(["owner@works.example"])
    await t.post(`/admin/email/${ID}`, { step: "retry" })
    await sendSummary(t.env, new Date(Date.now() + 8 * 86_400_000).toISOString())
    expect(to()).toEqual(["owner@works.example", "owner@works.example"])
  })

  it("doesn't mark told one that was retried while the summary went out", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(1)
    t.env.ADMIN_EMAIL = "owner@works.example"
    const accept = refuse("p1@example.com")
    await send()
    accept()
    beforeEmail(() => void t.db.raw.prepare("UPDATE notice_recipients SET state = 'waiting', told = 0").run())
    await sendSummary(t.env)
    expect(t.db.raw.prepare("SELECT state, told FROM notice_recipients").get()).toEqual({ state: "waiting", told: 0 })
  })

  it("doesn't overwrite what was recorded for a group it was too slow with", async () => {
    crowd(1)
    beforeEmail(() => void t.db.raw.prepare("UPDATE notice_recipients SET state = 'failed'").run())
    await send()
    expect(states()).toEqual({ failed: 1 })
  })

  it("records what it sent though the database fails at first", async () => {
    crowd(2)
    const prepare = t.db.prepare.bind(t.db)
    let failures = 0
    t.env.DB = {
      batch: (s) => t.db.batch(s),
      prepare(sql) {
        const made = prepare(sql)
        if (!sql.includes("json_each(?2)")) return made
        return {
          ...made,
          bind: (...v) => {
            const bound = made.bind(...v)
            return {
              ...bound,
              run: async () => (failures++ < 2 ? Promise.reject(new Error("D1 is busy")) : bound.run()),
            }
          },
        } as typeof made
      },
    }
    await send()
    expect(states()).toEqual({ sent: 2 })
    expect(failures).toBe(3)
  })

  it("marks failed what a cut-off run had claimed, and doesn't send it again", async () => {
    crowd(1)
    await send()
    t.email.sent.length = 0
    const claimed = (at: number) =>
      t.db.raw
        .prepare("UPDATE notice_recipients SET state = 'sending', tried_at = ?")
        .run(new Date(Date.now() - at).toISOString())
    claimed(60_000)
    await sendNotice(t.env, ID)
    expect(states()).toEqual({ sending: 1 })
    claimed(16 * 60_000)
    await resumeNotices(t.env)
    expect(states()).toEqual({ failed: 1 })
    expect(to()).toEqual([])
  })

  it("tells the owner about a cut-off run in the next summary", async () => {
    crowd(1)
    await send()
    t.email.sent.length = 0
    t.env.ADMIN_EMAIL = "owner@works.example"
    t.db.raw.prepare("UPDATE notice_recipients SET state = 'sending', tried_at = '2020-01-01T00:00:00.000Z'").run()
    const daily = () => worker.scheduled({}, t.env, { waitUntil() {} })
    await daily()
    expect(to()).toEqual([])
    await daily()
    expect(to()).toEqual(["owner@works.example"])
    expect(t.email.sent[0].text).toContain('- "New terms", to 1 partner')
  })

  it("sends the summary before partner emails, which may use up the requests", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    crowd(EMAIL_RUN + 2)
    await send()
    t.partner({ name: "New", email: "new@example.com", status: "pending" })
    t.env.ADMIN_EMAIL = "owner@works.example"
    t.email.sent.length = 0
    const limit = vi.fn(() => {
      if (t.email.sent.length === 1) throw new Error("Too many subrequests.")
    })
    beforeEmail(limit)
    await worker.scheduled({}, t.env, { waitUntil() {} })
    expect(to()).toEqual(["owner@works.example"])
    expect(limit).toHaveBeenCalledTimes(2)
    expect(states()).toEqual({ sent: EMAIL_RUN, waiting: 2 })
  })

  it("takes few queries", async () => {
    crowd(EMAIL_RUN + 1)
    const prepare = vi.spyOn(t.db, "prepare")
    await send()
    expect(prepare.mock.calls.length).toBeLessThan(20)
  })

  it("is 404 for a notice that doesn't exist", async () => {
    expect((await t.get(`/admin/email/${ID}`)).status).toBe(404)
  })
})

it("links only a line that is an https address by itself", () => {
  const { paragraphs } = noticeEmail(
    "a@example.com",
    "A",
    "S",
    "See https://a.example\nhttps://b.example/x\nhttp://c.example",
  )
  expect(paragraphs.slice(1, -1)).toEqual([
    "See https://a.example",
    { url: "https://b.example/x", label: "Open the page" },
    "http://c.example",
  ])
})
