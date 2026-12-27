/** Server-rendered pages: escaping, money, and the shared layout. */

import { program, programName } from "./config"
import { lookColors } from "./look"
import { currencyDigits, toUnits } from "./money"

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const formats = new Map<string, Intl.NumberFormat>()

/** Formats minor units in a currency: 1234 usd → "$12.34". */
export function money(cents: number, currency: string): string {
  try {
    const code = currency.toUpperCase()
    let fmt = formats.get(code)
    if (!fmt) {
      const digits = currencyDigits(code)
      fmt = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: code,
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      })
      formats.set(code, fmt)
    }
    return fmt.format(cents / 10 ** currencyDigits(code))
  } catch {
    return esc(`${toUnits(cents, currency)} ${currency.toUpperCase()}`)
  }
}

/** 2250 bps → "22.5", a bare number for form values. */
export const percentNumber = (bps: number) =>
  (bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2, useGrouping: false })
/** 2250 bps → "22.5%". */
export const percent = (bps: number) => `${percentNumber(bps)}%`

export const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "")

const STYLE = `
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
header { border-bottom:1px solid var(--border); }
nav, main { max-width:1100px; margin:0 auto; padding:0 16px; }
nav { display:flex; gap:20px; align-items:center; height:56px; overflow-x:auto; }
nav strong { color:var(--accent); margin-right:auto; white-space:nowrap; }
nav img { height:28px; width:auto; margin-right:-8px; }
nav a { color:var(--muted); text-decoration:none; white-space:nowrap; }
nav a:hover { color:var(--text); }
main { padding-top:24px; padding-bottom:48px; }
h1 { font-size:1.5rem; margin:0 0 16px; }
h2 { font-size:1.1rem; margin:32px 0 12px; }
a { color:var(--accent); }
.table { overflow-x:auto; border:1px solid var(--border); border-radius:8px; }
table { border-collapse:collapse; width:100%; font-size:14px; }
th, td { text-align:left; padding:8px 12px; border-bottom:1px solid var(--border); vertical-align:top; white-space:nowrap; }
th { color:var(--muted); font-weight:500; background:var(--card); }
tr:last-child td { border-bottom:0; }
td.num, th.num { text-align:right; font-variant-numeric:tabular-nums; }
.muted { color:var(--muted); }
.msg { background:var(--card); border:1px solid var(--accent); padding:8px 12px; border-radius:8px; margin-bottom:16px; }
.err { border-color:var(--bad); }
form.inline { display:inline-flex; gap:6px; flex-wrap:wrap; align-items:center; margin:0; }
form.stack { display:grid; gap:8px; max-width:420px; background:var(--card); border:1px solid var(--border); padding:16px; border-radius:8px; }
form.wide { max-width:720px; }
form.wide input, form.wide textarea, form.wide select { display:block; width:100%; margin-top:4px; }
input, textarea, select { background:var(--bg); color:var(--text); border:1px solid var(--border); border-radius:6px; padding:6px 8px; font:inherit; }
button { background:var(--accent); color:var(--on-accent); border:0; border-radius:6px; padding:6px 12px; font:inherit; font-weight:600; cursor:pointer; }
button.secondary { background:transparent; color:var(--muted); border:1px solid var(--border); }
.state-reversed { color:var(--bad); }
.state-payable { color:var(--accent); }
.cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(300px, 1fr)); gap:16px; }
.card { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:16px; }
.card h2 { margin-top:0; }
.copy { display:flex; gap:6px; margin:4px 0 12px; }
.copy input { flex:1; min-width:0; }
.token { font-family:ui-monospace,Menlo,monospace; word-break:break-all; background:var(--bg); padding:8px; border-radius:6px; border:1px solid var(--accent); }
details summary { cursor:pointer; color:var(--muted); }
pre { overflow-x:auto; background:var(--card); border:1px solid var(--border); border-radius:8px; padding:12px; }
.hp { display:none; }
`

/** `csp` adds directives to the Content-Security-Policy. It can't be used with `script`, which sets script-src. */
export function page(
  title: string,
  body: string,
  opts: { nav: [string, string][]; brand: string; script?: string; csp?: string; status?: number; index?: boolean },
): Response {
  const look = program().look
  const logo = look?.logo && new URL(look.logo)
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${opts.index ? "" : `<meta name="robots" content="noindex">`}<title>${esc(title)}</title><style>${lookColors(look)}${STYLE}${look?.css ?? ""}</style></head>
<body><header><nav>${logo ? `<img src="${esc(logo.href)}" alt="">` : ""}<strong>${esc(opts.brand)}</strong>${opts.nav.map(([href, label]) => `<a href="${esc(href)}">${esc(label)}</a>`).join("")}</nav></header>
<main>${body}</main>${opts.script ? `<script src="${esc(opts.script)}" defer></script>` : ""}</body></html>`
  return new Response(html, {
    status: opts.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline';${opts.script ? " script-src 'self';" : ""}${logo ? ` img-src ${logo.origin};` : ""}${opts.csp ?? ""} form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      // "no-referrer" would make browsers send `Origin: null` on form POSTs, which the origin check
      // refuses.
      "Referrer-Policy": "same-origin",
    },
  })
}

/** tabindex lets the keyboard scroll a table wider than the screen. */
export function table(headers: string[], rows: string[][], numeric: number[] = []): string {
  if (rows.length === 0) return `<p class="muted">None.</p>`
  const cls = (i: number) => (numeric.includes(i) ? ' class="num"' : "")
  return `<div class="table" tabindex="0"><table><thead><tr>${headers.map((h, i) => `<th${cls(i)}>${esc(h)}</th>`).join("")}</tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${cls(i)}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
}

/** An error page without nav, with a link back to where to try again. */
export const errorPage = (title: string, message: string, back: { href: string; label: string }, status: number) =>
  page(
    title,
    `<p class="msg err">${esc(message)}</p>
<p><a href="${esc(back.href)}">${esc(back.label)}</a></p>`,
    { nav: [], brand: programName(), status },
  )

export const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { Location: location, ...headers } })

const SHORT_MONTH = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" })

/** A commission's state in words: "payable", "reversed (refund)". */
export const stateText = (state: string, reason: string | null) =>
  state === "reversed" && reason ? `reversed (${reason.replace("_", " ")})` : state

/** "held until 3 Jan", "payable", "reversed (refund)". */
export function stateLabel(c: { state: string; payable_at: string; reversed_reason: string | null }): string {
  if (c.state === "held") {
    const d = new Date(c.payable_at)
    return `held until ${d.getUTCDate()} ${SHORT_MONTH.format(d)}`
  }
  return stateText(c.state, c.reversed_reason)
}

/**
 * The ?msg= / ?err= banner after a redirect. Only shown for same-origin navigation, or a link from
 * elsewhere could put a fake "Recorded $50.00" on the page.
 */
export function banner(req: Request, url: URL): string {
  if (req.headers.get("Sec-Fetch-Site") !== "same-origin") return ""
  const msg = url.searchParams.get("msg")
  const err = url.searchParams.get("err")
  return (msg ? `<p class="msg">${esc(msg)}</p>` : "") + (err ? `<p class="msg err">${esc(err)}</p>` : "")
}

export const back = (path: string, kind: "msg" | "err", text: string) =>
  redirect(`${path}${path.includes("?") ? "&" : "?"}${kind}=${encodeURIComponent(text)}`)
