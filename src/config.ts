/**
 * The program config: who runs the program and which products it pays on. Terms are read each
 * time a sale is recorded, so a changed rate applies to sales recorded after the deploy, and a
 * commission keeps the rate it was recorded with.
 */

export interface ProductConfig {
  /** The name partners and admins see, like "Example Notes". */
  name: string
  /** Where the product's referral link points, like "https://notes.example.com/". */
  url: string
  /** A sentence or two a partner can paste into a newsletter. The referral link follows it. */
  blurb: string
  /** A "subscription" earns on each invoice.paid. A "one_time" product earns on checkout.session.completed. */
  sale: "subscription" | "one_time"
  /**
   * What partners earn. rateBps is the share of the pre-tax payment in basis points (2000 is 20%). months is
   * how long a customer's subscription payments earn, counted from that customer's first commissioned payment
   * (coming back after cancelling doesn't restart it), or null for no limit; it must be null for one_time.
   * holdDays is how long a commission waits before it can be paid out.
   */
  terms: { rateBps: number; months: number | null; holdDays: number }
  /**
   * A name for the Stripe account, like "main". Set the same name on every product of the same kind of sale
   * that shares the account; otherwise leave it out. With it set, a product records only the sales whose
   * metadata.referral_product is its id.
   */
  stripeAccount?: string
  /**
   * Where a one_time sale carries the partner's code. Default: metadata.referral_code, then
   * client_reference_id. Set "metadata" if your checkout uses client_reference_id for an id of its own.
   */
  codeIn?: "metadata"
  /** What one one_time sale is called, in lower case, like "license". Default: "purchase". */
  item?: string
  /** A sentence added to this product's terms in the portal. */
  termsNote?: string
  /** Hides the product from partners. Sales that name a partner's code still earn. One product must stay listed. */
  unlisted?: boolean
}

export interface ProgramConfig {
  /** The company running the program, like "Example Co". */
  company: string
  /** The company site's origin, like "https://example.com". The program page is on it. SITE_ORIGIN overrides it. */
  site: string
  /**
   * The program page's path on that site, with no trailing slash (or "/" alone). Default: "/partners". The
   * thank-you page is this plus "/thanks". If the site is this service's address, its built-in page is served here.
   */
  programPath?: string
  /** Days a visitor stays credited after following a partner link. Match your product sites' cookie. Default: 60. */
  cookieDays?: number
  /** Products by id, in portal order. An id is a lower case letter, then up to 31 lower case letters, digits or _. */
  products: Record<string, ProductConfig>
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/** Only characters a URL carries unchanged, and no "." or ".." segment, so a browser requests exactly this text. */
const PROGRAM_PATH = /^\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)*)?$/

/** A product id appears in the webhook path, in every table's product column and, upper-cased, in its secrets' names. */
export const PRODUCT_ID = /^[a-z][a-z0-9_]{0,31}$/

