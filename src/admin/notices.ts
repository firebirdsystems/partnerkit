/** The admin's Email partners pages: write a notice, preview it, send it and see how it went. */

import { EMAIL_GROUP, emailsPerRun } from "../email-run"
import { program, programName } from "../config"
import { canSend } from "../email"
import type { Env, ExecutionContext } from "../env"
import { back, day, esc, table } from "../html"
import {
  type Audience,
  NOTICE_BODY_MAX,
  NOTICE_SUBJECT_MAX,
  audienceSize,
  createNotice,
  failCutOff,
  isHeld,
  noticeEmail,
  retryFailed,
  sendNotice,
  stopNotice,
} from "../notices"
import { randomLetters } from "../tokens"
import { render } from "./layout"
import type { Field } from "./partner-actions"

const NOTICE_ID = /^[a-z0-9]{20}$/
export const NOTICE_PATH = /^\/admin\/email\/([a-z0-9]{20})$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

interface Draft {
  subject: string
  body: string
  audience: Audience
}

const partners = (n: number) => `${n} partner${n === 1 ? "" : "s"}`

/** In the draft about new terms, for the owner to replace. */
const FILL_IN = "(say what changed, and from when)"

function termsDraft(origin: string): Draft {
  const { agreement, company } = program()
  return {
    subject: `Changes to the ${company} partner terms`,
    body: `We've updated our partner terms. What changed:

- ${FILL_IN}

Read the new terms:
${agreement!.url}

Then sign in to your portal to accept them:
${origin}/portal`,
    audience: "unaccepted",
  }
}

