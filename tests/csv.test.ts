import { describe, expect, it } from "vitest"
import { csv, parseCsv } from "../src/csv"

const cells = (text: string) => {
  const rows = parseCsv(text)
  return typeof rows === "number" ? rows : rows.map((r) => r.cells)
}

describe("reading a CSV", () => {
  it("reads quoted cells with separators and quotes, and says which line each row is on", () => {
    expect(parseCsv('a,b\n"x, ""y"", z", 1 \n\n"",","')).toEqual([
      { line: 1, cells: ["a", "b"] },
      { line: 2, cells: ['x, "y", z', "1"] },
      { line: 4, cells: ["", ","] },
    ])
  })

  it("reads what a spreadsheet copies or saves", () => {
    expect(cells("\uFEFFa\tb\r\nx, y\t2\r\n")).toEqual([
      ["a", "b"],
      ["x, y", "2"],
    ])
    expect(cells("a;b\rx, y;2")).toEqual([
      ["a", "b"],
      ["x, y", "2"],
    ])
  })

  it("trims cells and leaves out blank rows", () => {
    expect(cells(' a , "b" \n , \n c,d')).toEqual([
      ["a", "b"],
      ["c", "d"],
    ])
  })

  it("keeps a quote in the middle of a cell", () => {
    expect(cells('Sam "Sy" Lee,b')).toEqual([['Sam "Sy" Lee', "b"]])
  })

  it.each([
    ['a,"b\nc,d', 1],
    ['a,b\n\nc,"d" e\nf,g', 3],
    // A later quote that ends a cell would have taken the row between into it.
    ['a,b\nA,"Loud\nB,fine"\nC,', 2],
    ['a,b\nA,"two\nlines"', 2],
  ])("says which line has a quote not closed on it: %j", (text, line) => {
    expect(parseCsv(text)).toBe(line)
  })

  it("is quick to refuse a long line", () => {
    const at = Date.now()
    expect(parseCsv(`"${",".repeat(1_000_000)}`)).toBe(1)
    expect(Date.now() - at).toBeLessThan(2000)
  })

  it("keeps quotes as they are in cells copied from a spreadsheet", () => {
    expect(cells('a\tb\tc\nA\t"Loud\t1\nB\t"Quiet" one\t2\nC\tends"\t3\nD\t"q, ""r"""\t4')).toEqual([
      ["a", "b", "c"],
      ["A", '"Loud', "1"],
      ["B", '"Quiet" one', "2"],
      ["C", 'ends"', "3"],
      ["D", 'q, "r"', "4"],
    ])
  })

  it("reads back what csv() writes, formulas included", async () => {
    const row = ["=SUM(A1)", "-5", 'a "b", c', "'quoted'"]
    expect(cells(await csv("x.csv", ["h"], [row]).text())).toHaveProperty([1], row)
  })
})
