/**
 * A product site as a Cloudflare Worker: it remembers the partner's code from
 * a `?ref=` link and puts it on the Stripe Checkout Session. CI type-checks
 * this file against the package, so it stays current.
 */
import { captureKnownReferral, checkoutReferral, formParams, readReferral, withReferral } from "partnerkit/site"

interface Env {
  /** Service binding to the partner program Worker's PartnerLookup entrypoint. */
  PARTNERS: {
    partner(code: string): Promise<{ code: string; name: string } | null>
    visit(code: string | null, product: string): Promise<void>
  }
  STRIPE_SECRET_KEY: string
  PRICE_ID: string
}

export default {
  async fetch(request: Request, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === "POST" && url.pathname === "/checkout") {
      const params = checkoutReferral(
        { sale: "subscription", code: readReferral(request) },
        {
          mode: "subscription",
          line_items: [{ price: env.PRICE_ID, quantity: 1 }],
          success_url: `${url.origin}/welcome`,
          cancel_url: `${url.origin}/pricing`,
        },
      )
      const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
        body: new URLSearchParams(formParams(params)),
      })
      if (!res.ok) return new Response("Checkout is unavailable.", { status: 502 })
      const session = (await res.json()) as { url: string }
      return Response.redirect(session.url, 303)
    }

    // Every page: keep the code from a partner's link in a cookie.
    const referral = await captureKnownReferral(request, (code) => env.PARTNERS.partner(code))
    // Only for a product with countClicks: "notes" is its id in the program's config.
    if (referral.clicked) ctx.waitUntil(env.PARTNERS.visit(referral.code, "notes"))
    const page = new Response("<h1>Pricing</h1>", { headers: { "Content-Type": "text/html; charset=utf-8" } })
    return withReferral(page, referral)
  },
}
