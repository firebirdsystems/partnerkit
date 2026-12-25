import { beforeEach, describe, expect, it } from "vitest"
import { signPayload, verifyStripeSignature } from "../src/stripe/signature"

const SECRET = "whsec_unit"
const NOW = 1_800_000_000
const PAYLOAD = '{"id":"evt_x"}'

describe("verifyStripeSignature", () => {
  let sig: string
  beforeEach(async () => {
    sig = await signPayload(PAYLOAD, SECRET, NOW)
  })
  const verify = (header: string | null, now = NOW, payload = PAYLOAD) =>
    verifyStripeSignature(payload, header, SECRET, now)

  it("accepts a correct signature", async () => {
    expect(await verify(`t=${NOW},v1=${sig}`)).toBe(true)
  })

  it("accepts the fields in any order", async () => {
    expect(await verify(`v1=${sig},t=${NOW}`)).toBe(true)
  })

  it("rejects a missing or empty header", async () => {
    expect(await verify(null)).toBe(false)
    expect(await verify("")).toBe(false)
  })

  it("rejects a missing or non-numeric timestamp", async () => {
    expect(await verify(`v1=${sig}`)).toBe(false)
    expect(await verify(`t=abc,v1=${sig}`)).toBe(false)
    expect(await verify(`t=,v1=${sig}`, 0)).toBe(false)
    expect(await verify(`t=Infinity,v1=${sig}`)).toBe(false)
  })

  it("rejects a genuine MAC made over a non-numeric timestamp", async () => {
    // Number("abc") is NaN, so the signed content would read "NaN.<payload>".
    const nanSig = await signPayload(PAYLOAD, SECRET, Number.NaN)
    expect(await verify(`t=abc,v1=${nanSig}`)).toBe(false)
    expect(await verify(`t=abc,v1=${nanSig},v1=${sig}`)).toBe(false)
  })

  it("rejects a header with no v1, or an empty v1", async () => {
    expect(await verify(`t=${NOW}`)).toBe(false)
    expect(await verify(`t=${NOW},v1=`)).toBe(false)
    // v0 is Stripe's test-only scheme and must not count as a signature.
    expect(await verify(`t=${NOW},v0=${sig}`)).toBe(false)
    expect(await verify(`t=${NOW},x=${sig}`)).toBe(false)
  })

  it("rejects a v1 that isn't lowercase hex of whole bytes", async () => {
    expect(await verify(`t=${NOW},v1=${sig.toUpperCase()}`)).toBe(false)
    expect(await verify(`t=${NOW},v1=${sig}a`)).toBe(false)
    expect(await verify(`t=${NOW},v1=${sig.slice(0, -1)}`)).toBe(false)
    expect(await verify(`t=${NOW},v1=${sig.slice(0, -2)}zz`)).toBe(false)
  })

  it("rejects a signature over another payload, secret, or timestamp", async () => {
    expect(await verify(`t=${NOW},v1=${sig}`, NOW, PAYLOAD + " ")).toBe(false)
    expect(await verifyStripeSignature(PAYLOAD, `t=${NOW},v1=${sig}`, "whsec_other", NOW)).toBe(false)
    expect(await verify(`t=${NOW + 1},v1=${sig}`)).toBe(false)
  })

  it("accepts a timestamp 300 seconds old or ahead", async () => {
    expect(await verify(`t=${NOW},v1=${sig}`, NOW + 300)).toBe(true)
    expect(await verify(`t=${NOW},v1=${sig}`, NOW - 300)).toBe(true)
  })

  it("rejects a timestamp 301 seconds old or ahead", async () => {
    expect(await verify(`t=${NOW},v1=${sig}`, NOW + 301)).toBe(false)
    expect(await verify(`t=${NOW},v1=${sig}`, NOW - 301)).toBe(false)
  })

  it("defaults the clock to now", async () => {
    const t = Math.floor(Date.now() / 1000)
    const fresh = await signPayload(PAYLOAD, SECRET, t)
    expect(await verifyStripeSignature(PAYLOAD, `t=${t},v1=${fresh}`, SECRET)).toBe(true)
    expect(await verifyStripeSignature(PAYLOAD, `t=${NOW},v1=${sig}`, SECRET)).toBe(false)
  })

  it("accepts when any one of several v1 signatures is valid", async () => {
    const wrong = await signPayload(PAYLOAD, "whsec_old", NOW)
    expect(await verify(`t=${NOW},v1=${wrong},v1=${sig}`)).toBe(true)
    expect(await verify(`t=${NOW},v1=nothex,v1=${sig}`)).toBe(true)
    expect(await verify(`t=${NOW},v1=${sig},v1=${wrong}`)).toBe(true)
    expect(await verify(`t=${NOW},v1=${wrong},v1=nothex`)).toBe(false)
  })

  it("signs as lowercase, zero-padded hex SHA-256 HMAC", async () => {
    expect(sig).toMatch(/^[0-9a-f]{64}$/)
    const { createHmac } = await import("node:crypto")
    expect(sig).toBe(createHmac("sha256", SECRET).update(`${NOW}.${PAYLOAD}`).digest("hex"))
  })
})
