import { describe, expect, it } from "vitest"
import {
  PARTNER_FIELDS_HELP,
  PAYPAL_CHANGE_HOLD_MS,
  foldEmail,
  partnerFields,
  paypalHeldUntil,
  validEmail,
  validName,
} from "../src/partner-fields"

describe("validEmail", () => {
  it("accepts something@something.tld", () => {
    expect(validEmail("a@b.co")).toBe(true)
  })

  it("refuses an address missing a part", () => {
    expect(validEmail("a@b")).toBe(false)
    expect(validEmail("@b.co")).toBe(false)
    expect(validEmail("a@b.")).toBe(false)
    expect(validEmail("a@b@c.co")).toBe(false)
    expect(validEmail("")).toBe(false)
  })

  it("refuses control characters", () => {
    expect(validEmail("a\u0000@b.co")).toBe(false)
    expect(validEmail("a@b\u001f.co")).toBe(false)
    expect(validEmail("a\u0085@b.co")).toBe(false)
  })

  it("refuses spaces anywhere", () => {
    expect(validEmail("a b@c.co")).toBe(false)
    expect(validEmail("x a@b.co")).toBe(false)
    expect(validEmail("a@b.co x")).toBe(false)
  })

  it("allows at most 254 characters", () => {
    const at = (n: number) => `${"a".repeat(n - "@b.co".length)}@b.co`
    expect(validEmail(at(254))).toBe(true)
    expect(validEmail(at(255))).toBe(false)
  })
})

describe("validName", () => {
  it("allows 1 to 200 characters", () => {
    expect(validName("")).toBe(false)
    expect(validName("A")).toBe(true)
    expect(validName("a".repeat(200))).toBe(true)
    expect(validName("a".repeat(201))).toBe(false)
  })

  it("refuses control characters and line separators", () => {
    for (const c of ["\u0000", "\n", "\r", "\u001f", "\u007f", "\u0085", "\u009f", "\u2028", "\u2029"]) {
      expect(validName(`Sam${c}Smith`), JSON.stringify(c)).toBe(false)
    }
  })

  it("allows spaces, accents and characters next to the refused ranges", () => {
    for (const c of [" ", "~", "\u00a0", "é", "\u2027", "\u202a"]) {
      expect(validName(`Sam${c}Smith`), JSON.stringify(c)).toBe(true)
    }
  })
})

describe("foldEmail", () => {
  it("trims and lower-cases", () => {
    expect(foldEmail("  A@B.Co ")).toBe("a@b.co")
  })
})

describe("partnerFields", () => {
  const form = (f: Record<string, string>) => (k: string) => f[k] ?? ""

  it("folds both emails", () => {
    expect(partnerFields(form({ name: "Sam", email: " Sam@Example.COM ", paypal_email: "Pay@Example.com" }))).toEqual({
      name: "Sam",
      email: "sam@example.com",
      paypal: "pay@example.com",
    })
  })

  it("has a null PayPal email when none is given", () => {
    expect(partnerFields(form({ name: "Sam", email: "sam@example.com" }))).toEqual({
      name: "Sam",
      email: "sam@example.com",
      paypal: null,
    })
  })

  it("is null when any field is invalid", () => {
    expect(partnerFields(form({ name: "", email: "sam@example.com" }))).toBeNull()
    expect(partnerFields(form({ name: "Sam\nBcc: x", email: "sam@example.com" }))).toBeNull()
    expect(partnerFields(form({ name: "Sam", email: "nope" }))).toBeNull()
    expect(partnerFields(form({ name: "Sam", email: "sam@example.com", paypal_email: "nope" }))).toBeNull()
  })

  it("has help text", () => {
    expect(PARTNER_FIELDS_HELP).toMatch(/name.*email/)
  })
})

describe("paypalHeldUntil", () => {
  const changed = "2026-01-01T00:00:00.000Z"
  const end = Date.parse(changed) + PAYPAL_CHANGE_HOLD_MS

  it("holds a changed PayPal email for seven days", () => {
    expect(PAYPAL_CHANGE_HOLD_MS).toBe(7 * 86_400_000)
  })

  it("is null when the email was never changed", () => {
    expect(paypalHeldUntil(null)).toBeNull()
  })

  it("returns when the hold ends, while it lasts", () => {
    expect(paypalHeldUntil(changed, end - 1)).toBe("2026-01-08T00:00:00.000Z")
  })

  it("is null once the hold has ended", () => {
    expect(paypalHeldUntil(changed, end)).toBeNull()
    expect(paypalHeldUntil(changed, end + 1)).toBeNull()
  })

  it("measures from the current time by default", () => {
    expect(paypalHeldUntil(new Date().toISOString())).not.toBeNull()
    expect(paypalHeldUntil(changed)).toBeNull()
  })
})

it("refuses a very long email without running the slow pattern on it", () => {
  const started = performance.now()
  for (let i = 0; i < 20; i++) expect(validEmail(`a@${".".repeat(32_000)}@`)).toBe(false)
  // The pattern alone takes half a second for each.
  expect(performance.now() - started).toBeLessThan(500)
})
