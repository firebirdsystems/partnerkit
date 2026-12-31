/**
 * The program config: who runs the program and which products it pays on. Terms are read each
 * time a sale is recorded, so a changed rate applies to sales recorded after the deploy, and a
 * commission keeps the rate it was recorded with.
 */

import { COLOR_NAMES, HEX_COLOR, isSvg } from "./look"

export interface ProductConfig {
  /** The name partners and admins see, like "Example Notes". */
  name: string
  /** Where the product's referral link points, like "https://notes.example.com/". */
  url: string
  /** A sentence or two a partner can paste into a newsletter. The referral link follows it. */
  blurb: string
  /** A "subscription" earns on each invoice.paid. A "one_time" product earns on checkout.session.completed. */
  sale: "subscription" | "one_time"
  terms: TermsConfig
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
  /**
   * Credits a sale to a partner when the customer pays with that partner's Stripe promotion code, for partners
   * whose audience hears a code and never follows a link. A promotion code is a partner's when its text is the
   * partner's code ("SARAH"), or when its metadata.referral_code in Stripe is ("SARAH20" with referral_code
   * "sarah"). It then counts ahead of a link's code, and a subscription's later payments stay with that partner.
   * Needs STRIPE_KEY_<ID> with Promotion Codes read, and with Invoices read (subscription) or Checkout Sessions
   * read (one_time).
   */
  promotionCodes?: boolean
  /**
   * Shows partners how many visitors their links bring, and how many became customers. Your product's
   * site has to report each visit (see docs/campaigns.md). Default: false.
   */
  countClicks?: boolean
  /** What one one_time sale is called, in lower case, like "license". Default: "purchase". */
  item?: string
  /** A sentence added to this product's terms in the portal. */
  termsNote?: string
  /**
   * Up to 5 more pieces of wording a partner can copy, each shown on their links page with their link after it:
   * a social post, a line for a video description. The blurb is the first; these follow it.
   */
  samples?: string[]
  /** Hides the product from partners. Sales that name a partner's code still earn. One product must stay listed. */
  unlisted?: boolean
}

/**
 * What a product pays. Give one of `rateBps` and `amounts`, and one of `months` and `payments`:
 *
 *   { rateBps: 2000, months: 12, holdDays: 60 }                        20% of each payment for 12 months
 *   { rateBps: 2000, payments: 1, holdDays: 60 }                       20% of each customer's first payment
 *   { amounts: { usd: 1500, eur: 1400 }, payments: 1, holdDays: 60 }   $15 or €14 for each new subscriber
 *   { amounts: { usd: 500 }, months: 12, holdDays: 60 }                $5 a payment for 12 months
 *
 * Terms are read when each payment is recorded. Shortening `months`, or moving to `payments`, therefore ends
 * the commission on subscriptions already running, at their next payment that the new terms leave out.
 */
export interface TermsConfig {
  /** The partner's share of the pre-tax payment, in basis points: 2000 is 20%. */
  rateBps?: number
  /**
   * In place of rateBps: a fixed amount for each payment that earns, by the currency the customer pays in,
   * in that currency's smallest unit as Stripe counts it. { usd: 1500 } is $15, and { jpy: 1500 } is ¥1500.
   * A payment in a currency not listed earns nothing, and is listed under Not recorded. The amount isn't
   * capped at what the customer paid, so a heavily discounted payment still earns all of it.
   */
  amounts?: Record<string, number>
  /**
   * How long a customer's subscription payments earn, counted from that customer's first commissioned payment
   * (coming back after cancelling doesn't restart it), or null for no limit. It must be null for a one_time
   * product.
   */
  months?: number | null
  /**
   * In place of months, on a subscription: how many of a customer's payments earn, counted from their first
   * commissioned payment. Only 1 for now: the first payment and none after it, whatever the billing period.
   */
  payments?: 1
  /** Days a commission waits before it can be paid out, so that refunds and chargebacks can settle first. */
  holdDays: number
}

