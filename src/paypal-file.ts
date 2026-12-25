/**
 * The file PayPal Payouts takes as an upload, to send many payouts at once, and the memory of each file made.
 *
 * PayPal takes one currency to a file. A file is remembered from when it is made until every payment in it has a
 * payout recorded, or the admin forgets it. While it is open no other file is made in that currency, so no balance
 * is sent twice, and its payments are recorded against the amounts in it, not the balances as they are later.
 */
import type { Env } from "./env"
import { currencyDigits, toUnits } from "./money"
import { now } from "./time"

/** One payment in a file: the partner, and the address and amount as they were when the file was made. */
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
  /** The rows with no payout recorded since the file was made. Empty once the file is finished, and no longer open. */
  waiting: FileRow[]
}

/** The most rows PayPal takes in one payment file. */
export const PAYPAL_FILE_ROWS = 5000

/** PayPal's payment file takes a comma as the decimal mark in these currencies, and a period in the rest. */
const COMMA_DECIMAL = new Set(["eur", "brl"])

/** PayPal sends only whole amounts in these currencies, though Stripe counts two of them in hundredths. */
const WHOLE_ONLY = new Set(["huf", "jpy", "twd"])

/** The amount as PayPal's file wants it, or null if PayPal can't send that amount in the currency. */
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
 * Whether an address can go in a file. The file can't escape a formula, since PayPal reads the address as it is
 * written, and the owner may open the file in a spreadsheet first. So an address a spreadsheet would run, and that
 * has more in it than the plain letters of an address like +tag@example.com, is left to be paid by hand.
 */
export const safeAddress = (email: string) => !/^[=+\-@\t\r]/.test(email) || /^[a-z0-9._+-]+@[a-z0-9.-]+$/i.test(email)

/** A cell of the file. Nothing is escaped as a formula: see safeAddress. */
const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

/**
 * The file's text: no header, and on each row the PayPal email, amount, currency, an id for the partner, no note,
 * and the PayPal wallet.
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
 * Makes and remembers a file in the currency from these balances, in place of a finished one, and says how many
 * payments it holds. None, if a file is open. One statement checks and writes, so nothing gets in between: a
 * balance goes in only if it is still what was seen, to the address seen, so not one that a payout has just paid.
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
 * SQL for the batch that records a payout as a file's payment, so that the payout and the file can't come apart.
 * In both, `?2` is the partner and `?3` the currency.
 */
export const FILE_ROW = {
  /**
   * A condition on writing the payout, with `?9` when the file was made: the payment is in that file, still
   * waiting, and of this amount. Without it
   * a second record of one payment, under another PayPal reference, would take the amount off the partner twice.
   */
  waiting: (amount: string) => `EXISTS (SELECT 1 FROM paypal_file_rows WHERE partner_id = ?2 AND currency = ?3
    AND made_at = ?9 AND payout_id IS NULL AND amount_cents = ${amount})`,
  /** Marks the payment recorded, if payout `?1` was written, with `?4` when the file was made. */
  paid: `UPDATE paypal_file_rows SET payout_id = ?1
    WHERE partner_id = ?2 AND currency = ?3 AND made_at = ?4 AND payout_id IS NULL
      AND EXISTS (SELECT 1 FROM payouts WHERE id = ?1)`,
}

/** The amount of the partner's payment still waiting in the currency's file made then, or null if there is none. */
export async function waitingCents(env: Env, partnerId: number, currency: string, at: string): Promise<number | null> {
  const row = await env
    .DB!.prepare(
      "SELECT amount_cents FROM paypal_file_rows WHERE partner_id = ? AND currency = ? AND made_at = ? AND payout_id IS NULL",
    )
    .bind(partnerId, currency, at)
    .first<{ amount_cents: number }>()
  return row?.amount_cents ?? null
}

/** Forgets the file in the currency, made at that time: its unrecorded payments can go in a new one. */
export async function forgetFile(env: Env, currency: string, at: string): Promise<void> {
  await env.DB!.prepare("DELETE FROM paypal_file_rows WHERE currency = ?1 AND made_at = ?2").bind(currency, at).run()
}
