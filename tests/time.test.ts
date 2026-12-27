import { describe, expect, it } from "vitest"
import { dateRange } from "../src/time"

const range = (q: string) => dateRange(new URLSearchParams(q))

describe("dateRange", () => {
  it("includes the whole of both days", () => {
    expect(range("from=2026-02-27&to=2026-02-28")).toEqual({
      from: "2026-02-27T00:00:00.000Z",
      to: "2026-03-01T00:00:00.000Z",
    })
  })

  it("ignores what isn't a date", () => {
    for (const q of ["", "from=&to=", "from=2026-1-1&to=x", "from=2026-13-01&to=20260101"])
      expect(range(q), q).toEqual({ from: undefined, to: undefined })
  })

  it("has no end for the last date there is, whose next day would sort first", () => {
    expect(range("to=9999-12-31").to).toBeUndefined()
    expect(range("to=9999-12-30").to).toBe("9999-12-31T00:00:00.000Z")
  })
})
