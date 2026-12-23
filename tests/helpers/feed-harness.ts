/**
 * Shared by tests/feed*.test.ts: an in-memory D1 with an active partner (1)
 * and a disabled one (2), a feed token for the first, and a request helper
 * that waits for the feed's waitUntil work, as the runtime does.
 */
import type { Env, RateLimit } from "../../src/env"
import { handleFeed } from "../../src/feed"
import { sha256Hex } from "../../src/tokens"
import { createD1 } from "./d1"

export const TOKEN = "a".repeat(43)
const ORIGIN = "https://partners.works.example"

export interface FeedHarness {
  db: ReturnType<typeof createD1>
  env: Env
  addToken(partnerId: number, token: string, extra?: { last_used_at?: string; revoked_at?: string }): Promise<void>
  /** Sends TOKEN as the bearer token unless told otherwise. token: null sends no Authorization header. */
  get(
    path: string,
    opts?: { token?: string | null; auth?: string; method?: string; ip?: string },
  ): Promise<{ status: number; headers: Headers; body: Record<string, any> }>
}

export async function feedHarness(): Promise<FeedHarness> {
  const db = createD1()
  const pending: Promise<unknown>[] = []
  const h: FeedHarness = {
    db,
    env: { DB: db },
    async addToken(partnerId, token, extra = {}) {
      db.raw
        .prepare(
          "INSERT INTO feed_tokens (token_hash, partner_id, created_at, last_used_at, revoked_at, label) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          await sha256Hex(token),
          partnerId,
          "2026-01-01T00:00:00.000Z",
          extra.last_used_at ?? null,
          extra.revoked_at ?? null,
          token.slice(0, 8),
        )
    },
    async get(path, opts = {}) {
      const headers: Record<string, string> = { "CF-Connecting-IP": opts.ip ?? "9.9.9.9" }
      if (opts.auth !== undefined) headers.Authorization = opts.auth
      else if (opts.token !== null) headers.Authorization = `Bearer ${opts.token ?? TOKEN}`
      const res = await handleFeed(new Request(`${ORIGIN}${path}`, { method: opts.method ?? "GET", headers }), h.env, {
        waitUntil: (p) => void pending.push(p),
      })
      await Promise.all(pending)
      return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, any> }
    },
  }
  db.raw.exec(`INSERT INTO partners (id, name, email, status, created_at) VALUES
    (1, 'Sarah', 's@example.com', 'active', '2026-01-01'), (2, 'Dan', 'd@example.com', 'disabled', '2026-01-01')`)
  await h.addToken(1, TOKEN)
  return h
}

/** A rate limiter that refuses the keys refuse picks, and records every key it is asked about. */
export function limiter(refuse: (key: string) => boolean): RateLimit & { keys: string[] } {
  const keys: string[] = []
  return { keys, limit: async ({ key }) => (keys.push(key), { success: !refuse(key) }) }
}
