/**
 * The starter template (template/) is what an adopter copies, and no other
 * test runs it. These checks keep it in step with the package and keep this
 * repo's own deployment out of what ships.
 */

import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import pkg from "../package.json"
import { checkProgram, configure, program, secretName } from "../src/config"
import { createD1 } from "./helpers/d1"
import example from "../template/program.config"

const root = join(import.meta.dirname, "..")
const read = (path: string) => readFileSync(join(root, path), "utf8")
/** Parses JSONC whose comments are all on their own lines. */
const jsonc = (path: string) =>
  JSON.parse(
    read(path)
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n"),
  )

const OURS = program()
afterEach(() => void configure(OURS))

describe("the starter template", () => {
  it("runs as copied: its program page, its products' webhooks and the partner lookup", async () => {
    const template = await import("../template/worker")
    const origin = example.site
    const env = { DB: createD1(), STRIPE_WEBHOOK_SECRET_NOTES: "whsec_1" }
    const call = (path: string, init?: RequestInit) =>
      template.default.fetch(new Request(origin + path, init), env, { waitUntil() {} })
    const page = await call("/program")
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("Example Notes")
    // Unsigned, so refused; but the endpoint is there.
    expect((await call("/webhooks/notes", { method: "POST", body: "{}" })).status).toBe(400)
    expect((await call("/webhooks/other", { method: "POST", body: "{}" })).status).toBe(404)
    expect(template.PartnerLookup.prototype.partner).toBeTypeOf("function")
  })

  it("has an example config the package accepts", () => {
    expect(() => checkProgram(example)).not.toThrow()
  })

  it("has one example product of each kind of sale", () => {
    expect(
      Object.values(example.products)
        .map((p) => p.sale)
        .sort(),
    ).toEqual(["one_time", "subscription"])
  })

  it("points the example site at the program page the service serves", () => {
    expect(example.programPath).toBe("/program")
    expect(example.site).toBe(`https://${jsonc("template/wrangler.jsonc").routes[0].pattern}`)
  })

  it("sets SITE_ORIGIN for local dev to the route's hostname over http", () => {
    // wrangler dev (4.x) gives the Worker its route's hostname over http. With
    // https or localhost here, /program is a 404.
    expect(read("template/.dev.vars.example")).toContain(
      `\nSITE_ORIGIN=http://${jsonc("template/wrangler.jsonc").routes[0].pattern}\n`,
    )
  })

  it("binds what this repo's own deployment binds", () => {
    const [ours, theirs] = [jsonc("wrangler.jsonc"), jsonc("template/wrangler.jsonc")]
    expect(theirs.main).toBe("worker.ts")
    expect(theirs.triggers).toEqual(ours.triggers)
    expect(theirs.ratelimits).toEqual(ours.ratelimits)
    expect(theirs.send_email).toEqual(ours.send_email)
    expect(theirs.workers_dev).toBe(false)
    expect(theirs.preview_urls).toBe(false)
    expect(theirs.d1_databases.map((d: { binding: string }) => d.binding)).toEqual(
      ours.d1_databases.map((d: { binding: string }) => d.binding),
    )
    // The template doesn't need SITE_ORIGIN, which only overrides the config's site.
    expect(Object.keys(theirs.vars).sort()).toEqual(
      Object.keys(ours.vars)
        .filter((k) => k !== "SITE_ORIGIN")
        .sort(),
    )
  })

  it("takes its schema from a folder the package ships", () => {
    const [db] = jsonc("template/wrangler.jsonc").d1_databases
    // A wrong folder name here would create no tables.
    const folder = /^node_modules\/partnerkit\/(.+)$/.exec(db.migrations_dir)?.[1]
    expect(pkg.files).toContain(folder)
    expect(readdirSync(join(root, folder!))).toContain("0001_init.sql")
  })

  it("leaves the database id for the adopter to paste", () => {
    const [db] = jsonc("template/wrangler.jsonc").d1_databases
    expect(db.database_id).toBe("PASTE-THE-ID-HERE")
  })

  it("applies the schema before deploying the code", () => {
    const [db] = jsonc("template/wrangler.jsonc").d1_databases
    expect(JSON.parse(read("template/package.json")).scripts.deploy).toBe(
      `wrangler d1 migrations apply ${db.database_name} --remote && wrangler deploy`,
    )
  })

  it("lists each example product's secrets under the names the service reads", () => {
    const vars = read("template/.dev.vars.example")
    for (const [id, p] of Object.entries(example.products)) {
      expect(vars).toContain(`${secretName("STRIPE_WEBHOOK_SECRET", id)}=`)
      if (p.sale === "subscription") expect(vars).toContain(`${secretName("STRIPE_KEY", id)}=`)
    }
  })

  // Stryker rewrites src/stripe/webhook.ts in its sandbox, so its text can't be read there.
  it.skipIf(root.includes(".stryker-tmp"))("tells the adopter to send every Stripe event the service handles", () => {
    const handled = [...read("src/stripe/webhook.ts").matchAll(/^ +case "([a-z_.]+)":/gm)].map((m) => m[1])
    expect(handled).toContain("invoice.paid")
    const step = /7\. \*\*Connect Stripe[^]*?\n8\. /.exec(read("template/README.md"))![0]
    for (const event of handled) expect(step, event).toContain(`\`${event}\``)
  })

  it("names only helpers the package exports in the agent's instructions", () => {
    const site = read("src/site.ts")
    const named = new Set(read("template/AGENTS.md").match(/\b(?:capture|checkout|paymentLink)\w*Referral\b/g))
    expect(named.size).toBe(4)
    for (const name of named) expect(site, name).toMatch(new RegExp(`export (?:async )?function ${name}\\b`))
  })

  // The quickstart installs the package from npm, so it must be publishable.
  it("depends on a package npm will publish", () => {
    expect(pkg).not.toHaveProperty("private")
    expect(pkg.scripts.prepublishOnly).toContain("npm run test:all")
  })

  it("depends on this repo's package version", () => {
    expect(JSON.parse(read("template/package.json")).dependencies.partnerkit).toBe(`^${pkg.version}`)
  })
})

describe("what ships", () => {
  it("keeps this repo's own test deployment out of the package", () => {
    for (const file of readdirSync(join(root, "template")))
      expect(read(`template/${file}`), file).not.toMatch(/cadence|harbor|works\.example/i)
  })

  it("exports one entry for the Worker and one for product sites", () => {
    expect(pkg.exports).toEqual({ ".": "./src/index.ts", "./site": "./src/site.ts" })
  })

  it("is MIT licensed", () => {
    expect(pkg.license).toBe("MIT")
  })

  it("leaves this deployment's own files out of the package", () => {
    for (const mine of ["program.config.ts", "worker.ts", "wrangler.jsonc", "migrations", "tests"])
      expect(pkg.files).not.toContain(mine)
  })

  it("has the product-site helper import only ./codes", () => {
    // Product sites bundle src/site.ts, so it must not pull in the Worker.
    const imports = [...read("src/site.ts").matchAll(/^import .* from "(.+)";?$/gm)].map((m) => m[1])
    expect(imports).toEqual(["./codes"])
  })
})
