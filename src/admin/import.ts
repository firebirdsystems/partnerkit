/** Adding many partners at once from a CSV: paste it, review it, then add them all or none. */

import { CODE_HELP, normalizeCode } from "../codes"
import { productConfig, productIds, productName, program } from "../config"
import { type CsvRow, parseCsv } from "../csv"
import { isUniqueViolation } from "../d1"
import type { Env } from "../env"
import { back, esc, money, percent, table } from "../html"
import { fromUnits } from "../money"
import { PARTNER_FIELDS_HELP, partnerFields } from "../partner-fields"
import { maybeTestCode } from "../test-referral"
import { now } from "../time"
import { render } from "./layout"
import { type Field, TEST_CODE_HELP, parseRate } from "./partner-actions"

export const IMPORT_PATH = "/admin/import"
export const IMPORT_ROWS = 1000
export const IMPORT_FORM_BYTES = 1024 * 1024
const NOTES_MAX = 2000
/** Problems shown at once. A wrong column can put one on every line. */
const PROBLEMS_SHOWN = 50

/** A column of pay: a product's rate, or its amount in a currency. */
interface PayColumn {
  at: number
  product: string
  /** Null for a rate. */
  currency: string | null
  title: string
}

interface NewPartner {
  name: string
  email: string
  paypal: string | null
  code: string
  notes: string | null
  rates: { product: string; bps: number }[]
  amounts: { product: string; currency: string; cents: number }[]
}

interface Plan {
  columns: PayColumn[]
  add: NewPartner[]
  /** Rows whose email is already here, which are left as they are. */
  skipped: { name: string; email: string; status: string; code: string; hasCode: boolean }[]
  problems: string[]
}

const FIELDS = ["name", "email", "paypal_email", "code", "notes"]
const REQUIRED = ["name", "email", "code"]

/** "rate:notes" or "amount:notes:usd", or why it is neither. */
function payColumn(header: string, at: number): PayColumn | string {
  const [kind, product = "", currency = "", ...rest] = header.split(":").map((s) => s.trim())
  if ((kind !== "rate" && kind !== "amount") || rest.length || (kind === "rate" && currency))
    return `There is no column "${header}". The columns are ${FIELDS.join(", ")}, and rate:<product>.`
  const config = productIds().includes(product) ? productConfig(product) : undefined
  if (!config) return `"${header}" names no product. Yours are ${productIds().join(", ")}.`
  const { amounts } = config.terms
  if (kind === "rate")
    return amounts
      ? `"${header}" is a percentage, and ${config.name} pays fixed amounts. Use amount:${product}:${Object.keys(amounts)[0]}.`
      : { at, product, currency: null, title: `${config.name} rate` }
  if (!amounts) return `"${header}" is an amount, and ${config.name} pays a percentage. Use rate:${product}.`
  if (!Object.hasOwn(amounts, currency))
    return `"${header}" needs a currency ${config.name} has an amount for: ${Object.keys(amounts).join(", ")}.`
  return { at, product, currency, title: `${config.name}, ${currency.toUpperCase()}` }
}

