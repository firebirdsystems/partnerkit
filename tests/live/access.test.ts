/**
 * Checks admin's Cloudflare Access verification against a real Access team:
 * its signing keys and a token it issued. The unit suite only signs tokens
 * with its own keys. Run this once ACCESS_TEAM_DOMAIN and ACCESS_AUD are set
 * up (template/README.md, step 4), and again after changing the Access
 * application:
 *
 *   ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com ACCESS_AUD=<aud tag> \
 *   ACCESS_TOKEN=$(cloudflared access token -app=https://partners.works.example/admin) \
 *   npm run test:live
 *
 * Without ACCESS_TOKEN only the keys are checked. If cloudflared has no token
 * yet, run `cloudflared access login https://partners.works.example/admin`
 * first.
 */
import { beforeEach, describe, expect, it } from "vitest"
import { accessEmail, clearAccessCache } from "../../src/access"
import type { Env } from "../../src/env"

const domain = process.env.ACCESS_TEAM_DOMAIN
const aud = process.env.ACCESS_AUD
const token = process.env.ACCESS_TOKEN
const configured = !!domain && !domain.startsWith("REPLACE-ME") && !!aud

const env: Env = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: aud }
const admin = (jwt: string) =>
  new Request("https://partners.works.example/admin", { headers: { "Cf-Access-Jwt-Assertion": jwt } })

beforeEach(() => clearAccessCache())

describe.skipIf(!configured)("Cloudflare Access, live", () => {
  it("publishes RS256 signing keys the Worker can import", async () => {
    const res = await fetch(`https://${domain}/cdn-cgi/access/certs`)
    expect(res.ok).toBe(true)
    const { keys } = (await res.json()) as { keys: { kid: string; kty: string; n: string; e: string; alg?: string }[] }
    expect(keys.length).toBeGreaterThan(0)
    for (const k of keys) {
      expect(k).toMatchObject({ kty: "RSA", kid: expect.any(String), n: expect.any(String), e: expect.any(String) })
      await crypto.subtle.importKey(
        "jwk",
        { kty: k.kty, n: k.n, e: k.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      )
    }
  })

  describe.skipIf(!token)("with a token Access issued", () => {
    it("is accepted with the signed-in email", async () => {
      expect(await accessEmail(admin(token!), env)).toMatch(/@/)
    })

    it("is refused for another application's AUD", async () => {
      expect(await accessEmail(admin(token!), { ...env, ACCESS_AUD: "not-this-application" })).toBeNull()
    })

    it("is refused once its signature is changed", async () => {
      const [h, p, s] = token!.split(".")
      const flipped = s.slice(0, -2) + (s.at(-2) === "A" ? "B" : "A") + s.at(-1)
      expect(await accessEmail(admin(`${h}.${p}.${flipped}`), env)).toBeNull()
    })
  })
})

it.runIf(!configured)("is skipped: set ACCESS_TEAM_DOMAIN and ACCESS_AUD (and ACCESS_TOKEN) to run", () => {})
