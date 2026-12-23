/** siteUrl, and the two helper modules too small for a file of their own: time and d1. */
import { describe, expect, it } from "vitest"
import { configure, program } from "../src/config"
import { isUniqueViolation } from "../src/d1"
import { siteUrl } from "../src/env"
import { DAY_MS, MINUTE_MS, now } from "../src/time"

describe("siteUrl", () => {
  it("joins SITE_ORIGIN and the path", () => {
    expect(siteUrl({ SITE_ORIGIN: "https://s.example" }, "/partners")).toBe("https://s.example/partners")
    expect(siteUrl({ SITE_ORIGIN: "http://localhost:8787" }, "/partners")).toBe("http://localhost:8787/partners")
  })

  it("drops trailing slashes from SITE_ORIGIN", () => {
    expect(siteUrl({ SITE_ORIGIN: "https://s.example//" }, "/partners")).toBe("https://s.example/partners")
    expect(siteUrl({ SITE_ORIGIN: "https://s.example/" }, "")).toBe("https://s.example")
  })

  it("reduces a hand-written SITE_ORIGIN to the origin a browser sends", () => {
    expect(siteUrl({ SITE_ORIGIN: "https://S.Example:443/a/b?c" }, "/partners")).toBe("https://s.example/partners")
  })

  it("defaults to the config's site", () => {
    expect(siteUrl({}, "/x")).toBe("https://works.example/x")
  })

  it("accepts a config site with a trailing slash", () => {
    const before = program()
    configure({ ...before, site: "https://acme.example/" })
    try {
      expect(siteUrl({}, "/x")).toBe("https://acme.example/x")
    } finally {
      configure(before)
    }
  })
})

describe("time", () => {
  it("has a minute and a day in milliseconds", () => {
    expect(MINUTE_MS).toBe(60_000)
    expect(DAY_MS).toBe(86_400_000)
  })

  it("returns the current time", () => {
    const before = Date.now()
    const t = Date.parse(now())
    expect(t).toBeGreaterThanOrEqual(before)
    expect(t).toBeLessThanOrEqual(Date.now())
  })

  it("formats the time as ISO 8601 in UTC", () => {
    expect(now()).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  })
})

describe("isUniqueViolation", () => {
  it("recognizes D1's unique constraint error in any case", () => {
    expect(isUniqueViolation(new Error("D1_ERROR: UNIQUE constraint failed: codes.code"))).toBe(true)
    expect(isUniqueViolation(new Error("unique Constraint failed"))).toBe(true)
  })

  it("is false for another constraint", () => {
    expect(isUniqueViolation(new Error("FOREIGN KEY constraint failed"))).toBe(false)
  })

  it("is false for a value that isn't an error", () => {
    expect(isUniqueViolation(null)).toBe(false)
    expect(isUniqueViolation({})).toBe(false)
  })
})
