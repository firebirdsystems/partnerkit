import { describe, expect, it } from "vitest"
import { currencyDigits, fromUnits, toUnits } from "../src/money"

describe("currencyDigits", () => {
  it("returns each currency's decimal places, in either case", () => {
    expect(currencyDigits("usd")).toBe(2)
    expect(currencyDigits("USD")).toBe(2)
    expect(currencyDigits("jpy")).toBe(0)
    expect(currencyDigits("kwd")).toBe(3)
  })

  it("follows Stripe, not Intl, for currencies written without decimals", () => {
    for (const c of ["huf", "isk", "ugx", "idr", "cop", "pkr", "twd"]) expect(currencyDigits(c), c).toBe(2)
    for (const c of ["krw", "vnd", "clp", "xof"]) expect(currencyDigits(c), c).toBe(0)
    expect(toUnits(200000, "huf")).toBe("2000.00")
    expect(fromUnits("2000.50", "huf")).toBe(200050)
  })

  it("returns the same answer when asked again", () => {
    expect(currencyDigits("jpy")).toBe(0)
    expect(currencyDigits("jpy")).toBe(0)
  })

  it("is 2 for an unknown code", () => {
    expect(currencyDigits("u$")).toBe(2)
  })
})

describe("toUnits", () => {
  it("formats the smallest unit in the currency's own units", () => {
    expect(toUnits(3000, "usd")).toBe("30.00")
    expect(toUnits(5, "usd")).toBe("0.05")
    expect(toUnits(500, "jpy")).toBe("500")
    expect(toUnits(1234, "kwd")).toBe("1.234")
  })

  it("keeps the sign of a negative amount", () => {
    expect(toUnits(-150, "usd")).toBe("-1.50")
  })
})

describe("fromUnits", () => {
  it("reads an amount in the currency's smallest unit", () => {
    expect(fromUnits("30.00", "usd")).toBe(3000)
    expect(fromUnits("30.5", "usd")).toBe(3050)
    expect(fromUnits("1.15", "usd")).toBe(115)
    expect(fromUnits("30", "jpy")).toBe(30)
    expect(fromUnits("1.234", "kwd")).toBe(1234)
  })

  it("refuses anything else", () => {
    for (const v of ["", "-1", "1,000", "$5", ".5", "1.", "1.234", "99999999999999999"])
      expect(fromUnits(v, "usd"), v).toBeNull()
    expect(fromUnits("1.5", "jpy")).toBeNull()
  })
})
