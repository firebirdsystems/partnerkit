/**
 * Shared by tests/connect*.test.ts: a site with a signing key, whose key set
 * the mocked fetch serves, and requests signed as that site.
 */
import { vi } from "vitest"
import { ORIGIN } from "./portal-harness"

export const SITE = "https://partnerkit.example"
export const GRANT = "g".repeat(43)

const b64url = (data: Uint8Array | string) =>
  Buffer.from(data).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")

export const ecKeyPair = async () =>
  (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair

export interface Site {
  keys: CryptoKeyPair
  /** What the key set serves; a test swaps it to change keys. */
  served: Record<string, unknown>[]
  status: number
  fetches: { url: string; init?: RequestInit }[]
  /** A signed request's Authorization header. Claims given replace the defaults; undefined drops one. */
  auth(
    method: string,
    path: string,
    claims?: Record<string, unknown>,
    opts?: { kid?: unknown; alg?: string; key?: CryptoKey },
  ): Promise<string>
}

/** Call in beforeEach, after the fake clock is set: expiry is counted from it. */
export async function site(keys: CryptoKeyPair): Promise<Site> {
  const s: Site = {
    keys,
    served: [{ ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" }],
    status: 200,
    fetches: [],
    async auth(method, path, claims = {}, opts = {}) {
      const header = b64url(JSON.stringify({ alg: opts.alg ?? "ES256", kid: "kid" in opts ? opts.kid : "k1" }))
      const payload = b64url(
        JSON.stringify({
          iss: SITE,
          aud: ORIGIN,
          htm: method,
          htu: `${ORIGIN}${path}`,
          exp: Math.floor(Date.now() / 1000) + 60,
          ...claims,
        }),
      )
      const sig = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        opts.key ?? keys.privateKey,
        new TextEncoder().encode(`${header}.${payload}`),
      )
      return `Bearer ${header}.${payload}.${b64url(new Uint8Array(sig))}`
    },
  }
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    s.fetches.push({ url: String(url), init })
    return new Response(JSON.stringify({ keys: s.served }), { status: s.status })
  })
  return s
}
