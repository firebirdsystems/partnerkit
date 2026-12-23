import { beforeEach, describe, expect, it } from "vitest"
import type { Env } from "../src/env"
import { PartnerLookup } from "../src/index"
import worker from "../src/service"
import { createD1 } from "./helpers/d1"

let db: ReturnType<typeof createD1>
let env: Env

function partner(id: number, name: string, status: string, codes: { code: string; disabled?: boolean }[]) {
  const stamp = new Date().toISOString()
  db.raw
    .prepare("INSERT INTO partners (id, name, email, status, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, name, `p${id}@example.com`, status, stamp)
  for (const { code, disabled } of codes) {
    db.raw
      .prepare("INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES (?, ?, ?, ?)")
      .run(code, id, stamp, disabled ? stamp : null)
  }
}

const lookup = () => new PartnerLookup({}, env)

beforeEach(() => {
  db = createD1()
  env = { DB: db }
  partner(1, "Sarah Smith", "active", [{ code: "sarah-old", disabled: true }, { code: "sarah" }])
  partner(2, "Pending Pat", "pending", [{ code: "pat1" }])
  partner(3, "Gone Gail", "disabled", [{ code: "gail" }])
})

describe("PartnerLookup", () => {
  it("names the active partner behind a code, in any case", async () => {
    expect(await lookup().partner("SARAH")).toEqual({ code: "sarah", name: "Sarah Smith" })
  })

  it("resolves an active partner's retired code, which still credits sales", async () => {
    expect(await lookup().partner("sarah-old")).toEqual({ code: "sarah-old", name: "Sarah Smith" })
  })

  it("returns null for a pending or disabled partner's code", async () => {
    expect(await lookup().partner("pat1")).toBeNull()
    expect(await lookup().partner("gail")).toBeNull()
  })

  it("returns null for an unknown code", async () => {
    expect(await lookup().partner("nobody")).toBeNull()
  })

  it("returns null for a value that can't be a code", async () => {
    for (const value of ["", "abc", "a b c d", "x".repeat(65), "sarah'--", null, 42]) {
      expect(await lookup().partner(value), String(value)).toBeNull()
    }
  })

  it("returns null when the database isn't configured", async () => {
    env = {}
    expect(await lookup().partner("sarah")).toBeNull()
  })

  it("has no HTTP route", async () => {
    for (const path of ["/partner/sarah", "/lookup?code=sarah", "/PartnerLookup/partner"]) {
      const res = await worker.fetch(new Request(`https://partners.works.example${path}`), env, { waitUntil() {} })
      expect(res.status, path).toBe(404)
    }
  })
})
