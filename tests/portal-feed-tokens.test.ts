import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import worker from "../src/service"
import { ORIGIN, count, harness, location, type Harness } from "./helpers/portal-harness"

let h: Harness
let cookie: string
beforeEach(async () => {
  h = harness()
  h.addPartner()
  cookie = await h.signIn()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const get = async (path: string) => {
  const res = await h.call(path, { cookie })
  expect(res.status).toBe(200)
  return res
}
const html = async (path: string) => (await get(path)).text()
const title = (s: string) => `<title>${s} · Example Works Partners</title>`
const live = () => count(h, "SELECT COUNT(*) AS n FROM feed_tokens WHERE revoked_at IS NULL")
const create = (label: string) => h.post("/portal/feed-token", { label }, { cookie })
const flash = (res: Response) => decodeURIComponent(location(res))

describe("token list", () => {
  it("lists live tokens by name with a revoke button, never the token itself", async () => {
    const made = await (await create("Script <1>")).text()
    const token = /id="feed-token" class="token" readonly value="([^"]+)"/.exec(made)![1]
    await create("Dashboard")
    h.db.raw.prepare("UPDATE feed_tokens SET created_at = '2026-02-03T00:00:00.000Z' WHERE label = 'Script <1>'").run()
    h.db.raw
      .prepare(
        "UPDATE feed_tokens SET created_at = '2026-02-05T00:00:00.000Z', last_used_at = '2026-02-06T00:00:00.000Z' WHERE label = 'Dashboard'",
      )
      .run()
    const refs = h.db.raw
      .prepare("SELECT substr(token_hash, 1, 16) AS ref FROM feed_tokens ORDER BY created_at")
      .all() as { ref: string }[]
    const page = await html("/portal/account")
    expect(page).toContain(
      `<tr><td>Script &#60;1&#62;</td><td>2026-02-03</td><td>not used yet</td><td><form method="post" action="/portal/feed-token/revoke"><input type="hidden" name="ref" value="${refs[0]!.ref}"><button class="secondary">Revoke</button></form></td></tr><tr><td>Dashboard</td><td>2026-02-05</td><td>2026-02-06</td>`,
    )
    expect(page).toContain('<div class="table" tabindex="0"><table><thead><tr><th>Token</th>')
    expect(page).toContain(`name="ref" value="${refs[1]!.ref}"`)
    expect(page).not.toContain("No token yet.")
    expect(page).not.toContain(token)
    expect(page).not.toContain("Copy it now")
  })

  it("drops a revoked token from the list", async () => {
    await create("Script <1>")
    await create("Dashboard")
    expect(await html("/portal/account")).toContain("Script")
    const { ref } = h.db.raw
      .prepare("SELECT substr(token_hash, 1, 16) AS ref FROM feed_tokens WHERE label = 'Script <1>'")
      .get() as { ref: string }
    await h.post("/portal/feed-token/revoke", { ref }, { cookie })
    expect(await html("/portal/account")).not.toContain("Script")
  })
})

