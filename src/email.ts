/**
 * The emails the service sends, through Cloudflare Email Service (the EMAIL
 * send_email binding) or the service createProgram's email option names.
 * Transactional only, as plain text with a light HTML copy.
 */

import { programName, joinNames, offeredProducts, program } from "./config"
import { CODE_HELP } from "./codes"
import type { Env } from "./env"
import { esc } from "./html"
import { isSvg, palette } from "./look"

/** A link of the service's own. `label` is what its button says in a branded email. */
export interface Link {
  url: string
  label: string
}

export interface Message {
  to: string
  subject: string
  /** Text is only ever text: some of it is typed by strangers, so a URL in it gets no link or button. */
  paragraphs: (string | Link)[]
  replyTo?: string
}

const FONT = "font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif"

/** The HTML copy. With a look, it has the logo or company name on top, and a button above each link. */
function emailHtml(msg: Message): string {
  const { look, company } = program()
  const { accent, onAccent } = palette(look)
  const html = msg.paragraphs
    .map((p) => {
      if (typeof p === "string") return `<p>${esc(p).replace(/\n/g, "<br>")}</p>`
      const url = esc(p.url)
      if (!look) return `<p><a href="${url}">${url}</a></p>`
      return `<p><a href="${url}" style="display:inline-block;background:${accent};color:${onAccent};padding:10px 18px;font-weight:600;text-decoration:none">${esc(p.label)}</a></p>
<p style="font-size:13px;color:#5c5c68;word-break:break-all">Or open this link: <a href="${url}" style="color:#5c5c68">${url}</a></p>`
    })
    .join("\n")
  if (!look) return `<div style="${FONT};max-width:560px">${html}</div>`
  // Dark on white whatever the scheme: mail apps recolor dark emails, each in its own way.
  const logo = look.emailLogo ?? (look.logo && !isSvg(look.logo) ? look.logo : undefined)
  const top = logo
    ? `<img src="${esc(logo)}" alt="${esc(company)}" height="40" style="display:block;height:40px;width:auto;border:0">`
    : `<strong style="font-size:18px">${esc(company)}</strong>`
  return `<div style="background:#ffffff;color:#18181b;padding:24px;${FONT}"><div style="max-width:560px"><div style="border-bottom:2px solid ${accent};padding-bottom:14px;margin-bottom:20px">${top}</div>
${html}</div></div>`
}

/** Sends one message. Logs and returns false if email isn't configured or the send fails. */
export async function sendEmail(env: Env, msg: Message): Promise<boolean> {
  if (!env.EMAIL || !env.EMAIL_FROM) {
    console.error(`[email] not configured; "${msg.subject}" not sent`)
    return false
  }
  try {
    await env.EMAIL.send({
      to: msg.to,
      from: { email: env.EMAIL_FROM, name: programName() },
      subject: msg.subject,
      text: msg.paragraphs.map((p) => (typeof p === "string" ? p : p.url)).join("\n\n") + "\n",
      html: emailHtml(msg),
      ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
    })
    return true
  } catch (err) {
    const e = err as Error & { code?: string }
    console.error(`[email] "${msg.subject}" failed: ${e.code ?? ""} ${e.message}`)
    return false
  }
}

export function loginLinkEmail(to: string, name: string, link: string): Message {
  return {
    to,
    subject: `Your sign-in link for ${programName()}`,
    paragraphs: [
      `Hi ${name},`,
      "Open this link to sign in to your partner portal. It works once, for the next 15 minutes.",
      { url: link, label: "Sign in" },
      "If you didn't ask for it, ignore this email; nobody can sign in without the link.",
    ],
  }
}

export function welcomeEmail(to: string, name: string, code: string, link: string, replyTo?: string): Message {
  const names = offeredProducts().map(([, p]) => p.name)
  return {
    to,
    subject: `You're in: the ${program().company} partner program`,
    paragraphs: [
      `Hi ${name},`,
      `Your application is approved. Your partner code is ${code.toUpperCase()}, and it works on ${names.length === 2 ? "both " : ""}${joinNames(names)}.`,
      "Sign in to the partner portal for your links, the program terms and, as sales come in, what you've earned. This link works once, within 7 days:",
      { url: link, label: "Open your portal" },
      "After that, ask for a new link at any time from the portal's sign-in page.",
    ],
    replyTo,
  }
}

/** Sent to a new sign-in email; using the link makes the change. */
export function confirmEmailEmail(to: string, name: string, link: string): Message {
  return {
    to,
    subject: "Confirm your new sign-in email",
    paragraphs: [
      `Hi ${name},`,
      `Open this link to make this address the sign-in email of your ${program().company} partner account. It works once, within 24 hours, and signs you in.`,
      { url: link, label: "Confirm this address" },
      "If you didn't ask for this, ignore this email and nothing changes.",
    ],
  }
}