/** What the CSV would do, without the checks that need the database. */
function readRows(text: string): Plan & { rows: (NewPartner & { line: number })[] } {
  const plan = { columns: [] as PayColumn[], add: [], skipped: [], problems: [] as string[], rows: [] as never[] }
  const parsed = parseCsv(text)
  if (typeof parsed === "number")
    return {
      ...plan,
      problems: [
        `Line ${parsed}: a cell starts with a quotation mark and doesn't end with one on the same line. Put the whole cell in quotation marks, double any inside it, and take out line breaks.`,
      ],
    }
  const [head, ...body] = parsed
  if (!head || !body.length)
    return { ...plan, problems: ["Paste the column names on the first line, and a partner on each line after it."] }
  if (body.length > IMPORT_ROWS)
    return { ...plan, problems: [`That is ${body.length} partners. Add up to ${IMPORT_ROWS} at a time.`] }

  const headers = head.cells.map((h) => h.toLowerCase().replace(/\s+/g, "_"))
  // A spreadsheet can add empty columns at the end.
  while (headers.at(-1) === "") headers.pop()
  const problems: string[] = []
  const columns: PayColumn[] = []
  headers.forEach((h, at) => {
    if (headers.indexOf(h) !== at) problems.push(`The column "${h}" is there twice.`)
    else if (!FIELDS.includes(h)) {
      const column = payColumn(h, at)
      if (typeof column === "string") problems.push(column)
      // "rate:notes" can be written another way, such as "rate:notes:".
      else if (columns.some((c) => c.product === column.product && c.currency === column.currency))
        problems.push(`The column for ${column.title} is there twice.`)
      else columns.push(column)
    }
  })
  for (const h of REQUIRED) if (!headers.includes(h)) problems.push(`There is no "${h}" column.`)
  if (problems.length) return { ...plan, problems }

  const rows = body.flatMap((row) => {
    const read = readRow(row, headers, columns)
    if (!Array.isArray(read)) return [{ ...read, line: row.line }]
    problems.push(...read.map((why) => `Line ${row.line}: ${why}`))
    return []
  })
  for (const key of ["email", "code"] as const) {
    const first = new Map<string, number>()
    for (const r of rows) {
      const line = first.get(r[key])
      if (line === undefined) first.set(r[key], r.line)
      else problems.push(`Line ${r.line}: the ${key} ${r[key]} is on line ${line} too.`)
    }
  }
  return { ...plan, columns, problems, rows }
}

/** One partner, or what is wrong with the line. */
function readRow({ cells }: CsvRow, headers: string[], columns: PayColumn[]): NewPartner | string[] {
  if (cells.slice(headers.length).some((c) => c !== ""))
    return ["it has more cells than there are columns. Put quotation marks around a cell with a comma in it."]
  const field = (k: string) => cells[headers.indexOf(k)] ?? ""
  const problems: string[] = []
  const fields = partnerFields(field)
  if (!fields) problems.push(PARTNER_FIELDS_HELP)
  const code = normalizeCode(field("code"))
  if (!code) problems.push(CODE_HELP)
  else if (maybeTestCode(code)) problems.push(TEST_CODE_HELP)
  const notes = field("notes")
  if (notes.length > NOTES_MAX) problems.push(`the notes are over ${NOTES_MAX} characters.`)
  const rates: NewPartner["rates"] = []
  const amounts: NewPartner["amounts"] = []
  for (const { at, product, currency, title } of columns) {
    const typed = cells[at] ?? ""
    if (typed === "") continue
    if (currency === null) {
      const bps = parseRate(typed.replace(/\s*%$/, ""))
      if (typeof bps === "number") rates.push({ product, bps })
      else problems.push(`${title} is a percentage from 0 to 100, like 25 or 22.5, or blank.`)
    } else {
      const cents = fromUnits(typed, currency)
      if (cents !== null) amounts.push({ product, currency, cents })
      else problems.push(`${title} is a plain amount, like 15, or blank.`)
    }
  }
  return problems.length ? problems : { ...fields!, code: code!, notes: notes || null, rates, amounts }
}

