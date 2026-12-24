/**
 * A site connecting a partner, end to end in the Workers runtime: its ES256
 * signature checked by workerd's WebCrypto, and the grant statements on D1.
 */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { configure, program } from "../../src/config"
import worker from "../../src/service"
import { clearSiteKeys } from "../../src/signed"
import { addPartner, all, ORIGIN, resetDb, workerEnv } from "./helpers"

const SITE = "https://partnerkit.example"
const GRANT = "g".repeat(43)
const EXAMPLE = program()

const b64url = (data: ArrayBuffer | string) =>
  btoa(typeof data === "string" ? data : String.fromCharCode(...new Uint8Array(data)))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")

let keys: CryptoKeyPair
let sent: { to: string | string[]; text: string }[]

beforeEach(async () => {
  await resetDb()
  clearSiteKeys()
  configure({ ...EXAMPLE, connect: [SITE] })
  keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair
  sent = []
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey)
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === `${SITE}/.well-known/jwks.json`) return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "k1" }] }))
    throw new Error(`unexpected outbound fetch: ${url}`)
  })
})
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
})

async function call(method: string, path: string, init: { claims?: object; origin?: boolean } = {}) {
  const headers: Record<string, string> = {}
  if (init.claims) {
    const head = b64url(JSON.stringify({ alg: "ES256", kid: "k1" }))
    const body = b64url(
      JSON.stringify({
        iss: SITE,
        aud: ORIGIN,
        htm: method,
        htu: `${ORIGIN}${path}`,
        exp: Math.floor(Date.now() / 1000) + 60,
        ...init.claims,
      }),
    )
    const sig = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keys.privateKey,
      new TextEncoder().encode(`${head}.${body}`),
    )
    headers.Authorization = `Bearer ${head}.${body}.${b64url(sig)}`
  }
  if (init.origin) headers.Origin = ORIGIN
  const ctx = createExecutionContext()
  const env = {
    ...workerEnv,
    EMAIL: { send: async (m: (typeof sent)[number]) => (sent.push(m), { messageId: "m" }) },
  }
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers }), env, ctx)
  await waitOnExecutionContext(ctx)
  return res
}

it("asks a partner, reads once they approve, and stops when the site gives the grant up", async () => {
  await addPartner("sarah")
  const read = () => call("GET", "/feed/v1/summary", { claims: { grant: GRANT } })

  const asked = await call("POST", "/connect/v1/grants", { claims: { email: "sarah@example.com", grant: GRANT } })
  expect([asked.status, await asked.json()]).toEqual([202, { asked: true }])
  expect(sent).toHaveLength(1)
  expect((await read()).status).toBe(403)

  // Asked again at once: the gap holds, in one statement on D1.
  await call("POST", "/connect/v1/grants", { claims: { email: "sarah@example.com", grant: GRANT } })
  expect(sent).toHaveLength(1)
  expect(await all("SELECT closed_at FROM grant_requests")).toEqual([{ closed_at: null }])

  const link = new URL(/https:\/\/\S+\/portal\/connect\/[A-Za-z0-9_-]{43}/.exec(sent[0].text)![0]).pathname
  expect((await call("GET", link)).status).toBe(200)
  expect((await read()).status).toBe(403)
  expect((await call("POST", link, { origin: true })).status).toBe(200)
  expect((await call("POST", link, { origin: true })).status).toBe(400)

  const summary = await read()
  expect(summary.status).toBe(200)
  expect(((await summary.json()) as { products: unknown[] }).products).toHaveLength(2)

  // A request signed by another key is refused.
  keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair
  expect((await read()).status).toBe(401)
})

it("gives a grant up on the site's DELETE", async () => {
  await addPartner("sarah")
  await call("POST", "/connect/v1/grants", { claims: { email: "sarah@example.com", grant: GRANT } })
  const gone = await call("DELETE", "/connect/v1/grants", { claims: { grant: GRANT } })
  expect([gone.status, await gone.json()]).toEqual([200, { revoked: true }])
  expect(await all("SELECT 1 FROM grants")).toEqual([])
})
