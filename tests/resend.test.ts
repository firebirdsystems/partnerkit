import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { program } from "../src/config"
import type { SendEmail } from "../src/env"
import { createProgram, resend, type Env } from "../src/index"
import service from "../src/service"
import { createD1 } from "./helpers/d1"
import { fakeEmail } from "./helpers/email"
import { addPartner } from "./helpers/ledger"

afterEach(() => vi.restoreAllMocks())

const message = {
  to: "sarah@example.com",
  from: { email: "partners@example.com", name: "Example Partners" },
  subject: "Hello",
  text: "Hi",
  html: "<p>Hi</p>",
}
const answer = (body: string, status = 200) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body, { status }))
const sentBody = (f: ReturnType<typeof answer>) => JSON.parse(String(f.mock.calls[0]![1]!.body))

describe("resend", () => {
  it("posts the message to Resend with the key", async () => {
    const f = answer('{"id":"m1"}')
    expect(await resend("re_key").send({ ...message, replyTo: "admin@example.com" })).toEqual({ messageId: "m1" })
    expect(f).toHaveBeenCalledTimes(1)
    const [url, init] = f.mock.calls[0]!
    expect(url).toBe("https://api.resend.com/emails")
    expect(init).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer re_key", "Content-Type": "application/json", "User-Agent": "partnerkit" },
    })
    expect(init!.signal).toBeInstanceOf(AbortSignal)
    expect(sentBody(f)).toEqual({
      from: "Example Partners <partners@example.com>",
      to: "sarah@example.com",
      subject: "Hello",
      text: "Hi",
      html: "<p>Hi</p>",
      reply_to: "admin@example.com",
    })
  })

  it("leaves reply_to out when there is none", async () => {
    const f = answer('{"id":"m1"}')
    await resend("re_key").send(message)
    expect(sentBody(f)).not.toHaveProperty("reply_to")
  })

  it.each([
    ["Café Ünï Partners", "Café Ünï Partners <p@example.com>"],
    ["Acme, Inc. Partners", '"Acme, Inc. Partners" <p@example.com>'],
    ['The "Best" \\ <x>', '"The \\"Best\\" \\\\ <x>" <p@example.com>'],
  ])("writes the sender %s as a valid address", async (name, from) => {
    const f = answer('{"id":"m1"}')
    await resend("re_key").send({ ...message, from: { email: "p@example.com", name } })
    expect(sentBody(f).from).toBe(from)
  })

  it("passes on a sender that is already an address", async () => {
    const f = answer('{"id":"m1"}')
    await resend("re_key").send({ ...message, from: "p@example.com" })
    expect(sentBody(f).from).toBe("p@example.com")
  })

  it("throws with Resend's answer when it refuses", async () => {
    answer("The example.com domain is not verified.", 403)
    await expect(resend("re_key").send(message)).rejects.toThrow(
      "Resend returned 403: The example.com domain is not verified.",
    )
  })

  // An email to every partner stops for these. Any other refusal may be about the one address.
  it.each([
    [401, "not_offered"],
    [403, "not_offered"],
    [422, undefined],
    [500, undefined],
  ])("marks a %i as %s", async (status, code) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("no", { status }))
    const error = await resend("re_key")
      .send(message)
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(Error)
    expect((error as { code?: string }).code).toBe(code)
  })

  it("fails only the one address while Resend sends to the account's own", async () => {
    answer("You can only send testing emails to your own email address (me@example.com).", 403)
    const error = await resend("re_key")
      .send(message)
      .catch((err: unknown) => err)
    expect((error as { code?: string }).code).toBeUndefined()
  })

  it("says that nothing can be sent when Resend can't read the key, which it answers with a 400", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ name: "validation_error", message: "API key is invalid" }, { status: 400 }),
    )
    await expect(resend("re key").send(message)).rejects.toMatchObject({ code: "not_offered" })
  })

  it("says that nothing can be sent when there is no key", async () => {
    await expect(resend(undefined).send(message)).rejects.toMatchObject({ code: "not_offered" })
  })

  it("throws without asking Resend when there is no key", async () => {
    const f = answer("{}")
    await expect(resend(undefined).send(message)).rejects.toThrow("the Resend API key is not set")
    expect(f).not.toHaveBeenCalled()
  })

  it("counts an accepted message with an unreadable answer as sent", async () => {
    answer("ok")
    expect(await resend("re_key").send(message)).toEqual({ messageId: "" })
  })
})