/** Returns the config, or throws an Error that names the field that is wrong. */
export function checkProgram(config: ProgramConfig): ProgramConfig {
  const fail = (what: string): never => {
    throw new Error(`program.config: ${what}`)
  }
  const httpsUrl = (value: unknown) => {
    try {
      return typeof value === "string" && new URL(value).protocol === "https:"
    } catch {
      return false
    }
  }
  const wholeFrom = (value: unknown, min: number) => Number.isInteger(value) && (value as number) >= min

  // Used in email subjects and the From name, so it must be one line.
  if (typeof config.company !== "string" || !config.company.trim() || CONTROL.test(config.company))
    fail("company is required and must be one line")
  // Also the Origin the application form posts from, so it can't have a path.
  if (!httpsUrl(config.site) || new URL(config.site).origin !== config.site.replace(/\/$/, ""))
    fail("site must be an https origin, like https://example.com")
  if (config.programPath !== undefined && !PROGRAM_PATH.test(config.programPath))
    fail('programPath must be a path like "/partners" or "/", using only letters, digits, - . _ ~')
  if (config.cookieDays !== undefined && !wholeFrom(config.cookieDays, 1))
    fail("cookieDays must be a whole number of days, 1 or more")

  const ids = Object.keys(config.products ?? {})
  if (ids.length === 0) fail("at least one product is required")
  for (const id of ids) {
    const p = config.products[id]!
    const at = `products.${id}`
    if (!PRODUCT_ID.test(id))
      fail(
        `product id "${id}" must start with a lower case letter and contain only lower case letters, digits or _ (at most 32 characters)`,
      )
    if (!p || typeof p !== "object") fail(`${at} must be an object`)
    if (typeof p.name !== "string" || !p.name.trim()) fail(`${at}.name is required`)
    if (!httpsUrl(p.url)) fail(`${at}.url must be an https URL`)
    if (typeof p.blurb !== "string") fail(`${at}.blurb is required`)
    if (p.sale !== "subscription" && p.sale !== "one_time") fail(`${at}.sale must be "subscription" or "one_time"`)
    const t = p.terms
    if (!t) fail(`${at}.terms is required`)
    if (!wholeFrom(t.rateBps, 0) || t.rateBps > 10000)
      fail(`${at}.terms.rateBps must be a whole number from 0 to 10000`)
    if (t.months !== null && !wholeFrom(t.months, 1))
      fail(`${at}.terms.months must be null or a whole number, 1 or more`)
    if (p.sale === "one_time" && t.months !== null) fail(`${at}.terms.months must be null for a one_time product`)
    if (!wholeFrom(t.holdDays, 0)) fail(`${at}.terms.holdDays must be a whole number of days, 0 or more`)
    if (p.unlisted !== undefined && typeof p.unlisted !== "boolean") fail(`${at}.unlisted must be true or false`)
    if (
      p.stripeAccount !== undefined &&
      (typeof p.stripeAccount !== "string" || !p.stripeAccount.trim() || CONTROL.test(p.stripeAccount))
    ) {
      fail(`${at}.stripeAccount must be a name for the Stripe account, or omitted`)
    }
    if (p.codeIn !== undefined && (p.codeIn !== "metadata" || p.sale !== "one_time"))
      fail(`${at}.codeIn can only be "metadata", and only on a one_time product`)
    if (p.item !== undefined && (typeof p.item !== "string" || !p.item.trim()))
      fail(`${at}.item must be a word or two, or omitted`)
    if (p.termsNote !== undefined && (typeof p.termsNote !== "string" || !p.termsNote.trim()))
      fail(`${at}.termsNote must be a sentence, or omitted`)
  }
  // The welcome email and the links page need something to promote.
  if (ids.every((id) => config.products[id]!.unlisted)) fail("at least one product must not be unlisted")
  return config
}

let configured: ProgramConfig | undefined

/** Validates and sets the program. createProgram calls this once as the Worker loads. Returns the previous config, if any. */
export function configure(config: ProgramConfig): ProgramConfig | undefined {
  const previous = configured
  configured = checkProgram(config)
  return previous
}

export function program(): ProgramConfig {
  if (!configured)
    throw new Error("No program is configured: export default createProgram(config) from the Worker's entry file")
  return configured
}

/** A product id. */
export type Product = string

export const productIds = (): Product[] => Object.keys(program().products)
export const isProduct = (id: string): boolean => Object.hasOwn(program().products, id)
/** Undefined for a product the config no longer lists. Its old rows remain. */
export const productConfig = (id: Product): ProductConfig | undefined =>
  isProduct(id) ? program().products[id] : undefined
export const productName = (id: Product): string => productConfig(id)?.name ?? id
export const offeredProducts = (): [Product, ProductConfig][] =>
  Object.entries(program().products).filter(([, p]) => !p.unlisted)

export const programName = (): string => `${program().company} Partners`
export const programPath = (): string => program().programPath ?? "/partners"
/** "/partners/thanks", or "/thanks" when the program page is the site's home page. */
export const thanksPath = (): string => `${programPath() === "/" ? "" : programPath()}/thanks`
export const cookieDays = (): number => program().cookieDays ?? 60

/** "A", "A and B", "A, B and C". */
export function joinNames(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

/** The environment name of a product's secret, like STRIPE_WEBHOOK_SECRET_NOTES. */
export const secretName = (prefix: "STRIPE_WEBHOOK_SECRET" | "STRIPE_KEY", product: Product) =>
  `${prefix}_${product.toUpperCase()}` as `${typeof prefix}_${string}`
