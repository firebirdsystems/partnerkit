/**
 * The program's public description and status. See spec/README.md.
 *
 * GET /.well-known/partner-program.json          Who runs it, what it pays, where its parts are
 * GET /.well-known/partner-program-status.json   Whether Stripe events and the daily run are recent
 *
 * The status says only "within the last N days", never how often or how much.
 */

import { connectSites, cookieDays, offeredProducts, program, programPath, secretName } from "./config"
import { siteUrl, type Env } from "./env"
import { CONNECT_PATH } from "./connect"
import { underRateLimit, clientIp, json } from "./http"
import { productTerms } from "./partner-data"
import { SCOPES } from "./signed"
import { exactTerms, isPlain } from "./terms"
import { DAY_MS, now } from "./time"
import { publicTotals } from "./totals"
import { SOFTWARE_VERSION } from "./version"

/** Version of the status. Adding a field keeps it; changing or removing one needs a new version. */
export const SPEC_VERSION = 1
/**
 * Version of a description with a fixed amount or first payment only. Others stay at spec 1, so
 * software that reads only that keeps working.
 */
export const TERMS_SPEC_VERSION = 2

export const DESCRIPTION_PATH = "/.well-known/partner-program.json"
export const STATUS_PATH = "/.well-known/partner-program-status.json"

/** The daily run is "ok" if it ran today or in the two days before. */
export const DAILY_RUN_DAYS = 2
/** A product's webhook is "ok" for this many days after a signed Stripe event. */
export const WEBHOOK_DAYS = 30

// Any site may read these: the responses don't depend on the browser's credentials.
const PUBLIC = { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" }

export const isProgramInfo = (pathname: string) => pathname === DESCRIPTION_PATH || pathname === STATUS_PATH

export async function handleProgramInfo(req: Request, env: Env): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD")
    return json({ error: "Method not allowed." }, 405, { Allow: "GET, HEAD" })
  const { origin, pathname } = new URL(req.url)
  if (pathname === DESCRIPTION_PATH) return json(await description(env, origin), 200, PUBLIC)
  // The status reads the database, so it is rate-limited per IP like the feed.
  if (!(await underRateLimit(env.FEED_LIMITER, `status:${clientIp(req)}`)))
    return json({ error: "Too many requests." }, 429)
  const result = await status(env)
  return result.database === "ok"
    ? json(result, 200, PUBLIC)
    : json(result, 503, { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" })
}

async function description(env: Env, origin: string) {
  const totals = await publicTotals(env)
  const terms = offeredProducts().map(([id, p]) => productTerms(id, p))
  return {
    spec: terms.every(isPlain) ? SPEC_VERSION : TERMS_SPEC_VERSION,
    software: { version: SOFTWARE_VERSION },
    company: program().company,
    site: siteUrl(env, ""),
    program_url: siteUrl(env, programPath()),
    portal_url: `${origin}/portal`,
    feed_url: `${origin}/feed/v1/`,
    status_url: `${origin}${STATUS_PATH}`,
    cookie_days: cookieDays(),
    products: offeredProducts().map(([id, p], i) => ({
      product: id,
      name: p.name,
      url: p.url,
      sale: p.sale,
      terms: exactTerms(terms[i]!),
    })),
    ...(totals && { totals }),
    ...(connectSites().length > 0 && {
      connect: { url: `${origin}${CONNECT_PATH}`, sites: connectSites(), scopes: SCOPES },
    }),
  }
}

const SWEEP = "sweep"
const webhookBeat = (product: string) => `webhook:${product}`

/** Writes at most once a day. Never throws, because the work it records is already done. */
async function recordHeartbeat(env: Env, name: string): Promise<void> {
  try {
    await env
      .DB!.prepare(
        "INSERT INTO heartbeats (name, day) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET day = excluded.day WHERE excluded.day > heartbeats.day",
      )
      .bind(name, now().slice(0, 10))
      .run()
  } catch (err) {
    console.error(`[heartbeat] ${name} failed:`, (err as Error).message)
  }
}

export const sweepRan = (env: Env) => recordHeartbeat(env, SWEEP)
/** Called for any validly signed event, test mode included. */
export const webhookHeard = (env: Env, product: string) => recordHeartbeat(env, webhookBeat(product))

async function status(env: Env) {
  const base = { spec: SPEC_VERSION, software: { version: SOFTWARE_VERSION }, generated_at: now() }
  if (!env.DB) return { ...base, database: "not_configured" as const }
  let days: Map<string, string>
  try {
    const { results } = await env.DB.prepare("SELECT name, day FROM heartbeats").all<{ name: string; day: string }>()
    days = new Map(results.map((r) => [r.name, r.day]))
  } catch (err) {
    // Most likely the schema (schema/) hasn't been applied.
    console.error("[status] failed:", (err as Error).message)
    return { ...base, database: "error" as const }
  }
  const today = Date.parse(base.generated_at.slice(0, 10))
  const within = (day: string, limit: number) => (today - Date.parse(day)) / DAY_MS <= limit
  const swept = days.get(SWEEP)
  return {
    ...base,
    database: "ok" as const,
    windows: { daily_run_days: DAILY_RUN_DAYS, webhook_days: WEBHOOK_DAYS },
    daily_run: !swept ? "never" : within(swept, DAILY_RUN_DAYS) ? "ok" : "late",
    webhooks: offeredProducts().map(([id, p]) => {
      const heard = days.get(webhookBeat(id))
      return {
        product: id,
        // Without the key that promotionCodes needs, a discounted sale is answered with an error.
        state:
          !env[secretName("STRIPE_WEBHOOK_SECRET", id)] || (p.promotionCodes && !env[secretName("STRIPE_KEY", id)])
            ? "not_configured"
            : !heard
              ? "never"
              : within(heard, WEBHOOK_DAYS)
                ? "ok"
                : "quiet",
      }
    }),
  }
}
