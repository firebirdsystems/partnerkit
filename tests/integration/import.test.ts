/** Importing partners on real D1: its JSON functions, its error text, and a full-size file in one transaction. */
import { beforeEach, describe, expect, it } from "vitest"
import { IMPORT_ROWS, importAction } from "../../src/admin/import"
import { addPartner, all, resetDb, workerEnv } from "./helpers"

beforeEach(resetDb)

/** Reviews a file and confirms it. */
const send = async (csv: string, env = workerEnv) => {
  const review = await (await post({ csv })).text()
  return post({ csv, step: "add", reviewed: /name="reviewed" value="(\w+)"/.exec(review)![1]! }, env)
}
const post = (form: Record<string, string>, env = workerEnv) => {
  const field = Object.assign((k: string) => form[k] ?? "", {
    has: (k: string) => k in form,
    keys: () => Object.keys(form),
  })
  return importAction(env, field)
}
const count = async (table: string) => (await all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0]!.n

describe("importing partners on D1", () => {
  it("adds a full file with each partner's own code and rate", async () => {
    const rows = Array.from(
      { length: IMPORT_ROWS },
      (_, i) => `P${i},p${i}@example.com,code${i},${i % 100}.5,"Note ${i}, é"`,
    )
    const res = await send(`name,email,code,rate:harbor,notes\n${rows.join("\n")}`)
    expect(res.status).toBe(303)
    expect(await count("partners")).toBe(IMPORT_ROWS)
    expect(
      await all(
        `SELECT p.name, p.notes, p.status, c.code, r.rate_bps, typeof(r.rate_bps) AS type FROM partners p
         JOIN codes c ON c.partner_id = p.id JOIN partner_rates r ON r.partner_id = p.id WHERE p.email = 'p731@example.com'`,
      ),
    ).toEqual([
      { name: "P731", notes: "Note 731, é", status: "active", code: "code731", rate_bps: 3150, type: "integer" },
    ])
  })

  it("adds nobody when a code is taken as they are added", async () => {
    const db = workerEnv.DB!
    const racing = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (s: Parameters<typeof db.batch>[0]) => {
        if (!(await count("partners"))) await addPartner("tomd")
        return db.batch(s)
      },
    } as typeof db
    const res = await send("name,email,code\nA,a@example.com,abcd\nB,b@example.com,tomd", { ...workerEnv, DB: racing })
    expect(await res.text()).toContain("Line 3: the code TOMD is already Tomd")
    expect(await count("partners")).toBe(1)
  })
})