/** What partners may use to promote you, shown on their links page. */
export interface MaterialsConfig {
  /** A sentence or two on using them, like "Use the logo as it is, on white or black." */
  note?: string
  /** Up to 20 files to download, each an https address with a label: logos, screenshots, a brand guide. */
  files?: { label: string; url: string }[]
}

/** Colors as "#rrggbb". Any you leave out keep the scheme's own. */
export interface LookColors {
  background?: string
  /** Behind table headings, boxes and forms. */
  card?: string
  border?: string
  text?: string
  /** Notes, column headings and menu links. */
  muted?: string
  /** Links, buttons and the program's name. It is also used as text, so it must read well on the background. */
  accent?: string
  /** The text on a button. Default: near-black or white, whichever reads better on the accent. */
  onAccent?: string
  /** Error messages and reversed commissions. */
  error?: string
}

export interface LookConfig {
  /** The colors to start from: "dark" or "light". Default: "dark". */
  scheme?: "dark" | "light"
  colors?: LookColors
  /** The https address of an image shown beside the program's name, 28 pixels high. */
  logo?: string
  /**
   * The https address of a PNG or JPEG for the top of emails, shown 40 pixels high. Many mail apps can't show an SVG.
   * Default: the logo, or the company's name if that is an SVG or not set.
   */
  emailLogo?: string
  /** The last line of the payout email. Default: "Thank you for recommending us." */
  payoutSignOff?: string
  /**
   * CSS added after the pages' own, for anything the colors don't cover. It can use fonts already on the
   * visitor's device, but can't load any files. Page markup can change in a release, so check it after upgrading.
   */
  css?: string
}

/** The program's own terms, which you write and host. docs/agreement.md says what partnerkit does with them. */
export interface AgreementConfig {
  /** The terms' address, over https. Keep each version you publish: partnerkit records this address, not the text. */
  url: string
  /**
   * Names this version, like "2027-01-15": up to 40 letters, digits, - . or _. A new one asks every partner to accept
   * again. Your own application form's checkbox must send the same text.
   */
  version: string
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
  /**
   * The smallest balance you pay out, in whole units of its currency: 50 is $50, or ¥50. Smaller ones roll over.
   * Default: 25.
   */
  minimumPayout?: number
  /**
   * Shows the public how many partners you have paid and about how much in all, on the built-in program page and
   * in the program description. So that no one partner's payout can be worked out, amounts are rounded down, and
   * payouts are added a whole month or more at a time, once they went to at least 5 partners. Default: false.
   */
  showTotals?: boolean
  /**
   * Emails ADMIN_EMAIL what is waiting: applications, payouts due, and sales that named a partner or a product
   * and weren't recorded. At most once a week, from the daily run, and not when there is nothing. Default: true.
   */
  weeklySummary?: boolean
  /**
   * How many partners are emailed at a time about payouts recorded together, or for an email you write to them all:
   * by a press of the button, and by each daily run. Up to 1000, for the Workers Paid plan. The Free plan allows a
   * run few requests, so leave it there. Default: 20.
   */
  emailsPerRun?: number
  /** Terms that applicants must accept and partners are asked to. Default: none, and nothing is recorded. */
  agreement?: AgreementConfig
  /** Logos and other files partners may use, and a note on using them, on the portal's links page. */
  materials?: MaterialsConfig
  /** Colors, logo and CSS for the portal, the admin and the built-in program page. Emails take the logo and accent. */
  look?: LookConfig
  /**
   * Sites that may ask your partners to show them their earnings, by origin, like ["https://partnerkit.net"].
   * A site reads nothing until a partner approves it, from an email you send them, and then only that partner's
   * earnings totals. Each site must publish its keys at /.well-known/jwks.json. Default: none.
   */
  connect?: string[]
  /** Products by id, in portal order. An id is a lower case letter, then up to 31 lower case letters, digits or _. */
  products: Record<string, ProductConfig>
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/** Only characters a URL carries unchanged, and no "." or ".." segment, so a browser requests exactly this text. */
const PROGRAM_PATH = /^\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)*)?$/

