/**
 * The emails the service sends, through Cloudflare Email Service (the EMAIL
 * send_email binding) or the service createProgram's email option names. Transactional only, as plain text with a light HTML copy.
 */

import { programName, joinNames, offeredProducts, program } from "./config"
import { CODE_HELP } from "./codes"
import type { Env } from "./env"
import { esc } from "./html"

export interface Message {
  to: string
  subject: string
  /** A paragraph that is a bare URL becomes a link in the HTML copy. */
  paragraphs: string[]
  replyTo?: string
}

/** Sends one message. Logs and returns false if email isn't configured or the send fails. */
export async function sendEmail(env: Env, msg: Message): Promise<boolean> {
  if (!env.EMAIL || !env.EMAIL_FROM) {
    console.error(`[email] not configured; "${msg.subject}" not sent`)
    return false
  }
  const html = msg.paragraphs
    .map((p) =>
      /^https:\/\/\S+$/.test(p)
        ? `<p><a href="${esc(p)}">${esc(p)}</a></p>`
        : `<p>${esc(p).replace(/\n/g, "<br>")}</p>`,
    )
    .join("\n")
  try {
    await env.EMAIL.send({
      to: msg.to,
      from: { email: env.EMAIL_FROM, name: programName() },
      subject: msg.subject,
      text: msg.paragraphs.join("\n\n") + "\n",
      html: `<div style="font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px">${html}</div>`,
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
      link,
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
      link,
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
      link,
      "If you didn't ask for this, ignore this email and nothing changes.",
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
      adminUrl,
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
