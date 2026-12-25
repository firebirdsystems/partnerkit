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
