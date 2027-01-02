/**
 * Writes a Lemon Squeezy store's active affiliates to a CSV that the admin's Import partners page takes.
 *
 * It runs on the seller's own computer and talks only to Lemon Squeezy, with a key from the environment.
 * Their API has no commission rate, so with --product it is worked out from what past orders paid.
 */
import { writeFile } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { parseArgs } from "node:util"

const API = "https://api.lemonsqueezy.com/v1"
const OUT = "lemonsqueezy-partners.csv"

export const HELP = `partnerkit lemonsqueezy: write your Lemon Squeezy affiliates to a CSV for partnerkit's admin to import

  LEMONSQUEEZY_API_KEY=... npx partnerkit lemonsqueezy [options]

  --product <id>            also work out each affiliate's rate for this product of your program.config.ts,
                            from every order in the store
  --product <id>=<n>[,<n>]  the same, from the orders for these Lemon Squeezy product ids only.
                            Repeat it for each product.
  --store <id>              the store, if your key has several
  --out <file>              where to write. Default: ${OUT}

Nothing is changed at Lemon Squeezy. The key goes only to Lemon Squeezy.`

/** Every item of a list, following its pages. */
async function list(key, path, params = {}) {
  const items = new Map()
  for (let page = 1, last = 1; page <= last; page++) {
    const query = new URLSearchParams({ ...params, "page[number]": String(page), "page[size]": "100" })
    const body = await get(key, `${path}?${query}`)
    if (!Array.isArray(body?.data)) throw new Error(`Lemon Squeezy's answer for ${path} had no list in it.`)
    // By id, as an item added meanwhile moves the others to a later page.
    for (const item of body.data) items.set(String(item.id), item)
    last = body.meta?.page?.lastPage ?? 1
  }
  return [...items.values()]
}

async function get(key, path) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${API}/${path}`, {
      headers: { Accept: "application/vnd.api+json", Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30_000),
    })
    if (res.ok) return res.json()
    if (res.status === 401) throw new Error("Lemon Squeezy refused the API key. Check LEMONSQUEEZY_API_KEY.")
    // They allow 300 requests a minute.
    if ((res.status !== 429 && res.status < 500) || attempt === 5)
      throw new Error(`Lemon Squeezy answered ${res.status} for ${path.split("?")[0]}. Nothing was written.`)
    await sleep((Number(res.headers.get("Retry-After")) || (res.status === 429 ? 60 : attempt * 2)) * 1000)
  }
}

/** "notes" or "notes=12,34": a product of the program, and the Lemon Squeezy products that are it (null: all). */
export function readProducts(values) {
  const products = values.map((value) => {
    const [, id, ids] = /^([^=\s]+?)(?:=(\d+(?:,\d+)*))?$/.exec(value) ?? []
    if (!id) throw new Error(`--product ${value} isn't like notes, or notes=12345.`)
    return { id, from: ids ? new Set(ids.split(",")) : null }
  })
  const twice = products.find((p, i) => products.findIndex((other) => other.id === p.id) !== i)
  if (twice) throw new Error(`Give ${twice.id} once, with all its Lemon Squeezy products: --product ${twice.id}=12,34.`)
  if (products.length > 1 && products.some((p) => !p.from))
    throw new Error("With several products, give each its Lemon Squeezy product ids: --product notes=12345.")
  return products
}

/** The roundest percentage between two: a whole one, else a half, else with as few decimals as will do. */
function roundest(low, high) {
  for (const step of [1, 2, 10, 100]) {
    const middle = Math.round(((low + high) / 2) * step) / step
    if (middle > low && middle < high) return middle
  }
  return Number(((low + high) / 2).toFixed(2))
}

/**
 * An affiliate's rate from what their orders paid them of the price before tax, and what to check about it.
 * `sure` is false when the seller should look.
 *
 * A commission is a whole number of cents, so one order only says the rate is within a cent's worth of what
 * it paid. Orders are taken from the newest for as long as one rate can explain them all.
 */
export function estimateRate(orders) {
  const paid = orders
    .filter((o) => o.status === "paid" && o.referral_amount > 0 && o.referral_amount <= o.total - o.tax)
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
  if (!paid.length) return { rate: null, sure: false, note: "no orders to work it out from" }
  let low = 0
  let high = 100.01
  let used = 0
  for (const { total, tax, referral_amount: cents } of paid) {
    const from = Math.max(low, ((cents - 1) / (total - tax)) * 100)
    const to = Math.min(high, ((cents + 1) / (total - tax)) * 100)
    if (from >= to) break
    low = from
    high = to
    used++
  }
  const cents = paid[0].referral_amount
  if (used < paid.length && paid.every((o) => o.referral_amount === cents))
    return {
      rate: null,
      sure: false,
      note: `every order paid the same ${(cents / 100).toFixed(2)}, so it may be a flat amount`,
    }
  const rate = roundest(low, high)
  // Commissions that are all the same, to a cent's rounding, could be a flat amount as well as a percentage.
  const amounts = paid.slice(0, used).map((o) => o.referral_amount)
  const same = amounts.every((c) => Math.abs(c - cents) <= 1)
  const doubts = [
    ...(same ? [`it may be a flat ${(cents / 100).toFixed(2)}, as no two orders paid different amounts`] : []),
    ...(used < paid.length ? ["earlier orders paid another rate"] : []),
    ...(high - low > 0.5
      ? [`the orders are small, so it could be from ${low.toFixed(1)}% to ${high.toFixed(1)}%`]
      : []),
    ...(Number.isInteger(rate * 2) ? [] : ["it isn't a round percentage"]),
  ]
  const from = `${rate}%, worked out from ${used} order${used === 1 ? "" : "s"}`
  return { rate, sure: !doubts.length, note: [from, ...doubts].join("; ") }
}

