import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"

/**
 * An install applies schema/ in file order with `wrangler d1 migrations
 * apply`. D1 records each applied file by name and never reruns it, so a
 * released file must not change; a schema change is a new file. RELEASED
 * pins each released file to its SHA-256.
 */
const RELEASED: Record<string, string> = {
  "0001_init.sql": "2a1be98f0a1027a8bc164b17188e57b20195cbf0644272aa50769a856c6ff8ef",
  "0002_grants.sql": "d0399a9744685dfc865e38c043deaf3593d982ebd939d3bcb58f540516b368f1",
  "0003_promotion_codes.sql": "7819576c93db48dfe5ef346759a6732c419ac8d565c1c046f8cf05604b2cf2ec",
  "0004_owner_summary.sql": "673c4df4e1d8da9e946de38b6d8c145246de714504bcc40e22de9a91e022588b",
  "0005_test_referrals.sql": "eaac06f1847dfe6def17271da9bf9284a4a4d92b9092f0e4afb9192d8c2620b7",
  "0006_paypal_files.sql": "85df7a0338a2859e9a13f61c791ad9e0d93f4de7ddbcfd92cde39784465d5147",
  "0007_campaigns.sql": "984e7a2ffdff9eb35494a97b4980e1d56738dbd1fa1fefa8c76893eb07a252bf",
  "0008_terms.sql": "f0a28f032089166ae50c2b9f78ad2ee8b2839b60ee362f8346c6b666de7bd521",
  "0009_agreements_and_notices.sql": "c34806b5711810aa25c0c3791a9e065064de9cd15f977ac10e50284226adb6c0",
  "0010_payout_batches.sql": "f47e751a39e378e14abcd8a21ab2893319e4f441b26c7c1264ba089870f16447",
}
const DIR = path.resolve(import.meta.dirname, "../schema")
const names = () =>
  readdirSync(DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
const read = (f: string) => readFileSync(path.join(DIR, f), "utf8")

function freshDb() {
  const db = new DatabaseSync(":memory:")
  db.exec("PRAGMA foreign_keys = ON")
  for (const f of names()) db.exec(read(f))
  return db
}

describe("the schema an install applies", () => {
  it("has a pinned hash for every file", () => {
    // Add a new file's hash (shasum -a 256 schema/<file>) when it is released.
    expect(names()).toEqual(Object.keys(RELEASED))
  })

  it("leaves every released file unchanged", () => {
    for (const [f, hash] of Object.entries(RELEASED))
      expect(createHash("sha256").update(read(f)).digest("hex"), f).toBe(hash)
  })

  it("numbers its files in the order they apply", () => {
    names().forEach((f, i) => expect(f).toMatch(new RegExp(`^${String(i + 1).padStart(4, "0")}_[a-z0-9_]+\\.sql$`)))
  })

  it("has only schema in the first file", () => {
    expect(read("0001_init.sql")).not.toMatch(/INSERT INTO|_new\b|CREATE TABLE programs/i)
  })

  it("starts with every table empty", () => {
    const db = freshDb()
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[]
    expect(tables.length).toBeGreaterThan(10)
    for (const { name } of tables)
      expect(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get(), name).toEqual({ n: 0 })
  })

  it("accepts a product by any id", () => {
    const db = freshDb()
    db.exec(`INSERT INTO partners (id, name, email, status, created_at) VALUES (1, 'A', 'a@example.com', 'active', 'x');
      INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (1, 'any_product_2', 1000, 'x')`)
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })
})