function composeForm(draft: Draft, error = ""): string {
  const { agreement } = program()
  const option = (value: Audience, label: string) =>
    `<option value="${value}"${draft.audience === value ? " selected" : ""}>${esc(label)}</option>`
  return `${error ? `<p class="msg err">${esc(error)}</p>` : ""}
<form class="stack wide" method="post" action="/admin/email">
  <label>To <select name="audience">${option("active", "Every active partner")}${agreement ? option("unaccepted", `Active partners who haven't accepted the current terms (${agreement.version})`) : ""}</select></label>
  <label>Subject <input name="subject" value="${esc(draft.subject)}" required maxlength="${NOTICE_SUBJECT_MAX}"></label>
  <label>Message <textarea name="body" rows="12" required maxlength="${NOTICE_BODY_MAX}">
${esc(draft.body)}</textarea></label>
  <span class="muted">Starts with "Hi" and their name. Leave a blank line between paragraphs. An https address on a line of its own becomes a link.</span>
  <button>Preview</button>
</form>`
}

export async function noticesPage(env: Env, origin: string, query: URLSearchParams, flash: string): Promise<Response> {
  const { agreement } = program()
  const { results } = await env
    .DB!.prepare(
      `SELECT n.id, n.subject, n.created_at, n.created_by, COUNT(r.partner_id) AS total, COALESCE(SUM(r.state = 'sent'), 0) AS sent
       FROM notices n LEFT JOIN notice_recipients r ON r.notice_id = n.id
       GROUP BY n.id ORDER BY n.created_at DESC, n.id LIMIT 100`,
    )
    .all<{ id: string; subject: string; created_at: string; created_by: string; total: number; sent: number }>()
  const draft: Draft =
    agreement && query.get("about") === "terms" ? termsDraft(origin) : { subject: "", body: "", audience: "active" }
  return render(
    "Email partners",
    `${flash}
<h1>Email partners</h1>
<p class="muted">For news partners need, such as a change of terms. Each partner gets their own email, and replies go to ${env.ADMIN_EMAIL ? esc(env.ADMIN_EMAIL) : "the address it is sent from"}.
There is no unsubscribe link, so don't use it for promotions.${agreement ? ` <a href="/admin/email?about=terms">Start from a notice about new terms</a>.` : ""}</p>
${canSend(env) ? composeForm(draft) : `<p class="msg err">Email isn't set up, so nothing can be sent. Set EMAIL and EMAIL_FROM.</p>`}
<h2>Sent</h2>
${table(
  ["Date", "Subject", "Sent", "By"],
  results.map((n) => [
    esc(day(n.created_at)),
    `<a href="/admin/email/${n.id}">${esc(n.subject)}</a>`,
    `${n.sent} of ${n.total}`,
    esc(n.created_by),
  ]),
  [2],
)}`,
  )
}

/** Sends to the next recipients before answering, and carries on if the admin closes the page meanwhile. */
async function sendNext(env: Env, ctx: ExecutionContext, id: string, done: string): Promise<Response> {
  const run = sendNotice(env, id)
  // A failure is thrown to the request below.
  ctx.waitUntil(run.catch(() => {}))
  const here = `/admin/email/${id}`
  return (await run)
    ? back(here, "msg", done)
    : back(
        here,
        "err",
        "No more can be sent for now, so the rest are waiting. The daily run tries again. The Worker's logs give the email service's reason.",
      )
}

/** What is wrong with a draft, or null. */
function draftProblem({ subject, body }: Draft): string | null {
  if (!subject || subject.length > NOTICE_SUBJECT_MAX || CONTROL.test(subject))
    return `Give it a subject: one line, up to ${NOTICE_SUBJECT_MAX} characters.`
  if (!body || body.length > NOTICE_BODY_MAX) return `Write a message of up to ${NOTICE_BODY_MAX} characters.`
  if (body.includes(FILL_IN)) return `Replace "${FILL_IN}" with what changed.`
  return null
}

/** The form's Preview, the preview's Edit, and its Send. */
export async function noticeAction(env: Env, ctx: ExecutionContext, admin: string, field: Field): Promise<Response> {
  if (!canSend(env)) return back("/admin/email", "err", "Email isn't set up, so nothing was sent.")
  const { agreement } = program()
  const step = field("step")
  const draft: Draft = {
    subject: field("subject"),
    body: field("body").replace(/\r\n?/g, "\n"),
    audience: field("audience") === "unaccepted" && agreement ? "unaccepted" : "active",
  }
  const edit = (error = "") => render("Email partners", `<h1>Email partners</h1>\n${composeForm(draft, error)}`)
  if (step === "edit") return edit()
  // "unaccepted" with no agreement in the config any more: don't send it to everyone instead.
  if (field("audience") !== draft.audience) return edit("Choose who to send this to.")
  const problem = draftProblem(draft)
  if (problem) return edit(problem)

  const version = draft.audience === "unaccepted" ? agreement!.version : ""
  const id = field("id")
  if (step === "send" && NOTICE_ID.test(id)) {
    // A new version could send this to far more partners than the preview said.
    if (field("version") !== version)
      return edit(
        "The terms changed after the preview, so nothing was sent. Check who this goes to, and preview it again.",
      )
    await createNotice(env, { id, ...draft, admin })
    return sendNext(env, ctx, id, "Sending. This page shows who has been emailed.")
  }

  const n = await audienceSize(env, draft.audience)
  if (n === 0) return edit("No partner matches, so there is no one to send this to.")
  return previewPage(env, draft, version, n)
}

function previewPage(env: Env, draft: Draft, version: string, n: number): Response {
  const { paragraphs } = noticeEmail("", "Sarah", draft.subject, draft.body)
  const message = paragraphs.map((p) =>
    typeof p === "string"
      ? `<p>${esc(p).replace(/\n/g, "<br>")}</p>`
      : `<p><a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${esc(p.url)}</a></p>`,
  )
  const hidden = (fields: Record<string, string>) =>
    Object.entries(fields)
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`)
      .join("")
  const kept = { ...draft, version }
  return render(
    "Preview",
    `<h1>Preview</h1>
<p>To ${partners(n)}, each by name, from ${esc(programName())} (${esc(env.EMAIL_FROM)}). Nothing has been sent yet.</p>
<div class="card"><h2>${esc(draft.subject)}</h2>
${message.join("\n")}</div>
<div style="margin-top:16px"><form class="inline" method="post" action="/admin/email">${hidden({ ...kept, id: randomLetters(20), step: "send" })}<button>Send to ${partners(n)}</button></form>
<form class="inline" method="post" action="/admin/email">${hidden({ ...kept, step: "edit" })}<button class="secondary">Edit</button></form></div>`,
  )
}

const heldText = (version: string) =>
  `This is for partners who haven't accepted version ${version} of the terms, which isn't the current one. No more go out unless it is again.`

