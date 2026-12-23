import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { D1Database } from "../src/d1"
import type { Env } from "../src/env"
import worker from "../src/service"
import { createD1 } from "./helpers/d1"
import { insertCommission } from "./helpers/fixtures"

const ORIGIN = "https://partners.works.example"

let db: ReturnType<typeof createD1>
let env: Env

beforeEach(() => {
  db = createD1()
  env = {
    DB: db,
    SITE_ORIGIN: "https://works.example",
    STRIPE_WEBHOOK_SECRET_CADENCE: "whsec_cb",
    STRIPE_WEBHOOK_SECRET_HARBOR: "whsec_hv",
    // Without Access settings admin answers 503, which no other route does.
  }
})
afterEach(() => vi.restoreAllMocks())

const fetch = (path: string, method = "GET") =>
  worker.fetch(new Request(`${ORIGIN}${path}`, method === "POST" ? { method, body: "" } : { method }), env, {
    waitUntil() {},
  })

/** Identifies the handler that answered from how it responds under this env. */
async function route(path: string, method = "GET"): Promise<string> {
  const res = await fetch(path, method)
  const body = await res.text()
  if (res.status === 404 && body === `{"error":"Not found."}`) return "notfound"
  if (res.status === 400 && body.includes("Invalid signature")) return "webhook"
  if (res.status === 503 && body.includes("Not configured")) return "admin"
  if (res.status === 401 && res.headers.get("WWW-Authenticate")) return "feed"
  if (res.status === 403 && body === "Forbidden") return "apply-or-portal"
  if (res.status === 302) return `redirect ${res.headers.get("Location")}`
  if (res.headers.get("Content-Type")?.startsWith("text/html") || res.status === 303 || res.status === 405)
    return "portal"
  return `unknown ${res.status} ${body}`
}

describe("routing", () => {
  it("sends signed-webhook POSTs for each product to the webhook handler", async () => {
    expect(await route("/webhooks/cadence", "POST")).toBe("webhook")
    expect(await route("/webhooks/harbor", "POST")).toBe("webhook")
  })

  it("answers 404 for webhook-like paths that aren't one", async () => {
    expect(await route("/webhooks/cadence", "GET")).toBe("notfound")
    expect(await route("/webhooks/other", "POST")).toBe("notfound")
    expect(await route("/webhooks/toString", "POST")).toBe("notfound")
    expect(await route("/webhooks/cadence/x", "POST")).toBe("notfound")
    expect(await route("/x/webhooks/cadence", "POST")).toBe("notfound")
    expect(await route("/webhooks/", "POST")).toBe("notfound")
  })

  it("sends /admin and below to admin", async () => {
    expect(await route("/admin")).toBe("admin")
    expect(await route("/admin/")).toBe("admin")
    expect(await route("/admin/partners/1", "POST")).toBe("admin")
    expect(await route("/administrator")).toBe("notfound")
  })

  it("sends /portal and below to the portal", async () => {
    expect(await route("/portal")).toBe("portal")
    expect(await route("/portal/login")).toBe("portal")
    expect(await route("/portal/login", "POST")).toBe("apply-or-portal")
    expect(await route("/portalx")).toBe("notfound")
  })

  it("sends /feed/v1/ paths to the feed", async () => {
    expect(await route("/feed/v1/summary")).toBe("feed")
    expect(await route("/feed/v1/anything")).toBe("feed")
    expect(await route("/feed/v1")).toBe("notfound")
    expect(await route("/feed/v2/summary")).toBe("notfound")
  })

  it("sends only POST /apply to the application handler", async () => {
    // No Origin: apply refuses with 403.
    expect(await route("/apply", "POST")).toBe("apply-or-portal")
    expect(await route("/apply")).toBe("notfound")
    expect(await route("/apply/x", "POST")).toBe("notfound")
    expect(await route("/x", "POST")).toBe("notfound")
  })

  it("redirects GET / to the portal on the same origin", async () => {
    const res = await worker.fetch(new Request("https://p.example/"), env, { waitUntil() {} })
    expect(res.status).toBe(302)
    expect(res.headers.get("Location")).toBe("https://p.example/portal")
    expect(await route("/", "POST")).toBe("notfound")
    expect(await route("/", "HEAD")).toBe("notfound")
  })

  it("answers anything else with a JSON 404", async () => {
    const res = await fetch("/nothing")
    expect(res.status).toBe(404)
    expect(res.headers.get("Content-Type")).toBe("application/json")
    expect(await res.json()).toEqual({ error: "Not found." })
  })
})

describe("scheduled", () => {
  const due = new Date(Date.now() - 60_000).toISOString()

  beforeEach(() => {
    db.raw.exec(
      "INSERT INTO partners (id, name, email, status, created_at) VALUES (1, 'Sarah', 's@example.com', 'active', '2026-01-01')",
    )
  })

  it("does nothing without a database", async () => {
    await expect(worker.scheduled({}, {}, { waitUntil() {} })).resolves.toBeUndefined()
  })

  it("makes held commissions past their hold payable", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    insertCommission(db, { id: "pi_1", payable_at: due })
    insertCommission(db, { id: "pi_2", payable_at: "2999-01-01T00:00:00.000Z" })
    await worker.scheduled({}, env, { waitUntil() {} })
    const states = db.raw.prepare("SELECT id, state FROM commissions ORDER BY id").all()
    expect(states).toEqual([
      { id: "pi_1", state: "payable" },
      { id: "pi_2", state: "held" },
    ])
  })

  it("logs how many became payable", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    insertCommission(db, { id: "pi_1", payable_at: due })
    insertCommission(db, { id: "pi_2", payable_at: "2999-01-01T00:00:00.000Z" })
    await worker.scheduled({}, env, { waitUntil() {} })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith("[sweep] 1 commission(s) now payable")
  })

  it("logs nothing when nothing became payable", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    await worker.scheduled({}, env, { waitUntil() {} })
    expect(log).not.toHaveBeenCalled()
  })

  it("logs and rethrows a failed sweep", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const broken: D1Database = {
      prepare: db.prepare,
      batch: async () => {
        throw new Error("db down")
      },
    }
    await expect(worker.scheduled({}, { DB: broken }, { waitUntil() {} })).rejects.toThrow("db down")
    expect(error).toHaveBeenCalledWith("[sweep] failed:", "db down")
  })
})