/** Each site's keys are fetched and kept, so the list is short. */
const MAX_CONNECT_SITES = 5

/** A product id appears in the webhook path, in every table's product column and, upper-cased, in its secrets' names. */
export const PRODUCT_ID = /^[a-z][a-z0-9_]{0,31}$/

function httpsUrl(value: unknown): boolean {
  try {
    return typeof value === "string" && new URL(value).protocol === "https:"
  } catch {
    return false
  }
}

type Fail = (what: string) => never
/** Each setting of T. A Record, so that leaving one out is a type error. */
type Settings<T> = Record<keyof T, true>

const PROGRAM: Settings<ProgramConfig> = {
  company: true,
  site: true,
  programPath: true,
  cookieDays: true,
  minimumPayout: true,
  showTotals: true,
  weeklySummary: true,
  emailsPerRun: true,
  agreement: true,
  materials: true,
  look: true,
  connect: true,
  products: true,
}
const PRODUCT: Settings<ProductConfig> = {
  name: true,
  url: true,
  blurb: true,
  sale: true,
  terms: true,
  stripeAccount: true,
  codeIn: true,
  promotionCodes: true,
  countClicks: true,
  item: true,
  termsNote: true,
  samples: true,
  unlisted: true,
}
const TERMS: Settings<TermsConfig> = { rateBps: true, amounts: true, months: true, payments: true, holdDays: true }
const AGREEMENT: Settings<AgreementConfig> = { url: true, version: true }
const MATERIALS: Settings<MaterialsConfig> = { note: true, files: true }
const LOOK: Settings<LookConfig> = {
  scheme: true,
  colors: true,
  logo: true,
  emailLogo: true,
  payoutSignOff: true,
  css: true,
}

/** Refuses a name that isn't a setting. Ignored, a misspelled stripeAccount could credit sales to the wrong product. */
function onlySettings(value: object, known: Record<string, true>, prefix: string, fail: Fail) {
  for (const key of Object.keys(value)) if (!Object.hasOwn(known, key)) fail(`${prefix}${key} is not a setting`)
}

