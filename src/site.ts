/**
 * For a product's own site: carries a partner's code from the link a visitor arrives on to the
 * Stripe checkout where they pay. It uses only the standard Request and Response.
 *
 *   captureReferral   on a page request, finds ?ref=<code> and returns the Set-Cookie header that keeps it,
 *                     and whether to count the visit as a click
 *   readReferral      at checkout, reads the code back from the cookie
 *   checkoutReferral  adds the code to the Checkout Session parameters
 */

import { normalizeCode } from "./codes"

export interface ReferralOptions {
  /** The cookie's name. Default: "ref". Give each product its own if several share a domain. */
  cookie?: string
  /**
   * The cookie's domain, like "example.com", which covers every host under it. Default: only the host that
   * set it. Set it when the link lands on one host and the checkout is on another.
   */
  domain?: string
  /** Days the cookie lasts. Use the program config's cookieDays. Default: 60. */
  days?: number
  /** The query parameter of a referral link. Default: "ref". */
  param?: string
}

const COOKIE_NAME = /^[A-Za-z0-9_-]+$/
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i

function settings(opts: ReferralOptions) {
  const cookie = opts.cookie ?? "ref"
  const days = opts.days ?? 60
  if (!COOKIE_NAME.test(cookie)) throw new Error("referral cookie: the name may only contain letters, digits, - or _")
  if (!Number.isInteger(days) || days < 1) throw new Error("referral cookie: days must be a whole number, 1 or more")
  if (opts.domain !== undefined && !DOMAIN.test(opts.domain))
    throw new Error('referral cookie: domain must be a host name like "example.com"')
  const flags = "HttpOnly; Secure; SameSite=Lax"
  // A browser only expires a cookie with the same domain and path, and a host-only cookie is a different cookie from the domain's.
  const end = (scope: string) => `${cookie}=; ${scope}; Max-Age=0; ${flags}`
  const scope = opts.domain ? `Path=/; Domain=${opts.domain.toLowerCase()}` : "Path=/"
  return {
    cookie,
    days,
    param: opts.param ?? "ref",
    set: (code: string) => [
      ...(opts.domain ? [end("Path=/")] : []),
      `${cookie}=${code}; ${scope}; Max-Age=${days * 86_400}; ${flags}`,
    ],
    forget: () => [...(opts.domain ? [end("Path=/")] : []), end(scope)],
  }
}

/** The code in its stored (lower case) form, or null if the value can't be a code. */
export const referralCode = (value: unknown): string | null => normalizeCode(value)

/** The code in the request's referral cookie, or null. Call it on the server when creating the checkout. */
export function readReferral(req: Request, opts: ReferralOptions = {}): string | null {
  const { cookie } = settings(opts)
  // The cookie can arrive twice, host-only and domain-wide, on a site that added the domain
  // option later. Browsers send the older first, so the last valid one is from the latest link.
  let found: string | null = null
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=")
    if (at > 0 && part.slice(0, at).trim() === cookie) found = referralCode(part.slice(at + 1).trim()) ?? found
  }
  return found
}

export interface Referral {
  /** The code the visitor is credited to now: the link's if it has one, otherwise the cookie's. */
  code: string | null
  /**
   * Set-Cookie headers to send when the link named a code. With the domain option there are two: the first
   * expires an older host-only cookie, which the browser would otherwise keep sending beside the new one.
   */
  setCookies: string[]
  /**
   * Whether to count this request as a click, with the lookup binding's visit(code, product). True for a
   * visit by a link whose code isn't in the visitor's cookie yet, so a reload isn't counted. Nor is a browser's
   * prefetch, or the visit after it, which finds the cookie already set.
   */
  clicked: boolean
}

/** A browser loading the page ahead of time, which the visitor may never see. */
const isPrefetch = (req: Request) =>
  /prefetch|prerender/i.test(`${req.headers.get("Sec-Purpose") ?? ""} ${req.headers.get("Purpose") ?? ""}`)

/** Accepts any value that could be a code. A link with an invalid code sets nothing and keeps an earlier cookie. */
export function captureReferral(req: Request, opts: ReferralOptions = {}): Referral {
  const { param, set } = settings(opts)
  const linked = referralCode(new URL(req.url).searchParams.get(param))
  const held = readReferral(req, opts)
  if (!linked) return { code: held, setCookies: [], clicked: false }
  // HttpOnly because page scripts don't need it. Lax so it survives the visitor returning from another site.
  return { code: linked, setCookies: set(linked), clicked: req.method === "GET" && linked !== held && !isPrefetch(req) }
}