describe("creating a token", () => {
  it("shows the new token by name on the account page", async () => {
    const res = await create("  My   dashboard ")
    expect(res.status).toBe(200)
    const page = await res.text()
    expect(page).toContain(title("Account"))
    expect(page).toContain("Your new feed token, My dashboard. Copy it now")
    expect(page).toMatch(/<input id="feed-token"[^>]* aria-label="Your new feed token">/)
    // No status banner above it.
    expect(page).toContain("<main>\n<h1>Account</h1>")
    expect(page).toContain("<tr><td>My dashboard</td>")
    expect(h.db.raw.prepare("SELECT label, revoked_at FROM feed_tokens").all()).toEqual([
      { label: "My dashboard", revoked_at: null },
    ])
  })

  it("makes a second token under a different name", async () => {
    await create("Script")
    expect((await create("Dashboard")).status).toBe(200)
    expect(live()).toBe(2)
  })

  it("makes no second token under a live token's name", async () => {
    await create("Script")
    const again = await create(" Script ")
    expect(again.status).toBe(303)
    expect(flash(again)).toBe(
      '/portal/account?err=A token called "Script" already exists, so no new one was created. Revoke it first, or pick another name.',
    )
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(1)
  })

  it("lets a name be reused once its token is revoked", async () => {
    await create("Script")
    const { ref } = h.db.raw.prepare("SELECT substr(token_hash, 1, 16) AS ref FROM feed_tokens").get() as {
      ref: string
    }
    await h.post("/portal/feed-token/revoke", { ref }, { cookie })
    expect((await create("Script")).status).toBe(200)
    expect(live()).toBe(1)
  })

  it("lets two partners use the same name", async () => {
    await create("Script")
    h.addPartner({ email: "other@example.com", code: "other" })
    const other = await h.signIn("other@example.com")
    expect((await h.post("/portal/feed-token", { label: "Script" }, { cookie: other })).status).toBe(200)
    expect(live()).toBe(2)
  })

  it("refuses a name that is empty, over 40 characters or has hidden characters", async () => {
    for (const label of ["", "   ", "x".repeat(41), "a\u0000b", "a\u0085b", "Zapier\u200b", "a\u202eb", "a\u00adb"]) {
      const res = await create(label)
      expect(res.status, JSON.stringify(label)).toBe(303)
      expect(flash(res)).toBe("/portal/account?err=Give the token a name, up to 40 characters.")
    }
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(0)
  })

  it("accepts a 40-character name", async () => {
    expect((await create("x".repeat(40))).status).toBe(200)
  })

  it("stores a line break in the name as a space", async () => {
    expect((await create("two\nlines")).status).toBe(200)
    expect(h.db.raw.prepare("SELECT label FROM feed_tokens WHERE label LIKE 'two%'").get()).toEqual({
      label: "two lines",
    })
  })

  it("allows ten live tokens, not counting revoked ones", async () => {
    for (let i = 1; i <= 10; i++) expect((await create(`t${i}`)).status).toBe(200)
    const over = await create("t11")
    expect(over.status).toBe(303)
    expect(flash(over)).toBe("/portal/account?err=You have 10 live tokens, which is the limit. Revoke one first.")
    expect(live()).toBe(10)
    const { ref } = h.db.raw
      .prepare("SELECT substr(token_hash, 1, 16) AS ref FROM feed_tokens WHERE label = 't3'")
      .get() as { ref: string }
    await h.post("/portal/feed-token/revoke", { ref }, { cookie })
    expect((await create("t11")).status).toBe(200)
    expect(live()).toBe(10)
  })

  it("caps new tokens at twenty per partner per rolling day", async () => {
    const revokeAll = () => h.db.raw.prepare("UPDATE feed_tokens SET revoked_at = 'x' WHERE revoked_at IS NULL").run()
    for (let i = 1; i <= 20; i++) {
      expect((await create(`t${i}`)).status, `t${i}`).toBe(200)
      revokeAll()
    }
    const sent = h.email.sent.length
    const over = await create("t21")
    expect(over.status).toBe(303)
    expect(flash(over)).toBe("/portal/account?err=That's too many new tokens for one day. Try again tomorrow.")
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(20)
    // No token, so no notice.
    expect(h.email.sent).toHaveLength(sent)
    // Another partner has their own allowance.
    h.addPartner({ email: "other@example.com", code: "other" })
    expect(
      (await h.post("/portal/feed-token", { label: "t" }, { cookie: await h.signIn("other@example.com") })).status,
    ).toBe(200)
    // One of the twenty is now over a day old.
    h.db.raw
      .prepare("UPDATE feed_tokens SET created_at = ? WHERE label = 't1'")
      .run(new Date(Date.now() - 86_400_001).toISOString())
    expect((await create("t21")).status).toBe(200)
    expect((await create("t22")).status).toBe(303)
  })

  it("makes no token when its notice email can't be sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const send = h.email.send
    h.email.send = async () => {
      throw new Error("mail is down")
    }
    const res = await create("Script")
    expect(res.status).toBe(303)
    expect(flash(res)).toBe(
      "/portal/account?err=The token wasn't created because the notification email couldn't be sent. Try again later.",
    )
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(0)
    // The same holds when no email binding is configured.
    const { EMAIL: _, ...without } = h.env
    const env = h.env
    h.env = without
    expect((await create("Script")).status).toBe(303)
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(0)
    h.env = env
    h.email.send = send
    expect((await create("Script")).status).toBe(200)
  })

  it("surfaces a database failure instead of reporting a taken name", async () => {
    const real = h.env.DB!
    h.env = {
      ...h.env,
      DB: {
        ...real,
        prepare: (sql) =>
          sql.startsWith("INSERT INTO feed_tokens")
            ? (() => {
                throw new Error("D1 is down")
              })()
            : real.prepare(sql),
      },
    }
    await expect(
      worker.fetch(
        new Request(`${ORIGIN}/portal/feed-token`, {
          method: "POST",
          body: "label=x",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN, Cookie: cookie },
        }),
        h.env,
        { waitUntil() {} },
      ),
    ).rejects.toThrow("D1 is down")
  })
})