describe("createProgram's email option", () => {
  let work: Promise<unknown>[]
  let env: Env
  beforeEach(() => {
    work = []
    const db = createD1()
    addPartner(db, "sarah")
    env = { DB: db, EMAIL_FROM: "partners@example.com" }
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  async function askForLink(worker: typeof service, using = env) {
    const res = await worker.fetch(
      new Request("https://p.example/portal/login", {
        method: "POST",
        headers: { Origin: "https://p.example" },
        body: "email=sarah@example.com",
      }),
      using,
      { waitUntil: (p) => void work.push(p) },
    )
    await Promise.all(work)
    return res.status
  }

  it("sends through the service it returns, given the Worker's env", async () => {
    const email = fakeEmail()
    const make = vi.fn((_env: Env & { MY_KEY?: string }): SendEmail => email)
    const binding = fakeEmail()
    const using = { ...env, EMAIL: binding, MY_KEY: "k" }
    expect(await askForLink(createProgram(program(), { email: make }), using)).toBe(200)
    expect(email.sent.map((m) => m.to)).toEqual(["sarah@example.com"])
    expect(make).toHaveBeenCalledWith(using)
    // It replaces the Cloudflare binding, without changing the env it was given.
    expect(binding.sent).toHaveLength(0)
    expect(using.EMAIL).toBe(binding)
  })

  it("reads the Resend key from env", async () => {
    const f = answer('{"id":"m1"}')
    env.RESEND_API_KEY = "re_env"
    await askForLink(createProgram(program(), { email: (e) => resend(e.RESEND_API_KEY) }))
    expect(f.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: "Bearer re_env" })
  })

  it("logs a service that can't be made or can't send, and still answers", async () => {
    const broken = createProgram(program(), {
      email: () => {
        throw new Error("no such service")
      },
    })
    expect(await askForLink(broken)).toBe(200)
    expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining("no such service"))
    expect(await askForLink(createProgram(program(), { email: () => resend(undefined) }))).toBe(200)
    expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining("the Resend API key is not set"))
  })

  it("keeps the daily run", async () => {
    const worker = createProgram(program(), { email: () => fakeEmail() })
    await worker.scheduled({}, env, { waitUntil() {} })
    expect(await env.DB!.prepare("SELECT name FROM heartbeats").first()).toEqual({ name: "sweep" })
  })

  it("leaves the Cloudflare binding in use by default", async () => {
    const binding = fakeEmail()
    await askForLink(createProgram(program()), { ...env, EMAIL: binding })
    expect(binding.sent).toHaveLength(1)
  })
})

describe("resend, told to slow down", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  /** Answers 429 with each Retry-After in turn (null: without one), then accepts. */
  const busy = (...waits: (string | null)[]) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const wait = waits.shift()
      if (wait === undefined) return new Response('{"id":"m1"}')
      return new Response("slow down", { status: 429, headers: wait === null ? {} : { "Retry-After": wait } })
    })
  const send = async () => {
    const result = resend("re_key")
      .send(message)
      .catch((err: Error) => err.message)
    await vi.runAllTimersAsync()
    return result
  }

  it("says that nothing can be sent for now once it gives up", async () => {
    busy("40000")
    const refused = expect(resend("re_key").send(message)).rejects.toMatchObject({ code: "not_offered" })
    await vi.runAllTimersAsync()
    await refused
  })

  it("offers the message again", async () => {
    busy("1", null)
    expect(await send()).toEqual({ messageId: "m1" })
  })

  it("gives up after three more tries", async () => {
    const f = busy("0", "0", "0", "0", "0")
    expect(await send()).toContain("Resend returned 429")
    expect(f).toHaveBeenCalledTimes(4)
    // One time limit for them all.
    expect(new Set(f.mock.calls.map(([, init]) => init!.signal)).size).toBe(1)
  })

  it.each(["3600", "Wed, 21 Oct 2026 07:28:00 GMT"])("doesn't wait for a Retry-After of %s", async (wait) => {
    const f = busy(wait)
    expect(await send()).toContain("Resend returned 429")
    expect(f).toHaveBeenCalledTimes(1)
  })
})