/**
 * Like captureReferral, but a link's code replaces the cookie only if isPartner returns something truthy.
 * Other sites add ?ref= to their links too (?ref=producthunt), and that value would otherwise replace a
 * partner's code. If isPartner throws (mid-deploy, say), the code is kept: the program ignores an unknown
 * code, but a dropped link costs a partner the sale.
 */
export async function captureKnownReferral(
  req: Request,
  isPartner: (code: string) => unknown,
  opts: ReferralOptions = {},
): Promise<Referral> {
  const referral = captureReferral(req, opts)
  if (!referral.setCookies.length || !referral.code) return referral
  try {
    if (await isPartner(referral.code)) return referral
  } catch {
    return referral
  }
  return { code: readReferral(req, opts), setCookies: [], clicked: false }
}

/**
 * Returns a new response with the referral cookie added. The body moves to it as a stream, so pass a clone
 * of any response you keep and send again. The new response is marked private, so no shared cache hands
 * one partner's cookie to later visitors. A cache that answers a ?ref= link without reaching the server
 * sets no cookie at all: key it on the query, or leave such requests uncached.
 */
export function withReferral(res: Response, referral: Referral): Response {
  if (!referral.setCookies.length) return res
  const copy = new Response(res.body, res)
  for (const header of referral.setCookies) copy.headers.append("Set-Cookie", header)
  // CDNs honor these before Cache-Control.
  for (const cdn of ["CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Surrogate-Control"]) copy.headers.delete(cdn)
  if (!keptFromSharedCaches(copy.headers.get("Cache-Control") ?? ""))
    copy.headers.set("Cache-Control", "private, no-cache")
  return copy
}

/** True for a bare `private` or `no-store`. `private="X-Header"` covers only that header, so it doesn't count. */
function keptFromSharedCaches(cacheControl: string): boolean {
  // Split on commas, except a comma inside a quoted value.
  const directives = cacheControl.match(/(?:"(?:[^"\\]|\\.)*"|[^,"])+/g) ?? []
  return directives.some((d) => /^(private|no-store)$/i.test(d.trim()))
}

/** Set-Cookie headers that delete the code, for a visitor who declines the cookie. Send every one. */
export function forgetReferral(opts: ReferralOptions = {}): string[] {
  return settings(opts).forget()
}

export interface CheckoutReferral {
  sale: "subscription" | "one_time"
  /** The partner's code, from readReferral or typed by the customer. A null or invalid code adds nothing. */
  code: string | null | undefined
  /**
   * The product's id in the program config. Only needed when the config gives the product a stripeAccount. It
   * is set on every checkout, with a code or without, so that a sale credited by a promotion code names it too.
   */
  product?: string
}

type Fields = Record<string, unknown>
const fields = (v: unknown): Fields => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Fields) : {})

/**
 * Adds the partner's code to the parameters for a Stripe Checkout Session, in the shape Stripe's libraries
 * take. Your parameters are kept and not changed in place. Without a valid code or a product they come
 * back unchanged; with a product, it is named whether or not there is a code.
 *
 *   subscription   subscription_data.metadata.referral_code, which Stripe copies onto every invoice
 *   one_time       metadata.referral_code; client_reference_id is left alone
 */
export function checkoutReferral<P extends Fields>(r: CheckoutReferral, params: P = {} as P): P & Fields {
  const code = referralCode(r.code)
  // The product is named with or without a code: a sale credited by a promotion code has no code here.
  const added = { ...(code && { referral_code: code }), ...(r.product && { referral_product: r.product }) }
  if (!code && !r.product) return params
  if (r.sale === "subscription") {
    const subscription = fields(params.subscription_data)
    return {
      ...params,
      subscription_data: { ...subscription, metadata: { ...fields(subscription.metadata), ...added } },
    }
  }
  return { ...params, metadata: { ...fields(params.metadata), ...added } }
}

/** Adds the code to a Payment Link's URL as client_reference_id. Not for a product with codeIn: "metadata". */
export function paymentLinkWithReferral(link: string, code: string | null | undefined): string {
  const valid = referralCode(code)
  if (!valid) return link
  const url = new URL(link)
  url.searchParams.set("client_reference_id", valid)
  return url.href
}

/** Form-encoded keys for a Stripe request: { a: { b: "c" } } gives [["a[b]", "c"]]. Undefined and null are left out. */
export function formParams(fields: Record<string, unknown>, prefix = ""): [string, string][] {
  return Object.entries(fields).flatMap(([k, v]) => {
    if (v === undefined || v === null) return []
    const key = prefix ? `${prefix}[${k}]` : k
    return typeof v === "object"
      ? formParams(v as Record<string, unknown>, key)
      : [[key, String(v)] as [string, string]]
  })
}
