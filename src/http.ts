/** Request and response helpers shared by the routes. */

import type { ExecutionContext, RateLimit } from "./env"

/** True when the key is under its limit, or when no limiter is bound. */
export async function underRateLimit(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return true
  try {
    return (await limiter.limit({ key })).success
  } catch (err) {
    // A limiter outage shouldn't lock partners out.
    console.error("[ratelimit] failed:", (err as Error).message)
    return true
  }
}

export const clientIp = (req: Request) => req.headers.get("CF-Connecting-IP") ?? "unknown"

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

/**
 * The body as text, or null if it is over max bytes. Reading stops there, so a public
 * endpoint can't be made to buffer a huge body.
 */
export async function readCapped(from: Request | Response, max: number): Promise<string | null> {
  if (Number(from.headers.get("Content-Length")) > max) return null
  if (!from.body) return ""
  const reader = from.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
}

/**
 * The trimmed fields of a form POST, or the response that refuses it. The Origin must be one
 * of origins, because a form posted from another site would carry the visitor's cookies. The
 * body is capped at 32 KiB: the longest application is 2,000 characters of
 * notes, at up to 9 bytes each once form-encoded.
 */
export async function readForm(req: Request, origins: string[]): Promise<((k: string) => string) | Response> {
  if (!origins.includes(req.headers.get("Origin") ?? "")) return new Response("Forbidden", { status: 403 })
  const text = await readCapped(req, 32 * 1024)
  if (text === null) return new Response("Payload too large", { status: 413 })
  const form = new URLSearchParams(text)
  return (k) => (form.get(k) ?? "").trim()
}

/** Runs work after the response (ctx.waitUntil) and logs any failure under label. */
export function runAfterResponse(
  ctx: ExecutionContext,
  label: string,
  work: Promise<unknown> | (() => Promise<unknown>),
): void {
  const p = typeof work === "function" ? work() : work
  ctx.waitUntil(p.catch((err) => console.error(`${label} failed:`, (err as Error).message)))
}