/** Returns the config, or throws an Error that names the field that is wrong. */
export function checkProgram(config: ProgramConfig): ProgramConfig {
  const fail: Fail = (what) => {
    throw new Error(`program.config: ${what}`)
  }

  onlySettings(config, PROGRAM, "", fail)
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
  if (config.minimumPayout !== undefined && !wholeFrom(config.minimumPayout, 1))
    fail("minimumPayout must be a whole number, 1 or more")
  if (config.showTotals !== undefined && typeof config.showTotals !== "boolean")
    fail("showTotals must be true or false")
  if (config.weeklySummary !== undefined && typeof config.weeklySummary !== "boolean")
    fail("weeklySummary must be true or false")
  if (
    config.emailsPerRun !== undefined &&
    (!wholeFrom(config.emailsPerRun, 1) || config.emailsPerRun > MAX_EMAILS_PER_RUN)
  )
    fail(`emailsPerRun must be a whole number from 1 to ${MAX_EMAILS_PER_RUN}`)
  if (config.agreement !== undefined) checkAgreement(config.agreement, fail)
  if (config.materials !== undefined) checkMaterials(config.materials, fail)
  if (config.look !== undefined) checkLook(config.look, fail)
  if (config.connect !== undefined) {
    // Compared with a signed request's issuer as text, so each must be exactly an origin.
    const isOrigin = (v: unknown) => httpsUrl(v) && new URL(v as string).origin === v
    if (!Array.isArray(config.connect) || config.connect.length > MAX_CONNECT_SITES || !config.connect.every(isOrigin))
      fail(
        `connect must be a list of up to ${MAX_CONNECT_SITES} https origins, like ["https://partnerkit.net"], with no path or trailing slash`,
      )
  }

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
    onlySettings(p, PRODUCT, `${at}.`, fail)
    if (typeof p.name !== "string" || !p.name.trim()) fail(`${at}.name is required`)
    if (!httpsUrl(p.url)) fail(`${at}.url must be an https URL`)
    if (typeof p.blurb !== "string") fail(`${at}.blurb is required`)
    if (p.sale !== "subscription" && p.sale !== "one_time") fail(`${at}.sale must be "subscription" or "one_time"`)
    checkTerms(p, `${at}.terms`, fail)
    if (p.unlisted !== undefined && typeof p.unlisted !== "boolean") fail(`${at}.unlisted must be true or false`)
    if (
      p.stripeAccount !== undefined &&
      (typeof p.stripeAccount !== "string" || !p.stripeAccount.trim() || CONTROL.test(p.stripeAccount))
    ) {
      fail(`${at}.stripeAccount must be a name for the Stripe account, or omitted`)
    }
    if (p.codeIn !== undefined && (p.codeIn !== "metadata" || p.sale !== "one_time"))
      fail(`${at}.codeIn can only be "metadata", and only on a one_time product`)
    if (p.promotionCodes !== undefined && typeof p.promotionCodes !== "boolean")
      fail(`${at}.promotionCodes must be true or false`)
    if (p.countClicks !== undefined && typeof p.countClicks !== "boolean")
      fail(`${at}.countClicks must be true or false`)
    if (p.item !== undefined && (typeof p.item !== "string" || !p.item.trim()))
      fail(`${at}.item must be a word or two, or omitted`)
    if (p.termsNote !== undefined && (typeof p.termsNote !== "string" || !p.termsNote.trim()))
      fail(`${at}.termsNote must be a sentence, or omitted`)
    if (
      p.samples !== undefined &&
      (!Array.isArray(p.samples) ||
        p.samples.length > MAX_SAMPLES ||
        !p.samples.every((s) => typeof s === "string" && s.trim()))
    )
      fail(`${at}.samples must be a list of up to ${MAX_SAMPLES} pieces of text`)
  }
  // The welcome email and the links page need something to promote.
  if (ids.every((id) => config.products[id]!.unlisted)) fail("at least one product must not be unlisted")
  return config
}

const MAX_SAMPLES = 5
/** About as many as a daily run has time for, one after another. */
const MAX_EMAILS_PER_RUN = 1000
const MAX_FILES = 20

const wholeFrom = (value: unknown, min: number) => Number.isSafeInteger(value) && (value as number) >= min

function checkTerms(p: ProductConfig, at: string, fail: Fail) {
  const t = p.terms as { [K in "rateBps" | "amounts" | "months" | "payments" | "holdDays"]?: unknown } | undefined
  if (typeof t !== "object" || t === null) return fail(`${at} is required`)
  onlySettings(t, TERMS, `${at}.`, fail)
  if ((t.rateBps === undefined) === (t.amounts === undefined)) fail(`${at} must have rateBps or amounts, and not both`)
  if (t.rateBps !== undefined && (!wholeFrom(t.rateBps, 0) || (t.rateBps as number) > 10000))
    fail(`${at}.rateBps must be a whole number from 0 to 10000`)
  if (t.amounts !== undefined) {
    const amounts = t.amounts
    if (typeof amounts !== "object" || amounts === null || Array.isArray(amounts) || Object.keys(amounts).length === 0)
      fail(`${at}.amounts must give an amount for at least one currency, like { usd: 1500 }`)
    for (const [currency, cents] of Object.entries(amounts as object)) {
      if (!/^[a-z]{3}$/.test(currency))
        fail(`${at}.amounts.${currency} must be named by a currency's three lower case letters, like usd`)
      if (!wholeFrom(cents, 0))
        fail(
          `${at}.amounts.${currency} must be a whole number, 0 or more, in the currency's smallest unit: 1500 is $15`,
        )
    }
  }
  if ((t.months === undefined) === (t.payments === undefined))
    fail(`${at} must have months or payments, and not both. months: null pays with no limit`)
  if (t.months !== undefined && t.months !== null && !wholeFrom(t.months, 1))
    fail(`${at}.months must be null or a whole number, 1 or more`)
  if (p.sale === "one_time" && t.months !== null) fail(`${at}.months must be null for a one_time product`)
  if (t.payments !== undefined && t.payments !== 1) fail(`${at}.payments can only be 1, for the first payment only`)
  if (!wholeFrom(t.holdDays, 0)) fail(`${at}.holdDays must be a whole number of days, 0 or more`)
}

