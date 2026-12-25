/**
 * Requests signed by a site the program allows (the config's connect). See "Connect" in
 * spec/README.md.
 *
 * The request carries a JWT, `Authorization: Bearer <jwt>`, signed with ES256 by a key the
 * site publishes at <its origin>/.well-known/jwks.json. Its claims:
 *
 *   iss   the site's origin, which must be one the config allows
 *   aud   this service's origin, so a request made for one program can't be sent to another
 *   htm   the request's method, and
 *   htu   its address without the query, so a request to read can't be used to revoke
 *   exp   when it stops working: no more than MAX_LIFE_MS after it was made
 *   email (asking a partner) or grant (reading, or giving a grant up)
 *   scope what is asked for, when asking: "totals" (the default) or "campaigns"
 */

import { connectSites } from "./config"
import { readCapped } from "./http"
import { foldEmail, validEmail } from "./partner-fields"
import { MINUTE_MS } from "./time"
import { TOKEN_PATTERN, base64urlBytes } from "./tokens"

/** How long a site's keys are kept. A key the site has withdrawn works here for this long. */
export const KEYS_TTL_MS = 10 * MINUTE_MS
/** Minimum gap between refreshes forced by an unknown kid, so made-up kids can't cause constant refetching. */
const KEYS_MIN_REFRESH_MS = MINUTE_MS
/** The longest a request may still have to live. Sites sign a new one for each call. */
export const MAX_LIFE_MS = 5 * MINUTE_MS
/** How long to wait before asking for a site's keys again after a failure. */
export const KEYS_RETRY_MS = 10 * 1000
const MAX_KEYS_BYTES = 64 * 1024

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
const GRANT = new RegExp(`^${TOKEN_PATTERN}$`)

/** A site's keys by their `kid`. */
type KeySet = Map<string, CryptoKey>
const keySets = new Map<string, { at: number; keys: KeySet }>()
/** When fetching each site's keys last failed. */
const failedAt = new Map<string, number>()

/** For tests. */
export function clearSiteKeys() {
  keySets.clear()
  failedAt.clear()
}

/** Whether the request carries a JWT, as opposed to a feed token or nothing. */
export const isSigned = (req: Request) => BEARER.test(req.headers.get("Authorization") ?? "")

async function keysOf(site: string, refresh: boolean): Promise<KeySet> {
  const cached = keySets.get(site)
  const age = cached ? Date.now() - cached.at : Infinity
  if (cached && age < (refresh ? KEYS_MIN_REFRESH_MS : KEYS_TTL_MS)) return cached.keys
  if (Date.now() - (failedAt.get(site) ?? -Infinity) < KEYS_RETRY_MS) throw new Error(`${site}'s keys failed just now`)
  try {
    const keys = await fetchKeys(site)
    keySets.set(site, { at: Date.now(), keys })
    return keys
  } catch (err) {
    failedAt.set(site, Date.now())
    throw err
  }
}

async function fetchKeys(site: string): Promise<KeySet> {
  // No redirect is followed: the keys must come from the site's own origin.
  const res = await fetch(`${site}/.well-known/jwks.json`, { redirect: "manual", signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error(`${site} answered ${res.status} for its keys`)
  const text = await readCapped(res, MAX_KEYS_BYTES)
  if (text === null) throw new Error(`${site}'s keys are too long`)
  const { keys } = JSON.parse(text) as { keys?: unknown }
  if (!Array.isArray(keys)) throw new Error(`${site}'s keys aren't a key set`)
  const usable: KeySet = new Map()
  for (const jwk of keys as ({ kid?: unknown; x?: string; y?: string } | null)[]) {
    if (typeof jwk?.kid !== "string" || usable.has(jwk.kid)) continue
    try {
      const key = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }
      const algorithm = { name: "ECDSA", namedCurve: "P-256" }
      usable.set(jwk.kid, await crypto.subtle.importKey("jwk", key, algorithm, false, ["verify"]))
    } catch {
      // A key of another kind, or a broken one, doesn't spoil the rest.
    }
  }
  return usable
}

/** A JWT's header or claims. Throws on anything but a JSON object. */
function jsonObject(part: string): Record<string, unknown> {
  const value: unknown = JSON.parse(new TextDecoder().decode(base64urlBytes(part)))
  if (typeof value !== "object" || value === null) throw new Error("not an object")
  return value as Record<string, unknown>
}

/** What a signed request says: who sent it, and the email or grant it is about. */
export interface SiteRequest {
  site: string
  /** Folded, and the shape of an address. */
  email: string | null
  grant: string | null
  /** Null for a value that isn't a scope. */
  scope: Scope | null
}

/** What a site may read: "totals" is the feed's summary, and "campaigns" adds results by campaign. */
export type Scope = "totals" | "campaigns"
export const SCOPES: Scope[] = ["totals", "campaigns"]

/** The verified request, or "refused", or "unreachable" if the site's keys couldn't be fetched. */
export async function siteRequest(req: Request): Promise<SiteRequest | "refused" | "unreachable"> {
  const token = BEARER.exec(req.headers.get("Authorization") ?? "")?.[1]
  if (!token) return "refused"
  const [h, p, s] = token.split(".") as [string, string, string]
  let header: Record<string, unknown>, claims: Record<string, unknown>, signature: Uint8Array<ArrayBuffer>
  try {
    header = jsonObject(h)
    claims = jsonObject(p)
    signature = base64urlBytes(s)
  } catch {
    return "refused"
  }
  if (header.alg !== "ES256" || typeof header.kid !== "string") return "refused"
  // Checked before any fetch, so a stranger can't choose what address we fetch.
  const site = claims.iss
  if (typeof site !== "string" || !connectSites().includes(site)) return "refused"

  let ok: boolean
  try {
    // An unknown kid may be a key the site published after the cache was filled.
    const key = (await keysOf(site, false)).get(header.kid) ?? (await keysOf(site, true)).get(header.kid)
    if (!key) return "refused"
    ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      signature,
      new TextEncoder().encode(`${h}.${p}`),
    )
  } catch (err) {
    console.error("[connect] keys failed:", (err as Error).message)
    return "unreachable"
  }
  if (!ok) return "refused"

  const url = new URL(req.url)
  const at = Date.now()
  if (claims.aud !== url.origin) return "refused"
  if (claims.htm !== req.method || claims.htu !== `${url.origin}${url.pathname}`) return "refused"
  if (typeof claims.exp !== "number" || claims.exp * 1000 < at || claims.exp * 1000 > at + MAX_LIFE_MS) return "refused"
  const email = typeof claims.email === "string" ? foldEmail(claims.email) : ""
  return {
    site,
    email: validEmail(email) ? email : null,
    grant: typeof claims.grant === "string" && GRANT.test(claims.grant) ? claims.grant : null,
    // Sites from before scopes send none.
    scope: claims.scope === undefined ? "totals" : (SCOPES.find((scope) => scope === claims.scope) ?? null),
  }
}
