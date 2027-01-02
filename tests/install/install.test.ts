/**
 * The package as npm would publish it, set up as template/README.md says. The other suites import src/
 * by an alias, so they can't tell when a file is missing from the package or its exports are wrong.
 *
 * Only the npm registry is reached: the Worker runs locally, and nothing is deployed.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import pkg from "../../package.json"
import { signPayload } from "../../src/stripe/signature"

const ROOT = path.resolve(import.meta.dirname, "../..")
const SECRET = "whsec_install"
let dir: string
let app: string

/**
 * Without the settings npm hands to the scripts it runs. Under `npm publish --dry-run`, which runs this test,
 * they would make the pack and the install here dry runs too.
 */
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_config_/i.test(name))),
  WRANGLER_SEND_METRICS: "false",
  CI: "1",
}

/** Runs a command in the app. A failure shows what it printed. */
function run(command: string, args: string[], cwd = app): string {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    })
  } catch (err) {
    const { stdout, stderr } = err as { stdout: string; stderr: string }
    throw new Error(`${command} ${args.join(" ")} failed:\n${stdout}\n${stderr}`, { cause: err })
  }
}
const wrangler = (...args: string[]) => run(path.join(app, "node_modules/.bin/wrangler"), args)

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "partnerkit-install-"))
  app = path.join(dir, "app")
  // npm 12 prints an object by package name, and earlier ones a list.
  const [{ filename }] = Object.values<{ filename: string }>(
    JSON.parse(run("npm", ["pack", "--json", "--pack-destination", dir], ROOT)),
  )
  const tarball = path.join(dir, filename)
  // The template comes from the package too: it is what an adopter copies.
  run("tar", ["-xzf", tarball, "-C", dir], dir)
  cpSync(path.join(dir, "package/template"), app, { recursive: true })
  renameSync(path.join(app, "gitignore"), path.join(app, ".gitignore"))
  run("npm", ["pkg", "set", `dependencies.partnerkit=file:${tarball}`])
  run("npm", ["install", "--prefer-offline", "--no-audit", "--no-fund"])
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("the template, installed from the packed package", () => {
  it("has the package at this version, with nothing else to install", () => {
    const installed = JSON.parse(readFileSync(path.join(app, "node_modules/partnerkit/package.json"), "utf8"))
    expect(installed.version).toBe(pkg.version)
    expect(installed.dependencies ?? {}).toEqual({})
  })

  it("has the partnerkit command", () => {
    expect(run("npx", ["partnerkit", "--help"])).toContain("npx partnerkit lemonsqueezy")
  })

  it("typechecks, as the README's step 2 sets it up", () => {
    wrangler("types")
    writeFileSync(
      path.join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ES2022",
          moduleResolution: "Bundler",
          lib: ["ES2022"],
          types: [],
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["worker.ts", "program.config.ts", "worker-configuration.d.ts"],
      }),
    )
    run(path.join(ROOT, "node_modules/.bin/tsc"), ["-p", app])
  })

  it("builds, and so does a product site that uses partnerkit/site", () => {
    expect(wrangler("deploy", "--dry-run")).toContain("env.DB")
    copyFileSync(path.join(ROOT, "examples/product-site/worker.ts"), path.join(app, "site.ts"))
    writeFileSync(
      path.join(app, "site.jsonc"),
      JSON.stringify({ name: "site", main: "site.ts", compatibility_date: "2026-09-25" }),
    )
    wrangler("deploy", "--dry-run", "--config", "site.jsonc")
  })

  describe("running locally", () => {
    let dev: ChildProcess
    let origin: string

    beforeAll(async () => {
      copyFileSync(path.join(app, ".dev.vars.example"), path.join(app, ".dev.vars"))
      // The last of a name wins.
      appendFileSync(path.join(app, ".dev.vars"), `\nSTRIPE_WEBHOOK_SECRET_ATLAS=${SECRET}\n`)
      wrangler("d1", "migrations", "apply", "partner-program", "--local")
      wrangler(
        "d1",
        "execute",
        "partner-program",
        "--local",
        "--command",
        `INSERT INTO partners (id, name, email, status, created_at) VALUES (1, 'Sarah', 'sarah@example.com', 'active', '2026-01-01T00:00:00.000Z');
         INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah', 1, '2026-01-01T00:00:00.000Z')`,
      )
      dev = spawn(path.join(app, "node_modules/.bin/wrangler"), ["dev", "--port", "0"], {
        cwd: app,
        // A group of its own, so that stopping it stops workerd too.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env,
      })
      origin = await new Promise<string>((ready, fail) => {
        let printed = ""
        const timer = setTimeout(() => fail(new Error(`wrangler dev didn't start:\n${printed}`)), 60_000)
        const read = (chunk: Buffer) => {
          printed += chunk
          const url = /Ready on (http:\/\/\S+)/.exec(printed)?.[1]
          if (!url) return
          clearTimeout(timer)
          ready(url)
        }
        dev.stdout!.on("data", read)
        dev.stderr!.on("data", read)
        dev.on("exit", (code) => fail(new Error(`wrangler dev ended with ${code}:\n${printed}`)))
      })
    })
    afterAll(async () => {
      if (!dev?.pid || dev.exitCode !== null) return
      const ended = new Promise((done) => dev.once("exit", done))
      process.kill(-dev.pid, "SIGTERM")
      await ended
    })

    it("serves its pages, with admin closed", async () => {
      const status = async (at: string) => (await fetch(origin + at, { redirect: "manual" })).status
      expect(await (await fetch(`${origin}/program`)).text()).toContain("Example Notes")
      expect(await status("/portal/login")).toBe(200)
      expect(await status("/admin")).toBe(403)
      const program = (await (await fetch(`${origin}/.well-known/partner-program.json`)).json()) as any
      expect(program.software.version).toBe(pkg.version)
    })

    it("records a sale", async () => {
      const t = Math.floor(Date.now() / 1000)
      const body = JSON.stringify({
        id: "evt_1",
        type: "checkout.session.completed",
        created: t,
        livemode: false,
        data: {
          object: {
            id: "cs_1",
            mode: "payment",
            payment_status: "paid",
            client_reference_id: "sarah",
            payment_intent: "pi_1",
            amount_total: 10_000,
            currency: "usd",
            metadata: {},
            total_details: { amount_tax: 0 },
          },
        },
      })
      const res = await fetch(`${origin}/webhooks/atlas`, {
        method: "POST",
        body,
        headers: { "Stripe-Signature": `t=${t},v1=${await signPayload(body, SECRET, t)}` },
      })
      expect(await res.json()).toEqual({ received: true, outcome: "recorded" })
    })
  })
})