async function readPlan(env: Env, text: string): Promise<Plan> {
  const { rows, ...plan } = readRows(text)
  if (!rows.length) return plan
  const db = env.DB!
  const [{ results: here }, { results: taken }] = await Promise.all([
    db
      .prepare("SELECT email, status FROM partners WHERE email IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(rows.map((r) => r.email)))
      .all<{ email: string; status: string }>(),
    db
      .prepare(
        `SELECT c.code, p.name, p.email FROM codes c JOIN partners p ON p.id = c.partner_id
         WHERE c.code IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(rows.map((r) => r.code)))
      .all<{ code: string; name: string; email: string }>(),
  ])
  const status = new Map(here.map((p) => [p.email, p.status]))
  const owners = new Map(taken.map((c) => [c.code, c]))
  for (const { line, ...partner } of rows) {
    const known = status.get(partner.email)
    const owner = owners.get(partner.code)
    // Before the code: theirs is likely the one on the row.
    if (known) {
      const { name, email, code } = partner
      plan.skipped.push({ name, email, code, status: known, hasCode: owner?.email === email })
    } else if (owner)
      plan.problems.push(
        `Line ${line}: the code ${partner.code.toUpperCase()} is already ${owner.name}'s (${owner.email}). If that is who this is, take out the line.`,
      )
    else plan.add.push(partner)
  }
  return plan
}

const people = (n: number) => `${n} partner${n === 1 ? "" : "s"}`

function formPage(text: string, problems: string[] = []): Response {
  const more = problems.length - PROBLEMS_SHOWN
  const products = productIds().map((id) => {
    const { name, terms } = productConfig(id)!
    const columns = terms.amounts ? Object.keys(terms.amounts).map((c) => `amount:${id}:${c}`) : [`rate:${id}`]
    return `<li>${columns.map((c) => `<code>${esc(c)}</code>`).join(", ")}: what this partner earns on ${esc(name)}, if it isn't the program's ${terms.amounts ? "amount" : percent(terms.rateBps!)}</li>`
  })
  return render(
    "Import partners",
    `<h1>Import partners</h1>
${
  problems.length
    ? `<div class="msg err" role="alert"><p>Nothing has been added.</p><ul>${problems
        .slice(0, PROBLEMS_SHOWN)
        .map((p) => `<li>${esc(p)}</li>`)
        .join("")}</ul>${more > 0 ? `<p>And ${more} more.</p>` : ""}</div>`
    : ""
}
<p>Paste a CSV, or rows copied from a spreadsheet, with these column names on the first line:</p>
<ul>
<li><code>name</code>, <code>email</code> and <code>code</code></li>
<li><code>paypal_email</code> and <code>notes</code>, which can be left out. Only you see the notes.</li>
${products.join("\n")}
</ul>
<p class="muted">You see what will be added before anything is saved. Nobody is emailed. Someone who is already a partner is left as they are.</p>
<form class="stack wide" method="post" action="${IMPORT_PATH}">
  <label for="csv">Partners</label>
  <textarea id="csv" name="csv" rows="14" required spellcheck="false" placeholder="name,email,code">${esc(text)}</textarea>
  <button>Review</button>
</form>`,
  )
}

export const importPage = () => formPage("")

/** A site may put an id of its own in client_reference_id, which a code of digits could match. */
function digitsWarning(add: NewPartner[]): string {
  if (!add.some((p) => /^\d+$/.test(p.code))) return ""
  const products = productIds().filter((id) => {
    const config = productConfig(id)!
    return config.sale === "one_time" && config.codeIn !== "metadata"
  })
  if (!products.length) return ""
  return `<p class="msg err">Some of these codes are only digits. If your checkout for ${esc(products.map(productName).join(" or "))} puts a number of its own, such as a user id,
in Stripe's <code>client_reference_id</code>, a sale could be credited to the wrong partner. Set <code>codeIn: "metadata"</code> on the product first.</p>`
}

/** Names exactly who a review would add, and with what, so that no one else is added when it is confirmed. */
async function fingerprint(add: NewPartner[]): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(add)))
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** `changed` says that this isn't what was reviewed before. */
async function reviewPage(text: string, { columns, add, skipped }: Plan, changed = false): Promise<Response> {
  const muted = (s: string) => `<span class="muted">${s}</span>`
  const pay = (p: NewPartner, { product, currency }: PayColumn) => {
    const { terms } = productConfig(product)!
    if (currency === null) {
      const own = p.rates.find((r) => r.product === product)
      return own ? percent(own.bps) : muted(`program ${percent(terms.rateBps!)}`)
    }
    const own = p.amounts.find((a) => a.product === product && a.currency === currency)
    return own ? money(own.cents, currency) : muted(`program ${money(terms.amounts![currency]!, currency)}`)
  }
  const rows = add.map((p) => [
    esc(p.name),
    esc(p.email),
    p.paypal ? esc(p.paypal) : muted("none"),
    `<code>${esc(p.code.toUpperCase())}</code>`,
    ...columns.map((c) => pay(p, c)),
    muted(esc(p.notes ?? "")),
  ])
  const left = skipped.map((p) => [
    esc(p.name),
    esc(p.email),
    p.status === "pending" ? "has applied" : esc(p.status),
    `<code>${esc(p.code.toUpperCase())}</code>${p.hasCode ? "" : " isn't theirs, so links with it won't credit them"}`,
  ])
  return render(
    "Import partners",
    `<h1>${add.length ? `Add ${people(add.length)}?` : "Nobody to add"}</h1>
${changed ? `<p class="msg err" role="alert">Nothing has been added. Who would be added has changed since you reviewed it, so check it again.</p>` : ""}
${digitsWarning(add)}
${add.length ? table(["Name", "Email", "PayPal email", "Code", ...columns.map((c) => c.title), "Notes"], rows) : ""}
${
  left.length
    ? `<h2>Already here</h2>
<p class="muted">These are left as they are. Approve an application on the <a href="/admin">Partners</a> page.</p>
${table(["Name", "Email", "Status", "Code in the file"], left)}`
    : ""
}
${add.length ? `<p>They are added as active partners and can sign in to the portal with their email. Nobody is emailed yet.</p>` : ""}
<form class="inline" method="post" action="${IMPORT_PATH}">
  <textarea name="csv" hidden>${esc(text)}</textarea>
  <input type="hidden" name="reviewed" value="${await fingerprint(add)}">
  ${add.length ? `<button name="step" value="add">Add ${people(add.length)}</button>` : ""}
  <button class="secondary" name="step" value="edit">Go back</button>
</form>`,
  )
}

