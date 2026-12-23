/**
 * Cloudflare Access in front of /admin. Access handles the login; the Worker
 * still verifies the token Access adds to each request
 * (Cf-Access-Jwt-Assertion), so admin stays closed if the Access application
 * is removed, scoped to the wrong path, or bypassed.
 *
 * https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
 */

import type { Env } from "./env"
import { MINUTE_MS } from "./time"
import { base64urlBytes as b64urlBytes } from "./tokens"

interface Jwk {
  kid: string
  kty: string
  n: string
  e: string
  alg?: string
}

const CERTS_TTL_MS = 60 * MINUTE_MS
/** Minimum gap between refreshes forced by an unknown kid, so made-up kids can't make every request refetch. */
const CERTS_MIN_REFRESH_MS = MINUTE_MS
let certsCache: { domain: string; at: number; keys: Jwk[] } | null = null

/** For tests. */
export function clearAccessCache() {
  certsCache = null
  keyCache.clear()
}

const b64urlJson = (s: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(s))) as Record<string, unknown>

async function certs(domain: string, refresh: boolean): Promise<Jwk[]> {
  const age = certsCache && certsCache.domain === domain ? Date.now() - certsCache.at : Infinity
  if (age < (refresh ? CERTS_MIN_REFRESH_MS : CERTS_TTL_MS)) {
    return certsCache!.keys
  }
  const res = await fetch(`https://${domain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error(`Access certs request returned ${res.status}`)
  const { keys } = (await res.json()) as { keys: Jwk[] }
  certsCache = { domain, at: Date.now(), keys }
  return keys
}

/** Imported keys by kid and key material, so requests don't re-import the signing key each time. */
const keyCache = new Map<string, Promise<CryptoKey>>()

function importKey(jwk: Jwk): Promise<CryptoKey> {
  const cacheKey = `${jwk.kid}.${jwk.n}.${jwk.e}`
  let key = keyCache.get(cacheKey)
  if (!key) {
    if (keyCache.size > 16) keyCache.clear()
    key = crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    )
    key.catch(() => keyCache.delete(cacheKey))
    keyCache.set(cacheKey, key)
  }
  return key
}

/** The signed-in admin's email, or null when the request didn't come through Access. */
export async function accessEmail(req: Request, env: Env): Promise<string | null> {
  const domain = env.ACCESS_TEAM_DOMAIN
  const aud = env.ACCESS_AUD
  if (!domain || !aud) return null
  const token = req.headers.get("Cf-Access-Jwt-Assertion")
  if (!token) return null
  const parts = token.split(".")
  if (parts.length !== 3) return null

  let header: Record<string, unknown>, payload: Record<string, unknown>
  try {
    header = b64urlJson(parts[0])
    payload = b64urlJson(parts[1])
  } catch {
    return null
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null

  // An unknown kid may be a key Access rotated in after the cache was filled.
  let jwk = (await certs(domain, false)).find((k) => k.kid === header.kid)
  if (!jwk) jwk = (await certs(domain, true)).find((k) => k.kid === header.kid)
  if (!jwk) return null

  const key = await importKey(jwk)
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  )
  if (!ok) return null

  const nowSeconds = Math.floor(Date.now() / 1000)
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!auds.includes(aud)) return null
  if (payload.iss !== `https://${domain}`) return null
  if (typeof payload.exp !== "number" || payload.exp < nowSeconds) return null
  if (typeof payload.nbf === "number" && payload.nbf > nowSeconds + 60) return null
  return typeof payload.email === "string" && payload.email ? payload.email : null
}
