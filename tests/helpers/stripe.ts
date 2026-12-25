import { signPayload } from "../../src/stripe/signature"
import type { Env, Product } from "../../src/env"
import worker from "../../src/service"

export const SECRETS: Record<Product, string> = { cadence: "whsec_cb_test", harbor: "whsec_hv_test" }

let n = 0
export function event(type: string, object: Record<string, unknown>, created = Math.floor(Date.now() / 1000)) {
  return { id: `evt_${++n}`, type, created, livemode: true, data: { object } }
}

export async function deliver(env: Env, product: Product, evt: object, secret = SECRETS[product]) {
  const payload = JSON.stringify(evt)
  const t = Math.floor(Date.now() / 1000)
  const sig = await signPayload(payload, secret, t)
  const res = await worker.fetch(
    new Request(`https://partners.works.example/webhooks/${product}`, {
      method: "POST",
      body: payload,
      headers: { "Stripe-Signature": `t=${t},v1=${sig}` },
    }),
    env,
    { waitUntil() {} },
  )
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}
