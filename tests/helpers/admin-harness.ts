/**
 * Shared setup for the admin-*.test.ts files: an Access-signed admin client
 * over a fresh in-memory D1, and readers for the pages' tables and redirects.
 */
import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest"
import { clearAccessCache } from "../../src/access"
import type { D1Database } from "../../src/d1"
import type { Env } from "../../src/env"
import worker from "../../src/service"
import { createD1 } from "./d1"
import { fakeEmail } from "./email"

export const ORIGIN = "https://partners.works.example"
export const TEAM = "example.cloudflareaccess.com"
export const AUD = "aud-tag-123"
export const ADMIN = "admin@works.example"

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? bytes : bytes)
    .toString("base64")
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")

export interface AdminContext {
  db: ReturnType<typeof createD1>
  env: Env
  email: ReturnType<typeof fakeEmail>
  /** Sends a request with a valid Access token, the given one, or none (null). */
  call: (path: string, init?: RequestInit & { jwt?: string | null }) => Promise<Response>
  /** GETs a page as the admin's browser would after a redirect, so banners show. */
  get: (path: string) => Promise<{ status: number; html: string }>
  post: (path: string, form: Record<string, string>, origin?: string | null) => Promise<Response>
  /** Adds a partner row directly; returns its id. */
  partner: (row?: Record<string, string | number | null>) => number
}

/** Registers the per-test setup and returns a context filled in before each test. */
export function setupAdmin(): AdminContext {
  let keys: CryptoKeyPair
  let jwk: JsonWebKey
  const ctx = {} as AdminContext

  async function token() {
    const header = b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }))
    const payload = b64url(
      JSON.stringify({
        aud: [AUD],
        iss: `https://${TEAM}`,
        email: ADMIN,
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
    )
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keys.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    )
    return `${header}.${payload}.${b64url(new Uint8Array(sig))}`
  }

  beforeAll(async () => {
    keys = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair
    jwk = await crypto.subtle.exportKey("jwk", keys.publicKey)
  })

  beforeEach(() => {
    clearAccessCache()
    ctx.db = createD1()
    ctx.email = fakeEmail()
    ctx.env = {
      DB: ctx.db,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      EMAIL: ctx.email,
      EMAIL_FROM: "partners@works.example",
    }
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      expect(String(url)).toBe(`https://${TEAM}/cdn-cgi/access/certs`)
      return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "k1" }] }))
    })
  })
  afterEach(() => vi.restoreAllMocks())

  ctx.call = async (path, init = {}) => {
    const headers = new Headers(init.headers)
    const jwt = init.jwt === undefined ? await token() : init.jwt
    if (jwt) headers.set("Cf-Access-Jwt-Assertion", jwt)
    return worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), ctx.env, { waitUntil() {} })
  }
  ctx.get = async (path) => {
    const res = await ctx.call(path, { headers: { "Sec-Fetch-Site": "same-origin" } })
    return { status: res.status, html: await res.text() }
  }
  ctx.post = (path, form, origin = ORIGIN) =>
    ctx.call(path, {
      method: "POST",
      body: new URLSearchParams(form).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(origin ? { Origin: origin } : {}) },
    })
  ctx.partner = (row = {}) => {
    const full: Record<string, string | number | null> = {
      name: "Sarah",
      email: "sarah@example.com",
      status: "active",
      created_at: "2026-01-02T00:00:00.000Z",
      approved_at: "2026-01-02T00:00:00.000Z",
      ...row,
    }
    const cols = Object.keys(full)
    const r = ctx.db.raw
      .prepare(`INSERT INTO partners (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`)
      .get(...Object.values(full)) as { id: number }
    return r.id
  }
  return ctx
}

/** Where a 303 sends the browser: the path and its msg/err text. */
export function location(res: Response): { path: string; msg: string | null; err: string | null } {
  expect(res.status).toBe(303)
  const url = new URL(res.headers.get("Location")!, ORIGIN)
  return { path: url.pathname, msg: url.searchParams.get("msg"), err: url.searchParams.get("err") }
}

const strip = (s: string) =>
  s
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()

/**
 * Returns the rows of the first table after the marker (an <h2> heading, for
 * example) as cell HTML, or [] when the page shows "None." there instead.
 */
export function rowsAfter(html: string, marker: string): string[][] {
  const at = html.indexOf(marker)
  expect(at, `marker ${marker}`).toBeGreaterThanOrEqual(0)
  const rest = html.slice(at + marker.length)
  const none = rest.indexOf(`<p class="muted">None.</p>`)
  const table = rest.indexOf("<tbody>")
  if (table < 0 || (none >= 0 && none < table)) return []
  const body = rest.slice(table, rest.indexOf("</tbody>", table))
  return [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) =>
    [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]),
  )
}

/** Like rowsAfter, with the tags stripped from each cell. */
export const textRowsAfter = (html: string, marker: string) => rowsAfter(html, marker).map((r) => r.map(strip))

/**
 * A D1 that runs hook once, just before the first batch. It simulates another
 * request changing a row between an action's read and its write.
 */
export function beforeFirstBatch(db: D1Database, hook: () => void): D1Database {
  let done = false
  return {
    prepare: (sql) => db.prepare(sql),
    batch: (statements) => {
      if (!done) {
        done = true
        hook()
      }
      return db.batch(statements)
    },
  }
}

/** A D1 that runs hook once, just before the first statement whose SQL matches. */
export function beforeStatement(db: D1Database, match: RegExp, hook: () => void): D1Database {
  let done = false
  const wrap = (sql: string, stmt: ReturnType<D1Database["prepare"]>): ReturnType<D1Database["prepare"]> => ({
    bind: (...v) => wrap(sql, stmt.bind(...v)),
    first: (...a) => stmt.first(...a),
    all: (...a) => stmt.all(...a),
    run: (...a) => {
      if (!done && match.test(sql)) {
        done = true
        hook()
      }
      return stmt.run(...a)
    },
  })
  return { prepare: (sql) => wrap(sql, db.prepare(sql)), batch: (s) => db.batch(s) }
}
