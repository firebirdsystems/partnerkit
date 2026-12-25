import { readFileSync } from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program, type TermsConfig } from "../src/config"
import type { Env } from "../src/env"
import worker from "../src/service"
import { DAILY_RUN_DAYS, WEBHOOK_DAYS } from "../src/program-info"
import { SOFTWARE_VERSION } from "../src/version"
import { createD1 } from "./helpers/d1"
import { loadSchema, problems } from "./helpers/schema"
import { deliver, event } from "./helpers/stripe"

const ORIGIN = "https://partners.works.example"
const DESCRIPTION = "/.well-known/partner-program.json"
const STATUS = "/.well-known/partner-program-status.json"
const EXAMPLE = program()
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0)
const dayAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString().slice(0, 10)

let db: ReturnType<typeof createD1>
let env: Env

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] })
  db = createD1()
  env = { DB: db, STRIPE_WEBHOOK_SECRET_CADENCE: "whsec_cb", STRIPE_WEBHOOK_SECRET_HARBOR: "whsec_hv" }
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const call = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { "CF-Connecting-IP": "9.9.9.9" }, ...init }), env, {
    waitUntil() {},
  })
const body = async (path: string) => (await (await call(path)).json()) as any
const recordHeartbeat = (name: string, day: string) =>
  db.raw.prepare("INSERT OR REPLACE INTO heartbeats (name, day) VALUES (?, ?)").run(name, day)
const beats = () => db.raw.prepare("SELECT name, day FROM heartbeats ORDER BY name").all()

it("has the same software version as package.json", () => {
  const pkg = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")) as {
    version: string
  }
  expect(SOFTWARE_VERSION).toBe(pkg.version)
})

describe("the program description", () => {
  it("describes the company, its products and the service's addresses", async () => {
    const res = await call(DESCRIPTION)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      spec: 1,
      software: { version: SOFTWARE_VERSION },
      company: "Example Works",
      site: "https://works.example",
      program_url: "https://works.example/partners",
      portal_url: `${ORIGIN}/portal`,
      feed_url: `${ORIGIN}/feed/v1/`,
      status_url: `${ORIGIN}${STATUS}`,
      cookie_days: 60,
      products: [
        {
          product: "cadence",
          name: "Cadence Notes",
          url: EXAMPLE.products.cadence!.url,
          sale: "subscription",
          terms: { rate_bps: 2000, months: 12, hold_days: 60 },
        },
        {
          product: "harbor",
          name: "Harbor",
          url: EXAMPLE.products.harbor!.url,
          sale: "one_time",
          terms: { rate_bps: 3000, months: null, hold_days: 60 },
        },
      ],
    })
  })

  it("fits its schema", async () => {
    expect(problems(loadSchema("partner-program"), await body(DESCRIPTION))).toEqual([])
  })

  it("is JSON that can be cached for five minutes", async () => {
    const res = await call(DESCRIPTION)
    expect(res.headers.get("Content-Type")).toBe("application/json")
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300")
  })

  it("can be read from a page on any site", async () => {
    expect((await call(DESCRIPTION)).headers.get("Access-Control-Allow-Origin")).toBe("*")
  })

  it("needs no database", async () => {
    env = {}
    expect((await call(DESCRIPTION)).status).toBe(200)
  })

  it("answers HEAD", async () => {
    env = {}
    expect((await call(DESCRIPTION, { method: "HEAD" })).status).toBe(200)
  })
})

describe("the description of another program", () => {
  beforeEach(() => {
    configure({
      company: "Acme",
      site: "https://acme.example",
      programPath: "/affiliates",
      cookieDays: 30,
      products: {
        widget: {
          name: "Widget",
          url: "https://widget.example/",
          blurb: "secret blurb",
          sale: "one_time",
          terms: { rateBps: 1250, months: null, holdDays: 14 },
          termsNote: "A secret note.",
        },
        old: {
          name: "Old",
          url: "https://old.example/",
          blurb: "",
          sale: "subscription",
          terms: { rateBps: 500, months: 3, holdDays: 0 },
          unlisted: true,
        },
      },
    })
  })

  it("follows the config", async () => {
    expect(await body(DESCRIPTION)).toMatchObject({
      company: "Acme",
      site: "https://acme.example",
      program_url: "https://acme.example/affiliates",
      cookie_days: 30,
    })
  })

  it("lists only the products on offer", async () => {
    expect((await body(DESCRIPTION)).products).toEqual([
      {
        product: "widget",
        name: "Widget",
        url: "https://widget.example/",
        sale: "one_time",
        terms: { rate_bps: 1250, months: null, hold_days: 14 },
      },
    ])
  })

  it("leaves out blurbs, terms notes and unlisted products", async () => {
    expect(JSON.stringify(await body(DESCRIPTION))).not.toMatch(/secret|Old/)
  })

  it("follows SITE_ORIGIN", async () => {
    env.SITE_ORIGIN = "https://staging.acme.example/"
    expect(await body(DESCRIPTION)).toMatchObject({
      site: "https://staging.acme.example",
      program_url: "https://staging.acme.example/affiliates",
    })
  })
})