function checkAgreement(agreement: AgreementConfig, fail: Fail) {
  if (typeof agreement !== "object" || agreement === null || Array.isArray(agreement))
    fail("agreement must be an object with a url and a version")
  onlySettings(agreement, AGREEMENT, "agreement.", fail)
  if (!httpsUrl(agreement.url)) fail("agreement.url must be an https URL")
  if (typeof agreement.version !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(agreement.version))
    fail('agreement.version must be up to 40 letters, digits, - . or _, like "2027-01-15"')
}

function checkMaterials(materials: MaterialsConfig, fail: Fail) {
  if (typeof materials !== "object" || materials === null || Array.isArray(materials))
    fail("materials must be an object")
  onlySettings(materials, MATERIALS, "materials.", fail)
  if (materials.note !== undefined && (typeof materials.note !== "string" || !materials.note.trim()))
    fail("materials.note must be a sentence or two, or omitted")
  if (materials.files === undefined) return
  if (!Array.isArray(materials.files) || materials.files.length > MAX_FILES)
    fail(`materials.files must be a list of up to ${MAX_FILES} files`)
  materials.files.forEach((file, i) => {
    const at = `materials.files[${i}]`
    if (typeof file !== "object" || file === null) fail(`${at} must be an object with a label and a url`)
    if (typeof file.label !== "string" || !file.label.trim() || file.label.length > 80 || CONTROL.test(file.label))
      fail(`${at}.label must be one line of up to 80 characters`)
    if (!httpsUrl(file.url)) fail(`${at}.url must be an https URL`)
  })
}

function checkLook(look: LookConfig, fail: Fail) {
  const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v)
  if (!isObject(look)) fail("look must be an object")
  onlySettings(look, LOOK, "look.", fail)
  if (look.scheme !== undefined && look.scheme !== "dark" && look.scheme !== "light")
    fail('look.scheme must be "dark" or "light"')
  if (look.colors !== undefined) {
    if (!isObject(look.colors)) fail("look.colors must be an object")
    for (const [name, value] of Object.entries(look.colors)) {
      if (!COLOR_NAMES.includes(name as keyof LookColors))
        fail(`look.colors.${name} is not a color: use ${COLOR_NAMES.join(", ")}`)
      if (value !== undefined && (typeof value !== "string" || !HEX_COLOR.test(value)))
        fail(`look.colors.${name} must be a color like "#1a5c3d"`)
    }
  }
  if (look.logo !== undefined && !httpsUrl(look.logo)) fail("look.logo must be an https URL")
  if (look.emailLogo !== undefined && (!httpsUrl(look.emailLogo) || isSvg(look.emailLogo)))
    fail("look.emailLogo must be an https URL of a PNG or JPEG, not an SVG")
  if (
    look.payoutSignOff !== undefined &&
    (typeof look.payoutSignOff !== "string" || !look.payoutSignOff.trim() || CONTROL.test(look.payoutSignOff))
  )
    fail("look.payoutSignOff must be one line of text, or omitted")
  // "</style" would end the page's style element early.
  if (look.css !== undefined && (typeof look.css !== "string" || /<\/style/i.test(look.css)))
    fail("look.css must be CSS text, without a </style> tag")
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
/** The origins of the sites that may ask partners to show them their earnings. */
export const connectSites = (): string[] => program().connect ?? []

/** "A", "A and B", "A, B and C". */
export function joinNames(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

/** The environment name of a product's secret, like STRIPE_WEBHOOK_SECRET_NOTES. */
export const secretName = (prefix: "STRIPE_WEBHOOK_SECRET" | "STRIPE_KEY", product: Product) =>
  `${prefix}_${product.toUpperCase()}` as `${typeof prefix}_${string}`
