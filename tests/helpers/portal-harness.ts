/**
 * Shared by tests/portal-*.test.ts: an in-memory D1, a fake email binding,
 * and request helpers that wait for the Worker's waitUntil work, as the
 * runtime does.
 */
import { expect } from "vitest"
import type { Env } from "../../src/env"
import worker from "../../src/service"
import { createD1 } from "./d1"
import { fakeEmail } from "./email"

export const ORIGIN = "https://partners.works.example"
export const SITE = "https://works.example"
export const COOKIE = "__Host-partner_session"

export interface Harness {
  db: ReturnType<typeof createD1>
  env: Env
  email: ReturnType<typeof fakeEmail>
  fetchAll(req: Request): Promise<Response>
  call(path: string, init?: RequestInit & { cookie?: string }): Promise<Response>
  post(
    path: string,
    form?: Record<string, string>,
    opts?: { cookie?: string; origin?: string | null },
  ): Promise<Response>
  addPartner(over?: { email?: string; status?: string; code?: string; name?: string; paypal?: string | null }): number
  signIn(address?: string): Promise<string>
}

export function harness(): Harness {
  const db = createD1()
  const email = fakeEmail()
  const h: Harness = {
    db,
    email,
    env: {
      DB: db,
      EMAIL: email,
      EMAIL_FROM: "partners@works.example",
      ADMIN_EMAIL: "admin@works.example",
      SITE_ORIGIN: SITE,
    },
    async fetchAll(req) {
      const pending: Promise<unknown>[] = []
      const res = await worker.fetch(req, h.env, { waitUntil: (p) => void pending.push(p) })
      await Promise.all(pending)
      return res
    },
    call(path, init = {}) {
      const headers = new Headers(init.headers)
      if (init.cookie) headers.set("Cookie", init.cookie)
      return h.fetchAll(new Request(`${ORIGIN}${path}`, { ...init, headers }))
    },
    post(path, form = {}, opts = {}) {
      return h.call(path, {
        method: "POST",
        body: new URLSearchParams(form).toString(),
        cookie: opts.cookie,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...(opts.origin === null ? {} : { Origin: opts.origin ?? ORIGIN }),
        },
      })
    },
    addPartner(over = {}) {
      const stamp = new Date().toISOString()
      const { lastInsertRowid } = db.raw
        .prepare(
          "INSERT INTO partners (name, email, paypal_email, status, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          over.name ?? "Sarah",
          over.email ?? "sarah@example.com",
          over.paypal === undefined ? "pay@example.com" : over.paypal,
          over.status ?? "active",
          stamp,
          stamp,
        )
      db.raw
        .prepare("INSERT INTO codes (code, partner_id, created_at) VALUES (?, ?, ?)")
        .run(over.code ?? "sarah", lastInsertRowid, stamp)
      return Number(lastInsertRowid)
    },
    async signIn(address = "sarah@example.com") {
      // A new link is only mailed once the previous one is used, so mark any unused link used first.
      db.raw.prepare("UPDATE login_links SET used_at = created_at WHERE used_at IS NULL").run()
      await h.post("/portal/login", { email: address })
      const link = email.links().at(-1)!
      const res = await h.post(new URL(link).pathname)
      expect(res.status).toBe(303)
      return res.headers.get("Set-Cookie")!.split(";")[0]
    },
  }
  return h
}

export const location = (res: Response) => decodeURIComponent(res.headers.get("Location") ?? "")
export const count = (h: Harness, sql: string) => (h.db.raw.prepare(sql).get() as { n: number }).n