/** A cell as partnerkit's own CSVs have it: an apostrophe keeps a spreadsheet from running it as a formula. */
function cell(value) {
  const s = /^[=+\-@]/.test(value) ? `'${value}` : value
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** One line, without the control characters that the import refuses and that could act on the seller's terminal. */
const clean = (text) => (text ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim()

/** The CSV's rows, and what to tell the seller. `orders` is null when rates weren't asked for. */
export function convert(affiliates, orders, products) {
  const rows = [["name", "email", "code", ...products.map((p) => `rate:${p.id}`), "notes"]]
  const said = { inactive: 0, noEmail: [], newCodes: [], unpaid: [], check: [], limited: [], unnamed: [] }
  const referred = new Map()
  for (const { attributes: o } of orders ?? []) {
    if (o.affiliate_id === null || o.affiliate_id === undefined) continue
    const id = String(o.affiliate_id)
    referred.set(id, [...(referred.get(id) ?? []), o])
  }
  for (const { id, attributes: a } of affiliates) {
    const email = clean(a.user_email)
    const given = clean(a.user_name)
    // Never their email: a product's site can show visitors the partner's name.
    const name = given || `Affiliate ${id}`
    // Said before the rest: it is owed whatever becomes of them.
    if (a.unpaid_earnings > 0) said.unpaid.push(`${name}: ${(a.unpaid_earnings / 100).toFixed(2)}`)
    if (a.status !== "active") {
      said.inactive++
      continue
    }
    if (!email) {
      said.noEmail.push(name)
      continue
    }
    if (!given) said.unnamed.push(`${name}: ${email}`)
    // partnerkit's codes have at least 4 characters.
    const code = String(id).length < 4 ? `aff-${id}` : String(id)
    if (code !== String(id)) said.newCodes.push(`${name}: ${code}`)
    if (a.products && a.products.length !== 0) said.limited.push(name)
    const notes = [`Lemon Squeezy affiliate ${id}.`]
    const rates = products.map((p) => {
      const theirs = (referred.get(String(id)) ?? []).filter(
        (o) => !p.from || p.from.has(String(o.first_order_item?.product_id)),
      )
      const { rate, sure, note } = estimateRate(theirs)
      notes.push(`Rate for ${p.id}: ${note}.`)
      if (!sure) said.check.push(`${name}, ${p.id}: ${note}`)
      return rate === null ? "" : String(rate)
    })
    rows.push([name, email, code, ...rates, notes.join(" ")])
  }
  return { csv: rows.map((r) => r.map(cell).join(",") + "\n").join(""), added: rows.length - 1, said }
}

async function chooseStore(key, wanted) {
  const stores = await list(key, "stores")
  const names = stores.map((s) => `  ${s.id}  ${s.attributes?.name ?? ""}`).join("\n")
  if (wanted) {
    if (stores.some((s) => String(s.id) === wanted)) return wanted
    throw new Error(`The key has no store ${wanted}. It has:\n${names}`)
  }
  if (stores.length === 1) return String(stores[0].id)
  throw new Error(stores.length ? `Choose a store with --store:\n${names}` : "The key has no stores.")
}

export async function main(args, env, log = console.log) {
  const { values } = parseArgs({
    args,
    options: {
      product: { type: "string", multiple: true, default: [] },
      store: { type: "string" },
      out: { type: "string", default: OUT },
    },
  })
  const key = env.LEMONSQUEEZY_API_KEY?.trim()
  if (!key) throw new Error("Set LEMONSQUEEZY_API_KEY to an API key from app.lemonsqueezy.com/settings/api.")
  const products = readProducts(values.product)
  const store = await chooseStore(key, values.store)
  const affiliates = await list(key, "affiliates", { "filter[store_id]": store })
  const orders = products.length ? await list(key, "orders", { "filter[store_id]": store }) : null
  const { csv, added, said } = convert(affiliates, orders, products)

  const show = (title, lines) => lines.length && log(`\n${title}\n${lines.map((l) => `  ${l}`).join("\n")}`)
  if (added) {
    // "wx" keeps a file that may have been corrected by hand. Only its owner can read it: it has emails.
    await writeFile(values.out, csv, { flag: "wx", mode: 0o600 }).catch((err) => {
      throw err.code === "EEXIST" ? new Error(`${values.out} is already there. Move it, or give another --out.`) : err
    })
    log(`Wrote ${added} active affiliate${added === 1 ? "" : "s"} to ${values.out}.`)
  } else log("There are no active affiliates to write.")
  if (said.inactive) log(`Left out ${said.inactive} pending or disabled.`)
  show("With no name. A product's site can show it to visitors, so put one in the file:", said.unnamed)
  show("Left out, with no email:", said.noEmail)
  show(
    "Given a new code, as partnerkit's have at least 4 characters. Their old links won't credit them:",
    said.newCodes,
  )
  show("Check these rates:", said.check)
  show(
    "Limited to some products in Lemon Squeezy. In partnerkit they earn on them all, unless you give a rate of 0:",
    said.limited,
  )
  show("Still unpaid in Lemon Squeezy. partnerkit doesn't take these over, so settle them there:", said.unpaid)
  if (added && !products.length) log("\nNo rates: everyone gets the program's. To work theirs out, add --product.")
  if (added) log("\nCheck the file, then paste it into Import partners in your admin: /admin/import")
}
