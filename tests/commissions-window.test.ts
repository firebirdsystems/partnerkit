import { describe, expect, it } from "vitest"
import { addMonths, insideWindow } from "../src/commissions"
import { at, T0 } from "./helpers/commissions-harness"

describe("addMonths", () => {
  const add = (iso: string, m: number) => addMonths(iso, m).toISOString()

  it("keeps the day and time of day", () => {
    expect(add("2026-01-15T10:20:30.400Z", 1)).toBe("2026-02-15T10:20:30.400Z")
    expect(add("2026-01-15T10:20:30.400Z", 12)).toBe("2027-01-15T10:20:30.400Z")
    expect(add("2026-01-15T10:20:30.400Z", 0)).toBe("2026-01-15T10:20:30.400Z")
  })

  it("crosses year ends both ways", () => {
    expect(add("2026-12-15T00:00:00.000Z", 1)).toBe("2027-01-15T00:00:00.000Z")
    expect(add("2026-01-15T00:00:00.000Z", -1)).toBe("2025-12-15T00:00:00.000Z")
  })

  it("clamps to the last day of a shorter month", () => {
    expect(add("2026-01-31T00:00:00.000Z", 1)).toBe("2026-02-28T00:00:00.000Z")
    expect(add("2028-01-31T00:00:00.000Z", 1)).toBe("2028-02-29T00:00:00.000Z")
    expect(add("2026-03-31T00:00:00.000Z", 1)).toBe("2026-04-30T00:00:00.000Z")
    expect(add("2028-02-29T00:00:00.000Z", 12)).toBe("2029-02-28T00:00:00.000Z")
  })

  it("keeps a day that exists in the target month", () => {
    expect(add("2026-02-28T00:00:00.000Z", 1)).toBe("2026-03-28T00:00:00.000Z")
    expect(add("2026-04-30T00:00:00.000Z", 1)).toBe("2026-05-30T00:00:00.000Z")
    expect(add("2026-01-31T00:00:00.000Z", 2)).toBe("2026-03-31T00:00:00.000Z")
  })
})

describe("insideWindow", () => {
  // 12 months from T0 is 2027-01-15T10:00Z; less the half-day grace, 2027-01-14T22:00Z.
  const edge = "2027-01-14T22:00:00.000Z"

  it("is inside only before the window's end less half a day", () => {
    expect(insideWindow(T0, "2027-01-14T21:59:59.999Z", 12)).toBe(true)
    expect(insideWindow(T0, edge, 12)).toBe(false)
    expect(insideWindow(T0, "2027-01-14T22:00:00.001Z", 12)).toBe(false)
  })

  it("counts the first payment and anything before it", () => {
    expect(insideWindow(T0, T0, 12)).toBe(true)
    expect(insideWindow(T0, at(T0, -30), 12)).toBe(true)
  })

  it("scales with the months", () => {
    expect(insideWindow(T0, "2026-02-14T21:59:59.999Z", 1)).toBe(true)
    expect(insideWindow(T0, "2026-02-14T22:00:00.000Z", 1)).toBe(false)
    expect(insideWindow(T0, T0, 0)).toBe(false)
  })
})