describe("the description and the status", () => {
  it("refuse methods other than GET and HEAD", async () => {
    for (const path of [DESCRIPTION, STATUS]) {
      for (const method of ["POST", "PUT", "DELETE"]) {
        const res = await call(path, { method })
        expect(res.status, `${method} ${path}`).toBe(405)
        expect(res.headers.get("Allow")).toBe("GET, HEAD")
        expect(await res.json()).toEqual({ error: "Method not allowed." })
      }
    }
  })

  it("are 404 at any similar path", async () => {
    for (const path of [
      "/.well-known/partner-program",
      "/.well-known/partner-program.json/",
      "/.well-known/other.json",
      `${STATUS}x`,
    ]) {
      expect((await call(path)).status, path).toBe(404)
    }
  })
})

describe("the program status", () => {
  it("reports never before anything has happened", async () => {
    const res = await call(STATUS)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      spec: 1,
      software: { version: SOFTWARE_VERSION },
      generated_at: new Date(NOW).toISOString(),
      database: "ok",
      windows: { daily_run_days: DAILY_RUN_DAYS, webhook_days: WEBHOOK_DAYS },
      daily_run: "never",
      webhooks: [
        { product: "cadence", state: "never" },
        { product: "harbor", state: "never" },
      ],
    })
  })

  it("can be cached for five minutes and read from any site", async () => {
    const res = await call(STATUS)
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300")
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*")
  })

  it("fits its schema", async () => {
    const schema = loadSchema("partner-program-status")
    expect(problems(schema, await body(STATUS))).toEqual([])
  })

  it("fits its schema without a database", async () => {
    const schema = loadSchema("partner-program-status")
    env = {}
    expect(problems(schema, await body(STATUS))).toEqual([])
  })

  it("has windows of 2 days for the daily run and 30 for webhooks", () => {
    expect([DAILY_RUN_DAYS, WEBHOOK_DAYS]).toEqual([2, 30])
  })

  it("calls the daily run ok within its window and late after it", async () => {
    for (const [age, state] of [
      [0, "ok"],
      [1, "ok"],
      [2, "ok"],
      [3, "late"],
      [400, "late"],
    ] as const) {
      recordHeartbeat("sweep", dayAgo(age))
      expect((await body(STATUS)).daily_run, `${age} days`).toBe(state)
    }
  })

  it("calls a product's endpoint ok within its window and quiet after it", async () => {
    for (const [age, state] of [
      [0, "ok"],
      [30, "ok"],
      [31, "quiet"],
    ] as const) {
      recordHeartbeat("webhook:cadence", dayAgo(age))
      expect((await body(STATUS)).webhooks, `${age} days`).toEqual([
        { product: "cadence", state },
        { product: "harbor", state: "never" },
      ])
    }
  })

  it("reports an endpoint without a secret as not_configured", async () => {
    recordHeartbeat("webhook:harbor", dayAgo(0))
    delete env.STRIPE_WEBHOOK_SECRET_HARBOR
    expect((await body(STATUS)).webhooks[1]).toEqual({ product: "harbor", state: "not_configured" })
  })

  it("reports a product with promotionCodes and no Stripe key as not_configured", async () => {
    recordHeartbeat("webhook:harbor", dayAgo(0))
    configure({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, harbor: { ...EXAMPLE.products.harbor!, promotionCodes: true } },
    })
    expect((await body(STATUS)).webhooks[1]).toEqual({ product: "harbor", state: "not_configured" })
    env.STRIPE_KEY_HARBOR = "rk_harbor"
    expect((await body(STATUS)).webhooks[1]).toEqual({ product: "harbor", state: "ok" })
    configure({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, harbor: { ...EXAMPLE.products.harbor!, promotionCodes: false } },
    })
    delete env.STRIPE_KEY_HARBOR
    expect((await body(STATUS)).webhooks[1]).toEqual({ product: "harbor", state: "ok" })
  })

  it("leaves out products that are unlisted or no longer in the config", async () => {
    recordHeartbeat("webhook:gone", dayAgo(0))
    configure({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, cadence: { ...EXAMPLE.products.cadence!, unlisted: true } },
    })
    expect((await body(STATUS)).webhooks).toEqual([{ product: "harbor", state: "never" }])
  })

  it("never gives the day of a heartbeat", async () => {
    recordHeartbeat("sweep", dayAgo(1))
    recordHeartbeat("webhook:cadence", dayAgo(7))
    const text = await (await call(STATUS)).text()
    expect(text).not.toContain(dayAgo(1))
    expect(text).not.toContain(dayAgo(7))
  })

  it("answers 503, uncached, when the database fails", async () => {
    env = {
      ...env,
      DB: {
        ...db,
        prepare: () => {
          throw new Error("no such table: heartbeats")
        },
      },
    }
    const res = await call(STATUS)
    expect(res.status).toBe(503)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    // A page on another site must still be able to read the failure.
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*")
    expect(await res.json()).toEqual({
      spec: 1,
      software: { version: SOFTWARE_VERSION },
      generated_at: new Date(NOW).toISOString(),
      database: "error",
    })
    expect(console.error).toHaveBeenCalledWith("[status] failed:", "no such table: heartbeats")
  })

  it("answers 503 without a database", async () => {
    env = {}
    const res = await call(STATUS)
    expect(res.status).toBe(503)
    expect(((await res.json()) as any).database).toBe("not_configured")
  })

  it("is rate limited by IP, under its own key", async () => {
    const keys: string[] = []
    env.FEED_LIMITER = {
      limit: async ({ key }) => {
        keys.push(key)
        return { success: keys.length <= 1 }
      },
    }
    expect((await call(STATUS)).status).toBe(200)
    const refused = await call(STATUS)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ error: "Too many requests." })
    expect(keys).toEqual(["status:9.9.9.9", "status:9.9.9.9"])
  })

  // The description reads nothing from the database.
  it("doesn't rate limit the description", async () => {
    const keys: string[] = []
    env.FEED_LIMITER = { limit: async ({ key }) => (keys.push(key), { success: false }) }
    expect((await call(DESCRIPTION)).status).toBe(200)
    expect(keys).toHaveLength(0)
  })
})

