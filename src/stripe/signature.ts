/** Stripe webhook signatures. */

const SIGNATURE_TOLERANCE_SECONDS = 300

export const STRIPE_SIGNATURE = /^t=\d+,(?:v\d=[0-9a-f]{64},?)+$/

const hmacKey = (secret: string, use: "sign" | "verify") =>
  crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use])

const signedContent = (payload: string, timestamp: number) => new TextEncoder().encode(`${timestamp}.${payload}`)

function fromHex(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return null
  return Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16))
}

export async function signPayload(payload: string, secret: string, timestamp: number): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), signedContent(payload, timestamp))
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** Checks a Stripe-Signature header (t=<unix>,v1=<hex>[,v1=<hex>]) against the raw body. */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header) return false
  let timestamp = NaN
  const signatures: string[] = []
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2)
    if (k === "t") timestamp = Number(v)
    else if (k === "v1" && v) signatures.push(v)
  }
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false
  const key = await hmacKey(secret, "verify")
  const content = signedContent(payload, timestamp)
  for (const signature of signatures) {
    const mac = fromHex(signature)
    if (mac && (await crypto.subtle.verify("HMAC", key, mac, content))) return true
  }
  return false
}