describe("losing access mid-request", () => {
  // A sign-in email change ends the sessions and revokes the tokens together, so a
  // request admitted before it must not leave a live token behind.
  it("makes no token if the session ends after the request is admitted", async () => {
    await create("Old")
    const real = h.env.DB!
    const endAccess = () => {
      h.db.raw.prepare("DELETE FROM sessions").run()
      h.db.raw.prepare("UPDATE feed_tokens SET revoked_at = 'x' WHERE revoked_at IS NULL").run()
    }
    h.env = {
      ...h.env,
      DB: {
        ...real,
        prepare: (sql) => {
          if (sql.startsWith("INSERT INTO feed_tokens")) endAccess()
          return real.prepare(sql)
        },
      },
    }
    const sent = h.email.sent.length
    const res = await create("Left behind")
    expect(res.status).toBe(403)
    expect(await res.text()).toBe("Forbidden")
    expect(live()).toBe(0)
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(1)
    expect(h.email.sent).toHaveLength(sent)
  })

  it("makes no token if the partner is disabled or the session expires meanwhile", async () => {
    const real = h.env.DB!
    const during = (change: string) => {
      h.env = {
        ...h.env,
        DB: {
          ...real,
          prepare: (sql) => {
            if (sql.startsWith("INSERT INTO feed_tokens")) h.db.raw.prepare(change).run()
            return real.prepare(sql)
          },
        },
      }
    }
    during("UPDATE partners SET status = 'disabled'")
    expect((await create("a")).status).toBe(403)
    h.db.raw.prepare("UPDATE partners SET status = 'active'").run()
    during("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'")
    expect((await create("b")).status).toBe(403)
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(0)
  })

  it("makes no token on another partner's live session", async () => {
    // The insert checks that the session belongs to the token's partner.
    h.addPartner({ email: "other@example.com", code: "other" })
    await h.signIn("other@example.com")
    const real = h.env.DB!
    h.env = {
      ...h.env,
      DB: {
        ...real,
        prepare: (sql) => {
          if (sql.startsWith("INSERT INTO feed_tokens"))
            h.db.raw.prepare("DELETE FROM sessions WHERE partner_id = 1").run()
          return real.prepare(sql)
        },
      },
    }
    expect((await create("a")).status).toBe(403)
    expect(count(h, "SELECT COUNT(*) AS n FROM feed_tokens")).toBe(0)
  })
})

describe("revoking a token", () => {
  it("revokes only the named token", async () => {
    await create("Script")
    await create("Dashboard")
    const { ref } = h.db.raw
      .prepare("SELECT substr(token_hash, 1, 16) AS ref FROM feed_tokens WHERE label = 'Script'")
      .get() as { ref: string }
    const res = await h.post("/portal/feed-token/revoke", { ref }, { cookie })
    expect(res.status).toBe(303)
    expect(flash(res)).toBe("/portal/account?msg=Token revoked. Whatever was using it can no longer read the feed.")
    expect(h.db.raw.prepare("SELECT label FROM feed_tokens WHERE revoked_at IS NULL").all()).toEqual([
      { label: "Dashboard" },
    ])
  })

  it("reports a repeated or unknown ref as already revoked", async () => {
    await create("Script")
    await create("Dashboard")
    const { ref } = h.db.raw
      .prepare("SELECT substr(token_hash, 1, 16) AS ref FROM feed_tokens WHERE label = 'Script'")
      .get() as { ref: string }
    await h.post("/portal/feed-token/revoke", { ref }, { cookie })
    for (const again of [ref, "", "0123456789abcdef", "%", "0123456789ABCDEF", `${ref}0`]) {
      const r = await h.post("/portal/feed-token/revoke", { ref: again }, { cookie })
      expect(flash(r), again).toBe("/portal/account?err=That token was already revoked.")
    }
    expect(live()).toBe(1)
  })

  it("doesn't revoke another partner's token", async () => {
    await create("Script")
    const { ref } = h.db.raw.prepare("SELECT substr(token_hash, 1, 16) AS ref FROM feed_tokens").get() as {
      ref: string
    }
    h.addPartner({ email: "other@example.com", code: "other" })
    const other = await h.signIn("other@example.com")
    const res = await h.post("/portal/feed-token/revoke", { ref }, { cookie: other })
    expect(flash(res)).toBe("/portal/account?err=That token was already revoked.")
    expect(live()).toBe(1)
  })
})
