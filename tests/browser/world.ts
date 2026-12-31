/**
 * The service in workerd, as wrangler bundles and binds it, with its own D1, for the browser tests.
 *
 * Nothing leaves this machine. This file answers for Cloudflare Access and Stripe, and keeps the mail.
 * Any other address is refused, and listed in `refused`.
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Log, LogLevel, Miniflare, Response, convertV4MiniflareOptions } from "miniflare"
import { unstable_getMiniflareWorkerOptions, unstable_readConfig, unstable_splitSqlQuery } from "wrangler"
import { signPayload } from "../../src/stripe/signature"

export const PROGRAM = "https://partners.works.example"
export const OWNER = "owner@works.example"
const ACCESS = "https://exampleworks.cloudflareaccess.com"
const AUD = "browser-tests"
const SECRET = "whsec_browser"

const ROOT = path.resolve(import.meta.dirname, "../..")
const CONFIG = path.join(ROOT, "wrangler.jsonc")
const ENTRY = { plain: "worker.ts", branded: "tests/browser/branded-worker.ts" }
export type Look = keyof typeof ENTRY

/** The Worker as `wrangler deploy` would upload it, bundled once a process. */
const bundles: Partial<Record<Look, string>> = {}
function bundle(look: Look): string {
  const made = bundles[look]
  if (made) return made
  const out = mkdtempSync(path.join(tmpdir(), "partnerkit-browser-"))
  process.on("exit", () => rmSync(out, { recursive: true, force: true }))
  execFileSync(
    path.join(ROOT, "node_modules/.bin/wrangler"),
    ["deploy", path.join(ROOT, ENTRY[look]), "--dry-run", "--config", CONFIG, "--outdir", out],
    { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
  )
  return (bundles[look] = path.join(out, path.basename(ENTRY[look], ".ts") + ".js"))
}

/** Passes every request to the Worker, and keeps its mail: an RPC entrypoint, so env.EMAIL.send() is called as on the real binding. */
const FRONT = `import { WorkerEntrypoint } from "cloudflare:workers"
export class Mailbox extends WorkerEntrypoint {
  async send(message) {
    await this.env.OUTSIDE.fetch("https://mailbox.invalid/", { method: "POST", body: JSON.stringify(message) })
    return { messageId: "m" }
  }
}
export default { fetch: (req, env) => env.PROGRAM.fetch(req) }`

interface Mail {
  to: string
  subject: string
  text: string
}

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
const b64 = (v: string | ArrayBuffer) => Buffer.from(v as string).toString("base64url")

export type World = Awaited<ReturnType<typeof openWorld>>

export async function openWorld(look: Look = "plain") {
  const mail: Mail[] = []
  const refused: string[] = []

  const { publicKey, privateKey } = (await crypto.subtle.generateKey(
    { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "k1" }
  const claims = { aud: [AUD], iss: ACCESS, email: OWNER, exp: Math.floor(Date.now() / 1000) + 3600 }
  const unsigned = `${b64(JSON.stringify({ alg: "RS256", kid: "k1" }))}.${b64(JSON.stringify(claims))}`
  /** What Access adds to the requests of someone it let in. */
  const accessToken = `${unsigned}.${b64(await crypto.subtle.sign(RS256.name, privateKey, new TextEncoder().encode(unsigned)))}`

  async function outside(req: { url: string; json(): Promise<unknown> }) {
    const url = new URL(req.url)
    if (url.hostname === "mailbox.invalid") {
      mail.push((await req.json()) as Mail)
      return new Response("ok")
    }
    if (req.url === `${ACCESS}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] })
    refused.push(req.url)
    return new Response("not in this world", { status: 404 })
  }

  const { workerOptions } = unstable_getMiniflareWorkerOptions(CONFIG) as { workerOptions: Record<string, any> }
  // Reached through the front Worker, not by the deployment's zone.
  for (const k of ["zone", "routeHostname", "rootPath", "modulesRules", "email"]) delete workerOptions[k]
  const script = bundle(look)
  const mf = new Miniflare(
    // The form wrangler gives a Worker's options in is Miniflare 4's.
    convertV4MiniflareOptions({
      port: 0,
      https: true,
      log: new Log(LogLevel.ERROR),
      workers: [
        // The first takes every request.
        {
          name: "front",
          modules: true,
          script: FRONT,
          compatibilityDate: "2026-09-25",
          serviceBindings: { OUTSIDE: outside, PROGRAM: "program" },
        },
        {
          ...workerOptions,
          name: "program",
          modules: [{ type: "ESModule", path: script }],
          modulesRoot: path.dirname(script),
          bindings: {
            // Not workerOptions.bindings, which has whatever is in your .dev.vars as well.
            ...unstable_readConfig({ config: CONFIG }).vars,
            ACCESS_AUD: AUD,
            ADMIN_EMAIL: OWNER,
            // Its own address, so that it serves the program page.
            SITE_ORIGIN: PROGRAM,
            STRIPE_WEBHOOK_SECRET_HARBOR: SECRET,
            STRIPE_WEBHOOK_SECRET_CADENCE: SECRET,
          },
          serviceBindings: { EMAIL: { name: "front", entrypoint: "Mailbox" } },
          outboundService: outside,
        },
      ],
    } as any),
  )
  const url = await mf.ready
  const db = await mf.getD1Database("DB", "program")
  for (const file of readdirSync(path.join(ROOT, "schema")).sort()) {
    const sql = readFileSync(path.join(ROOT, "schema", file), "utf8")
    await db.batch(unstable_splitSqlQuery(sql).map((q) => db.prepare(q)))
  }

  const run = (sql: string, ...params: unknown[]) =>
    db
      .prepare(sql)
      .bind(...params)
      .run()

  return {
    port: url.port,
    mail,
    refused,
    accessToken,
    run,
    close: () => mf.dispose(),

    /** The newest mail to an address with that subject. Mail goes after the page is answered, so this waits for it. */
    async mailTo(to: string, subject: RegExp): Promise<Mail> {
      for (let tries = 0; tries < 150; tries++) {
        const found = mail.filter((m) => m.to === to && subject.test(m.subject)).at(-1)
        if (found) return found
        await new Promise((done) => setTimeout(done, 20))
      }
      throw new Error(`no mail to ${to} about ${subject}, only: ${mail.map((m) => `${m.to}: ${m.subject}`).join("; ")}`)
    },

    /** An active partner with a code. */
    async addPartner(email: string, code: string, paypal: string | null = email): Promise<number> {
      const at = new Date().toISOString()
      const row = await db
        .prepare(
          "INSERT INTO partners (name, email, paypal_email, status, created_at, approved_at) VALUES (?, ?, ?, 'active', ?, ?) RETURNING id",
        )
        .bind(code[0]!.toUpperCase() + code.slice(1), email, paypal, at, at)
        .first<{ id: number }>()
      await run("INSERT INTO codes (code, partner_id, created_at) VALUES (?, ?, ?)", code, row!.id, at)
      return row!.id
    },

    /** Stripe reports an event for Harbor. Returns what became of it. */
    async stripe(type: string, id: string, object: object): Promise<string> {
      const t = Math.floor(Date.now() / 1000)
      const body = JSON.stringify({ id: `evt_${type}_${id}`, type, created: t, livemode: true, data: { object } })
      const res = await mf.dispatchFetch(`${PROGRAM}/webhooks/harbor`, {
        method: "POST",
        body,
        headers: { "Stripe-Signature": `t=${t},v1=${await signPayload(body, SECRET, t)}` },
      })
      const answer = (await res.json()) as { outcome: string }
      if (!res.ok) throw new Error(`the webhook answered ${res.status}: ${JSON.stringify(answer)}`)
      return answer.outcome
    },

    /** A one-time sale of Harbor with a partner's code. */
    sell(code: string, cents: number, id = "pi_1") {
      return this.stripe("checkout.session.completed", id, {
        id: `cs_${id}`,
        mode: "payment",
        payment_status: "paid",
        client_reference_id: code,
        payment_intent: id,
        amount_total: cents,
        currency: "usd",
        customer: `cus_${id}`,
        metadata: {},
        total_details: { amount_tax: 0, amount_discount: 0 },
      })
    },

    /** The hold on every commission passes, and the daily run makes them payable. */
    async endHolds() {
      await run("UPDATE commissions SET payable_at = ? WHERE state = 'held'", new Date(Date.now() - 1000).toISOString())
      const program = (await mf.getWorker("program")) as unknown as {
        scheduled(run: { cron: string }): Promise<{ outcome: string }>
      }
      const { outcome } = await program.scheduled({ cron: "15 6 * * *" })
      if (outcome !== "ok") throw new Error(`the daily run ended with ${outcome}`)
    },
  }
}
