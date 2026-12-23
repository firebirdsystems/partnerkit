import { describe, expect, it } from "vitest"
import { CODE_HELP, CODE_PATTERN, normalizeCode } from "../src/codes"

describe("normalizeCode", () => {
  it("lower-cases a code of letters, digits, - and _", () => {
    expect(normalizeCode("Sarah_1-X")).toBe("sarah_1-x")
  })

  it("allows 4 to 64 characters", () => {
    expect(normalizeCode("abcd")).toBe("abcd")
    expect(normalizeCode("abc")).toBeNull()
    expect(normalizeCode("a".repeat(64))).toBe("a".repeat(64))
    expect(normalizeCode("a".repeat(65))).toBeNull()
  })

  it("refuses spaces, punctuation and line breaks", () => {
    expect(normalizeCode("abc d")).toBeNull()
    expect(normalizeCode("abcd!")).toBeNull()
    expect(normalizeCode(" abcd")).toBeNull()
    expect(normalizeCode("abcd\n")).toBeNull()
  })

  it("refuses a value that isn't a string", () => {
    expect(normalizeCode(1234)).toBeNull()
    expect(normalizeCode(undefined)).toBeNull()
  })
})

describe("the admin forms' pattern and help", () => {
  it("has a pattern that matches a valid code", () => {
    expect(new RegExp(`^${CODE_PATTERN}$`).test("ab-_")).toBe(true)
  })

  it("has help text that gives the length", () => {
    expect(CODE_HELP).toContain("4–64")
  })
})