describe("heartbeats", () => {
  const sale = () => event("checkout.session.completed", { id: "cs_1", payment_status: "unpaid" })

  it("records the day a signed event arrives, even one that is ignored", async () => {
    expect((await deliver(env, "harbor", sale(), "whsec_hv")).body.outcome).toBe("ignored")
    expect(beats()).toEqual([{ name: "webhook:harbor", day: dayAgo(0) }])
    expect((await body(STATUS)).webhooks).toEqual([
      { product: "cadence", state: "never" },
      { product: "harbor", state: "ok" },
    ])
  })

  // Sending a test event is how an owner checks an endpoint.
  it("records a test-mode event", async () => {
    const r = await deliver(env, "cadence", { ...sale(), livemode: false }, "whsec_cb")
    expect(r.body).toEqual({ received: true, ignored: "test mode" })
    expect(beats()).toEqual([{ name: "webhook:cadence", day: dayAgo(0) }])
  })

  it("records nothing for a bad signature", async () => {
    expect((await deliver(env, "cadence", sale(), "whsec_wrong")).status).toBe(400)
    expect(beats()).toEqual([])
  })

  it("writes once a day", async () => {
    await deliver(env, "cadence", sale(), "whsec_cb")
    const changes = () => (db.raw.prepare("SELECT total_changes() AS n").get() as { n: number }).n
    const before = changes()
    await deliver(env, "cadence", { ...sale(), livemode: false }, "whsec_cb")
    expect(changes()).toBe(before)
  })

  it("never moves the day back", async () => {
    recordHeartbeat("webhook:cadence", "2030-01-01")
    await deliver(env, "cadence", { ...sale(), livemode: false }, "whsec_cb")
    expect(beats()).toEqual([{ name: "webhook:cadence", day: "2030-01-01" }])
  })

  it("moves the day forward", async () => {
    recordHeartbeat("webhook:cadence", "2030-01-01")
    vi.setSystemTime(Date.UTC(2030, 0, 2))
    await deliver(env, "cadence", { ...sale(), livemode: false }, "whsec_cb")
    expect(beats()).toEqual([{ name: "webhook:cadence", day: "2030-01-02" }])
  })

  it("doesn't fail the webhook when the heartbeat can't be written", async () => {
    env = {
      ...env,
      DB: {
        ...db,
        prepare: (sql) =>
          sql.includes("heartbeats") ? db.prepare("INSERT INTO no_such_table VALUES (1)") : db.prepare(sql),
      },
    }
    const r = await deliver(env, "harbor", sale(), "whsec_hv")
    expect(r).toEqual({ status: 200, body: { received: true, outcome: "ignored" } })
    expect(vi.mocked(console.error).mock.calls[0]![0]).toBe("[heartbeat] webhook:harbor failed:")
  })

  it("records the daily run when it finishes", async () => {
    await worker.scheduled({}, env, { waitUntil() {} })
    expect(beats()).toEqual([{ name: "sweep", day: dayAgo(0) }])
    expect((await body(STATUS)).daily_run).toBe("ok")
  })

  it("records nothing when the daily run fails", async () => {
    const broken = {
      ...db,
      batch: async () => {
        throw new Error("db down")
      },
      prepare: (sql: string) =>
        sql.includes("heartbeats")
          ? db.prepare(sql)
          : (() => {
              throw new Error("db down")
            })(),
    }
    await expect(worker.scheduled({}, { DB: broken as Env["DB"] }, { waitUntil() {} })).rejects.toThrow("db down")
    expect(beats()).toEqual([])
  })
})

