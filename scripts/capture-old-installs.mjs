/**
 * Captures the database an install of an earlier release would have, for tests/upgrade.test.ts: plays
 * tests/upgrade/history.ts through the release's own code, taken from its git tag.
 *
 *   node scripts/capture-old-installs.mjs v0.9.0     after a release that added a file to schema/
 *
 * It writes tests/fixtures/installs/<tag>.json. A capture is never made again: it is what that release left.
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { log } from "node:console"
import path from "node:path"
import process from "node:process"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"

const ROOT = path.resolve(import.meta.dirname, "..")
const tags = process.argv.slice(2)
if (!tags.length) throw new Error("name the releases to capture, like v0.8.0")

for (const tag of tags) {
  const out = path.join(ROOT, `tests/fixtures/installs/${tag}.json`)
  if (existsSync(out)) throw new Error(`${out} exists`)
  const dir = mkdtempSync(path.join(tmpdir(), "partnerkit-old-"))
  try {
    const tar = execFileSync("git", ["archive", tag, "src", "schema"], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })
    execFileSync("tar", ["-x", "-C", dir], { input: tar })
    const bundle = path.join(dir, "bundle.mjs")
    await build({
      stdin: {
        contents: `export { createProgram } from "${dir}/src/index.ts"
export { sweep, recordPayout } from "${dir}/src/commissions.ts"
export { play, programAt, stripeApi } from "${ROOT}/tests/upgrade/history.ts"
export { createD1 } from "${ROOT}/tests/helpers/d1.ts"`,
        resolveDir: ROOT,
      },
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: bundle,
      alias: { "cloudflare:workers": path.join(ROOT, "tests/helpers/cloudflare-workers.ts") },
    })
    const { createProgram, sweep, recordPayout, play, programAt, stripeApi, createD1 } = await import(
      pathToFileURL(bundle)
    )

    const raw = new DatabaseSync(":memory:")
    raw.exec("PRAGMA foreign_keys = ON")
    const schema = readdirSync(path.join(dir, "schema")).sort()
    for (const file of schema) raw.exec(readFileSync(path.join(dir, "schema", file), "utf8"))

    const version = tag.slice(1)
    globalThis.fetch = stripeApi
    await play(version, { service: createProgram(programAt(version)), sweep, recordPayout }, createD1(raw))

    const tables = {}
    for (const { name } of raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()) {
      const rows = raw.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
      if (rows.length) tables[name] = rows
    }
    writeFileSync(out, JSON.stringify({ version, schema, tables }, null, 1) + "\n")
    log(`${tag}: ${schema.length} schema files, ${tables.commissions.length} commissions`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