/** All in one transaction. Throws on an email or a code that was taken meanwhile. */
async function addAll(env: Env, add: NewPartner[]): Promise<void> {
  const db = env.DB!
  const stamp = now()
  const json = JSON.stringify(add)
  const each = "json_each(?1) r JOIN partners p ON p.email = json_extract(r.value, '$.email')"
  await db.batch([
    db
      .prepare(
        `INSERT INTO partners (name, email, paypal_email, status, notes, created_at, approved_at)
         SELECT json_extract(value, '$.name'), json_extract(value, '$.email'), json_extract(value, '$.paypal'),
           'active', json_extract(value, '$.notes'), ?2, ?2 FROM json_each(?1) ORDER BY key`,
      )
      .bind(json, stamp),
    db
      .prepare(
        `INSERT INTO codes (code, partner_id, created_at) SELECT json_extract(r.value, '$.code'), p.id, ?2 FROM ${each}`,
      )
      .bind(json, stamp),
    db
      .prepare(
        `INSERT INTO partner_rates (partner_id, product, rate_bps, set_at)
         SELECT p.id, json_extract(o.value, '$.product'), json_extract(o.value, '$.bps'), ?2
         FROM ${each}, json_each(r.value, '$.rates') o`,
      )
      .bind(json, stamp),
    db
      .prepare(
        `INSERT INTO partner_amounts (partner_id, product, currency, cents, set_at)
         SELECT p.id, json_extract(o.value, '$.product'), json_extract(o.value, '$.currency'), json_extract(o.value, '$.cents'), ?2
         FROM ${each}, json_each(r.value, '$.amounts') o`,
      )
      .bind(json, stamp),
  ])
}

export async function importAction(env: Env, field: Field): Promise<Response> {
  const text = field("csv")
  const step = field("step")
  if (step === "edit") return formPage(text)
  const plan = await readPlan(env, text)
  if (plan.problems.length) return formPage(text, plan.problems)
  if (step !== "add" || !plan.add.length) return reviewPage(text, plan)
  // Someone skipped in the review can be new by now: a partner who changed their email frees the old one.
  const reviewed = await fingerprint(plan.add)
  if (field("reviewed") !== reviewed) return reviewPage(text, plan, true)
  try {
    await addAll(env, plan.add)
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
    // Another request took an email or a code since it was checked. Show what is so now.
    const latest = await readPlan(env, text)
    if (latest.problems.length) return formPage(text, latest.problems)
    // The same again would only fail again.
    if ((await fingerprint(latest.add)) === reviewed) throw err
    return reviewPage(text, latest, true)
  }
  const skipped = plan.skipped.length ? ` ${plan.skipped.length} already here, left as they were.` : ""
  const terms = program().agreement ? " The portal will ask them to accept your terms." : ""
  return back(
    "/admin",
    "msg",
    `Added ${people(plan.add.length)}.${skipped}${terms} Nobody has been emailed: when your links are ready, write to them from Email partners.`,
  )
}