describe("the description of a program with terms spec 1 can't say", () => {
  const describes = async (product: "cadence" | "harbor", terms: TermsConfig) => {
    configure({ ...EXAMPLE, products: { ...EXAMPLE.products, [product]: { ...EXAMPLE.products[product]!, terms } } })
    const d = await body(DESCRIPTION)
    expect(problems(loadSchema("partner-program"), d)).toEqual([])
    return { spec: d.spec, terms: d.products.map((p: any) => p.terms) }
  }

  it("is spec 2 with a fixed amount, and leaves the other product's terms as they were", async () => {
    expect(await describes("cadence", { amounts: { usd: 500, eur: 450 }, months: 12, holdDays: 60 })).toEqual({
      spec: 2,
      terms: [
        { amounts: { usd: 500, eur: 450 }, months: 12, hold_days: 60 },
        { rate_bps: 3000, months: null, hold_days: 60 },
      ],
    })
  })

  it("is spec 2 with first payment only", async () => {
    expect(await describes("cadence", { rateBps: 2000, payments: 1, holdDays: 60 })).toMatchObject({
      spec: 2,
      terms: [{ rate_bps: 2000, payments: 1, hold_days: 60 }, {}],
    })
  })

  it("is spec 2 with a fixed amount on a one-time product", async () => {
    expect(await describes("harbor", { amounts: { usd: 4000 }, months: null, holdDays: 60 })).toMatchObject({
      spec: 2,
      terms: [
        { rate_bps: 2000, months: 12, hold_days: 60 },
        { amounts: { usd: 4000 }, months: null, hold_days: 60 },
      ],
    })
  })

  it("stays spec 1 while only an unlisted product has such terms", async () => {
    configure({
      ...EXAMPLE,
      products: {
        ...EXAMPLE.products,
        cadence: { ...EXAMPLE.products.cadence!, unlisted: true, terms: { rateBps: 2000, payments: 1, holdDays: 60 } },
      },
    })
    const d = await body(DESCRIPTION)
    expect(d.spec).toBe(1)
    expect(d.products.map((p: any) => p.product)).toEqual(["harbor"])
  })

  it("leaves the status at spec 1", async () => {
    await describes("cadence", { rateBps: 2000, payments: 1, holdDays: 60 })
    expect((await body(STATUS)).spec).toBe(1)
  })
})
