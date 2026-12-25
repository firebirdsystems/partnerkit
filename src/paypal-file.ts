/**
 * The file PayPal Payouts takes as an upload, one per currency.
 *
 * A file stays open until every payment in it is recorded or the admin forgets it. No other file is
 * made in that currency meanwhile, so no balance is sent twice. Its payments are recorded at the
 * amounts in the file, not the current balances.
 */
import type { Env } from "./env"
import { currencyDigits, toUnits } from "./money"
import { now } from "./time"

/** One payment in a file, with the address and amount from when it was made. */
export interface FileRow {
  id: number
  email: string
  cents: number
}

export interface PaypalFile {
  currency: string
  /** When it was made. */
  at: string
  rows: FileRow[]
  /** Payments not yet recorded. When there are none, the file is finished. */
  waiting: FileRow[]
}

/** The most rows PayPal takes in one payment file. */
export const PAYPAL_FILE_ROWS = 5000

/** PayPal wants a decimal comma in these currencies. */
const COMMA_DECIMAL = new Set(["eur", "brl"])

/** PayPal only sends whole amounts in these, though Stripe counts huf and twd in hundredths. */
const WHOLE_ONLY = new Set(["huf", "jpy", "twd"])

/** The amount as PayPal's file wants it, or null if PayPal can't send it. */
export function paypalAmount(cents: number, currency: string): string | null {
  const code = currency.toLowerCase()
  if (WHOLE_ONLY.has(code)) {
    const unit = 10 ** currencyDigits(code)
    return cents % unit ? null : String(cents / unit)
  }
  const amount = toUnits(cents, code)
  return COMMA_DECIMAL.has(code) ? amount.replace(".", ",") : amount
}

/**
 * Whether an address can go in a file. The owner may open the file in a spreadsheet, and PayPal
 * wouldn't accept an escaped address, so one that a spreadsheet could run as a formula is left to
 * be paid by hand. +tag@example.com is fine.
 */
export const safeAddress = (email: string) => !/^[=+\-@\t\r]/.test(email) || /^[a-z0-9._+-]+@[a-z0-9.-]+$/i.test(email)

/** A cell of the file. Nothing is escaped as a formula: see safeAddress. */
const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

/**
 * No header. Columns: PayPal email, amount, currency, an id for the partner, a blank note, the
 * PayPal wallet.
 */
export const fileText = (file: Pick<PaypalFile, "currency" | "rows">) =>
  file.rows
    .map((r) =>
      [r.email, paypalAmount(r.cents, file.currency)!, file.currency.toUpperCase(), `partner-${r.id}`, "", "PAYPAL"]
        .map(cell)
        .join(","),
    )
    .join("\r\n") + "\r\n"

/** The files with payments still to record, by currency. */
export async function openFiles(env: Env): Promise<Map<string, PaypalFile>> {
  const { results } = await env
    .DB!.prepare("SELECT * FROM paypal_file_rows ORDER BY currency, amount_cents DESC, partner_id")
    .all<{
      currency: string
      partner_id: number
      paypal_email: string
      amount_cents: number
      made_at: string
      payout_id: string | null
    }>()
  const files = new Map<string, PaypalFile>()
  for (const r of results) {
    const file = files.get(r.currency) ?? { currency: r.currency, at: r.made_at, rows: [], waiting: [] }
    const row = { id: r.partner_id, email: r.paypal_email, cents: r.amount_cents }
    file.rows.push(row)
    if (!r.payout_id) file.waiting.push(row)
    files.set(r.currency, file)
  }
  return new Map([...files].filter(([, f]) => f.waiting.length > 0))
}

/**
 * Makes a file from these balances and returns how many payments it holds, or 0 if one is open. A
 * single statement checks and writes, so a balance goes in only if it hasn't changed.
 */
export async function makeFile(env: Env, currency: string, rows: FileRow[]): Promise<number> {
  const db = env.DB!
  const [, made] = await db.batch([
    db
      .prepare(
        `DELETE FROM paypal_file_rows WHERE currency = ?1
           AND NOT EXISTS (SELECT 1 FROM paypal_file_rows WHERE currency = ?1 AND payout_id IS NULL)`,
      )
      .bind(currency),
    db
      .prepare(
        `INSERT INTO paypal_file_rows (currency, partner_id, paypal_email, amount_cents, made_at)
         SELECT ?1, p.id, p.paypal_email, json_extract(j.value, '$.cents'), ?3
         FROM json_each(?2) j JOIN partners p ON p.id = json_extract(j.value, '$.id')
         WHERE p.paypal_email = json_extract(j.value, '$.email')
           AND NOT EXISTS (SELECT 1 FROM paypal_file_rows WHERE currency = ?1)
           AND json_extract(j.value, '$.cents') = (SELECT SUM(amount_cents) FROM commissions
             WHERE partner_id = p.id AND currency = ?1 AND state = 'payable')`,
      )
      .bind(currency, JSON.stringify(rows), now()),
  ])
  return made.meta.changes
}

/**
 * SQL that records a payout as a file's payment, in the payout's own batch. `?2` is the partner and
 * `?3` the currency.
 */
export const FILE_ROW = {
  /**
   * Condition on writing the payout (`?9` is when the file was made): the payment is still waiting,
   * at this amount. Stops it being recorded twice under different PayPal references.
   */
  waiting: (amount: string) => `EXISTS (SELECT 1 FROM paypal_file_rows WHERE partner_id = ?2 AND currency = ?3
    AND made_at = ?9 AND payout_id IS NULL AND amount_cents = ${amount})`,
  /** Marks the payment recorded, if payout `?1` was written, with `?4` when the file was made. */
  paid: `UPDATE paypal_file_rows SET payout_id = ?1
    WHERE partner_id = ?2 AND currency = ?3 AND made_at = ?4 AND payout_id IS NULL
      AND EXISTS (SELECT 1 FROM payouts WHERE id = ?1)`,
}

/** The amount of the partner's payment still waiting in that file, or null. */
export async function waitingCents(env: Env, partnerId: number, currency: string, at: string): Promise<number | null> {
  const row = await env
    .DB!.prepare(
      "SELECT amount_cents FROM paypal_file_rows WHERE partner_id = ? AND currency = ? AND made_at = ? AND payout_id IS NULL",
    )
    .bind(partnerId, currency, at)
    .first<{ amount_cents: number }>()
  return row?.amount_cents ?? null
}

/** Forgets a file, so its unrecorded payments can go in a new one. */
export async function forgetFile(env: Env, currency: string, at: string): Promise<void> {
  await env.DB!.prepare("DELETE FROM paypal_file_rows WHERE currency = ?1 AND made_at = ?2").bind(currency, at).run()
}