/** Asks a partner whether a site may read their earnings. `host` is the site's, from the config. */
export function connectEmail(to: string, name: string, host: string, link: string): Message {
  const { company } = program()
  return {
    to,
    subject: `${host} asked to show your ${company} earnings`,
    paragraphs: [
      `Hi ${name},`,
      `Someone signed in at ${host} with this email address asked it to show what you've earned as a ${company} partner. If that was you, open this link and approve. It works once, within 24 hours.`,
      { url: link, label: "Review the request" },
      `${host} would be able to read your earnings totals here and nothing else. It can't change your account, and it sees no customer. You can disconnect it at any time on your portal's Account page.`,
      "If you didn't ask for this, ignore this email and nothing is shared.",
    ],
  }
}

/** Tells the partner's contact address (or the admin) of a change: sign-in email, PayPal email, a new feed token. */
export function accountChangedEmail(to: string, name: string, changes: string[], replyTo?: string): Message {
  return {
    to,
    subject: "Your partner account details changed",
    paragraphs: [
      `Hi ${name},`,
      `These details of your ${program().company} partner account were just changed:\n${changes.map((c) => `- ${c}`).join("\n")}`,
      "If you didn't make this change, reply to this email right away, before the next payout.",
    ],
    replyTo,
  }
}

/** Tells a partner that a payout was recorded. `link` is the portal's payouts page, for a partner who can sign in. */
export function payoutEmail(
  to: string,
  name: string,
  payout: { amount: string; paypalRef: string; paypalEmail: string },
  link: string | null,
  replyTo?: string,
): Message {
  return {
    to,
    subject: `${program().company} paid you ${payout.amount}`,
    paragraphs: [
      `Hi ${name},`,
      `We sent you ${payout.amount} through PayPal${payout.paypalEmail ? `, to ${payout.paypalEmail}` : ""}, for your ${program().company} partner commissions. The PayPal reference is ${payout.paypalRef}.`,
      ...(link ? ["Your portal shows the sales it covers:", { url: link, label: "See your payouts" }] : []),
      program().look?.payoutSignOff ?? "Thank you for recommending us.",
    ],
    replyTo,
  }
}

/** The weekly summary to the owner. Each section is a heading line and its list. */
export function summaryEmail(to: string, sections: string[], adminUrl: string | null): Message {
  return {
    to,
    subject: `${programName()}: this week`,
    paragraphs: [
      ...sections,
      ...(adminUrl ? [{ url: adminUrl, label: "Open the admin" }] : []),
      "This summary comes at most once a week, and only when there is something to do. Set weeklySummary: false in the program config to stop it.",
    ],
  }
}

/**
 * A new application, sent to the admin. With `existing`, the email was already on
 * file and nothing was stored, so this email is the only record of the repeat.
 */
export function applicationEmail(
  to: string,
  // typedCode is the code field as typed; requestedCode is the normalized code, or null if it isn't a valid one.
  a: { name: string; email: string; about: string; typedCode: string; requestedCode: string | null },
  adminUrl: string,
  existing?: ExistingApplication,
): Message {
  return {
    to,
    subject: `${existing ? "Repeat partner" : "Partner"} application: ${a.name}`,
    paragraphs: [
      existing
        ? `${a.name} <${a.email}> applied again. That email is already on file (status: ${existing.status}), so nothing was stored; the applicant saw the usual thank-you.`
        : `${a.name} <${a.email}> applied to the partner program.`,
      ...codeNote(a.typedCode, a.requestedCode, existing),
      a.about || "(No notes.)",
      { url: adminUrl, label: "Open the admin" },
    ],
    replyTo: a.email,
  }
}

/** The application already on file, for a repeat. requested_clash comes from REQUESTED_CLASH in partner-data.ts. */
export interface ExistingApplication {
  status: string
  requested_code: string | null
  requested_clash: "taken" | "shared" | null
}

/** The line about the requested code: what was typed and, on a pending repeat, which code approval starts from. */
function codeNote(typed: string, code: string | null, existing?: ExistingApplication): string[] {
  const onFile = existing?.status === "pending" ? existing.requested_code : null
  if (code && onFile === code) return [`Code asked for: ${code.toUpperCase()}, the same as the application on file.`]
  const parts = [
    !typed
      ? ""
      : !code
        ? `Code asked for: "${typed}", which can't be a code (${CODE_HELP}), so it wasn't stored.`
        : existing
          ? `Code asked for: ${code.toUpperCase()} (not stored).`
          : `Code asked for: ${code.toUpperCase()}`,
    existing?.status === "pending" && (typed || onFile)
      ? `The application on file ${
          !onFile
            ? "asks for none, so approval starts from an empty field"
            : existing.requested_clash === "taken"
              ? `asks for ${onFile.toUpperCase()}, which is taken, so approval starts from an empty field`
              : `asks for ${onFile.toUpperCase()}, so approval starts from that`
        }.`
      : "",
  ].filter(Boolean)
  return parts.length ? [parts.join(" ")] : []
}
