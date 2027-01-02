/** CSV downloads for the portal and the admin. */

import { toUnits } from "./money"

/** A number written to the CSV as is, so a negative amount (a clawback) isn't escaped like a formula. */
export class Num {
  constructor(readonly text: string) {}
}

/** Formats a CSV cell. Text a spreadsheet would run as a formula gets a leading apostrophe. */
function csvCell(v: string | number | Num | null): string {
  if (v === null) return ""
  if (v instanceof Num) return v.text
  if (typeof v === "number") return String(v)
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function csv(name: string, header: string[], rows: (string | number | Num | null)[][]): Response {
  const body = [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n"
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    },
  })
}

/** Minor units as a decimal in the currency's own units: 3000 usd → 30.00. */
export const toSpreadsheetNumber = (cents: number, currency: string) => new Num(toUnits(cents, currency))

/** A row of a CSV, with its line number. */
export interface CsvRow {
  line: number
  cells: string[]
}

/** A cell in quotes that ends where its closing quote does. */
const QUOTED = /^\s*"((?:[^"]|"")*)"\s*$/

/**
 * Reads CSV, or the tab-separated text a spreadsheet copies: the first line says which, or a
 * semicolon, which Excel writes in much of Europe. Cells are trimmed, blank rows are left out, and the
 * apostrophe csvCell puts before a formula is taken off.
 *
 * A row is one line, though CSV allows a line break in quotes: with those, one stray quote takes the
 * rows after it into a cell, and nothing shows they are missing. A cell whose quotes don't close on its
 * line is an error, and the line's number is returned in place of the rows. Tab-separated text has no such
 * error, as spreadsheets copy a quote in a cell as it is.
 */
export function parseCsv(text: string): CsvRow[] | number {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n?|\n/)
  const separator = ["\t", ";"].find((c) => lines[0]!.includes(c)) ?? ","
  const rows: CsvRow[] = []
  for (const [i, text] of lines.entries()) {
    const cells: string[] = []
    let open = ""
    for (const part of text.split(separator)) {
      // A separator inside quotes split the cell, so put it back together.
      const cell = open + part
      // Only where a quote could close, so that a long line isn't read again at each separator.
      const quoted = part.trimEnd().endsWith('"') ? QUOTED.exec(cell) : null
      const unclosed = !quoted && separator !== "\t" && (open !== "" || part.trimStart().startsWith('"'))
      open = ""
      if (unclosed) open = cell + separator
      else cells.push((quoted ? quoted[1]!.replace(/""/g, '"') : cell).trim().replace(/^'(?=[=+\-@])/, ""))
    }
    if (open) return i + 1
    if (cells.some((c) => c !== "")) rows.push({ line: i + 1, cells })
  }
  return rows
}