export async function noticePage(env: Env, flash: string, id: string): Promise<Response> {
  const db = env.DB!
  // First, or a run cut off in its last group would leave the page with no button.
  await failCutOff(db).run()
  const [n, { results: counts }, { results: failed }] = await Promise.all([
    db
      .prepare("SELECT subject, body, unaccepted_version, created_at, created_by FROM notices WHERE id = ?")
      .bind(id)
      .first<{
        subject: string
        body: string
        unaccepted_version: string | null
        created_at: string
        created_by: string
      }>(),
    db
      .prepare("SELECT state, COUNT(*) AS n FROM notice_recipients WHERE notice_id = ? GROUP BY state")
      .bind(id)
      .all<{ state: string; n: number }>(),
    db
      .prepare(
        `SELECT p.id, p.name, p.email FROM notice_recipients r JOIN partners p ON p.id = r.partner_id
         WHERE r.notice_id = ? AND r.state = 'failed' ORDER BY p.name COLLATE NOCASE LIMIT 200`,
      )
      .bind(id)
      .all<{ id: number; name: string; email: string }>(),
  ])
  if (!n) return new Response("Not found", { status: 404 })
  const count = (state: string) => counts.find((c) => c.state === state)?.n ?? 0
  const held = isHeld(n.unaccepted_version)
  const button = (step: string, label: string) =>
    `<form class="inline" method="post" action="/admin/email/${id}"><input type="hidden" name="step" value="${step}"><button class="secondary">${label}</button></form>`
  return render(
    n.subject,
    `${flash}
<h1>${esc(n.subject)}</h1>
<p class="muted">Written by ${esc(n.created_by)}, ${esc(day(n.created_at))}</p>
${table(["Sent", "Sending now", "Still to send", "Failed", "Skipped"], [["sent", "sending", "waiting", "failed", "skipped"].map((state) => String(count(state)))], [0, 1, 2, 3])}
${held && (count("waiting") || failed.length) ? `<p>${esc(heldText(n.unaccepted_version!))}</p>` : ""}
${count("waiting") && !held ? `<p>Up to ${emailsPerRun()} go at a time. The daily run sends the next ones (every other day while emails about payouts are waiting too), oldest notice first, or send them now.</p>` : ""}
${count("waiting") ? `<div>${held ? "" : button("more", "Send the next ones")} ${button("stop", "Stop sending")}</div>` : ""}
${
  failed.length
    ? `<h2>Failed</h2>
<p>These were refused, or the run was cut off as they went out, so a few may have arrived. Check the addresses, then try again.</p>
${held ? "" : `<div>${button("retry", "Try these again")}</div>`}
${table(
  ["Partner", "Email"],
  failed.map((p) => [`<a href="/admin/partners/${p.id}">${esc(p.name)}</a>`, esc(p.email)]),
)}`
    : ""
}
<p class="muted">Sent means the email service accepted it. It doesn't show whether a partner read it. Partners are skipped if they are disabled or accept the terms before their turn, or if you stop it.</p>
<div class="card"><p>${esc(n.body).replace(/\n/g, "<br>")}</p></div>`,
  )
}

/** Stops the notice, or sends to its next recipients, after putting the failed ones back in line if asked. */
export async function continueNotice(env: Env, ctx: ExecutionContext, id: string, step: string): Promise<Response> {
  const here = `/admin/email/${id}`
  if (step === "stop") {
    await stopNotice(env, id)
    return back(here, "msg", `Stopped. Up to ${EMAIL_GROUP} already on their way may still arrive.`)
  }
  if (!canSend(env)) return back(here, "err", "Email isn't set up, so nothing was sent.")
  const notice = await env
    .DB!.prepare("SELECT unaccepted_version AS version FROM notices WHERE id = ?")
    .bind(id)
    .first<{ version: string | null }>()
  if (notice && isHeld(notice.version)) return back(here, "err", heldText(notice.version!))
  if (step === "retry" && !(await retryFailed(env, id)))
    return back(here, "err", "Some of these are being sent right now. Try again in 15 minutes.")
  return sendNext(env, ctx, id, "Done. The counts below are up to date.")
}
