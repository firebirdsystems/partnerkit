import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_CAMPAIGNS, MAX_CAMPAIGNS_EVER } from "../src/campaigns"
import { recordSale } from "../src/commissions"
import { configure, program } from "../src/config"
import { lookupPartner } from "../src/lookup"
import { startTest } from "../src/test-referral"
import { sale } from "./helpers/commissions-harness"
import { insertCommission } from "./helpers/fixtures"
import { harness, location, type Harness } from "./helpers/portal-harness"
import { raceBefore } from "./helpers/portal-race"

const EXAMPLE = program()

let h: Harness
let id: number
let cookie: string
beforeEach(async () => {
  h = harness()
  id = h.addPartner()
  cookie = await h.signIn()
})
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
})

const make = (name: string, ending = "") => h.post("/portal/campaigns", { name, ending }, { cookie })
const html = async (path = "/portal/campaigns") => {
  const res = await h.call(path, { cookie, headers: { "Sec-Fetch-Site": "same-origin" } })
  expect(res.status).toBe(200)
  return res.text()
}
const codes = () =>
  h.db.raw.prepare("SELECT code, campaign, disabled_at FROM codes ORDER BY created_at, code").all() as {
    code: string
    campaign: string | null
    disabled_at: string | null
  }[]
const campaigns = () => codes().filter((c) => c.campaign !== null)
const addCampaign = (code: string, name: string, over: { partner?: number; archived?: boolean } = {}) =>
  h.db.raw
    .prepare("INSERT INTO codes (code, partner_id, created_at, campaign, disabled_at) VALUES (?, ?, ?, ?, ?)")
    .run(code, over.partner ?? id, "2026-01-01T00:00:00.000Z", name, over.archived ? "2026-02-01T00:00:00.000Z" : null)
/** Gives the partner a main code of `length` characters in place of "sarah". */
function mainCodeOf(length: number): string {
  const main = "m".repeat(length)
  h.db.raw.prepare("UPDATE codes SET code = ? WHERE code = 'sarah'").run(main)
  return main
}

describe("making a campaign", () => {
  it("gives it a code of the partner's main code, a hyphen and the ending", async () => {
    const res = await make("Spring newsletter", "Spring")
    expect(location(res)).toBe("/portal/campaigns?msg=Made. Its code is sarah-spring, and its links are below.")
    expect(codes()).toEqual([
      { code: "sarah", campaign: null, disabled_at: null },
      { code: "sarah-spring", campaign: "Spring newsletter", disabled_at: null },
    ])
  })

  it("works at once: the code names the partner, and a sale by it is theirs", async () => {
    await make("Spring newsletter", "spring")
    expect(await lookupPartner(h.env, "SARAH-SPRING")).toEqual({ code: "sarah-spring", name: "Sarah" })
    expect(await recordSale(h.env, sale({ code: "sarah-spring" }))).toBe("recorded")
    expect(h.db.raw.prepare("SELECT partner_id, code FROM commissions").all()).toEqual([
      { partner_id: id, code: "sarah-spring" },
    ])
  })

  it("makes a random code when no ending is given", async () => {
    const res = await make("Podcast")
    const [made] = campaigns()
    expect(made.code).toMatch(/^campaign-[a-hjkmnp-z2-9]{10}$/)
    expect(location(res)).toBe(`/portal/campaigns?msg=Made. Its code is ${made.code}, and its links are below.`)
  })

  it("tidies the name's spaces, and takes one of 60 characters", async () => {
    await make("  Spring \t  news  ", "a")
    await make("x".repeat(60), "b")
    expect(campaigns().map((c) => c.campaign)).toEqual(["Spring news", "x".repeat(60)])
  })

  it("refuses a name that is empty, too long or has a hidden character", async () => {
    for (const name of ["", "   ", "x".repeat(61), "\u200d", "\u200d \u200d"]) {
      expect(location(await make(name, "spring")), JSON.stringify(name)).toBe(
        "/portal/campaigns?err=Give the campaign a name, up to 60 characters.",
      )
    }
    for (const name of ["Spring\u200bnews", "Spring\u0007", "\u202eSpring"]) {
      expect(location(await make(name, "spring")), JSON.stringify(name)).toBe(
        "/portal/campaigns?err=That name has a hidden character in it, perhaps from where it was copied. Type it in instead.",
      )
    }
    expect(campaigns()).toEqual([])
  })

  it("takes emoji and scripts that are written with joiners", async () => {
    const names = ["\u{1f469}\u200d\u{1f4bb} Dev blog", "\u0646\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"]
    // England's flag, spelled with tags.
    names.push("\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f} fans")
    for (const [i, name] of names.entries()) expect(location(await make(name, `n${i}`))).toContain("msg=Made.")
    expect(campaigns().map((c) => c.campaign)).toEqual(names)
  })

  it("refuses an ending with anything but letters, digits, - and _", async () => {
    for (const ending of ["spring news", "spring!", "é", "a/b"]) {
      expect(location(await make("Spring", ending)), ending).toBe(
        "/portal/campaigns?err=The ending can have letters, digits, - and _.",
      )
    }
    expect(location(await make("Spring", "a-b_9"))).toContain("Its code is sarah-a-b_9,")
  })

  it("takes an ending that makes the code exactly 64 characters, and not 65", async () => {
    const main = mainCodeOf(61)
    expect(location(await make("Too long", "abc"))).toBe(
      `/portal/campaigns?err=The ending can be up to 2 characters, after ${main}-. Shorten it, or leave it blank for a random code.`,
    )
    expect(location(await make("Fits", "ab"))).toContain(`Its code is ${main}-ab,`)
    expect(campaigns().map((c) => c.code.length)).toEqual([64])
  })

  it("says character, not characters, when one is left", async () => {
    const main = mainCodeOf(62)
    expect(location(await make("Too long", "ab"))).toBe(
      `/portal/campaigns?err=The ending can be up to 1 character, after ${main}-. Shorten it, or leave it blank for a random code.`,
    )
    expect(location(await make("Fits", "a"))).toContain(`Its code is ${main}-a,`)
  })

  it("gives a main code of 63 or 64 characters a random code, and never cuts it short", async () => {
    for (const length of [63, 64]) {
      h.db.raw.prepare("DELETE FROM codes WHERE campaign IS NOT NULL").run()
      h.db.raw.prepare("UPDATE codes SET code = 'sarah'").run()
      mainCodeOf(length)
      expect(location(await make("Spring", "a")), String(length)).toBe(
        "/portal/campaigns?err=Your code is too long to add an ending to. Leave the ending blank, and the campaign gets a random code.",
      )
      expect(campaigns()).toEqual([])
      expect(location(await make("Spring")), String(length)).toContain("Made. Its code is campaign-")
      expect(campaigns()[0].code).toMatch(/^campaign-[a-z2-9]{10}$/)
    }
  })

  it("refuses a code shaped like a test referral's, whether or not a test has had it", async () => {
    h.db.raw.prepare("UPDATE codes SET code = 'test' WHERE code = 'sarah'").run()
    const refused =
      "/portal/campaigns?err=Codes like test-ab12cd34ef are kept for test referrals. Choose another ending."
    expect(location(await make("Spring", "ab12cd34ef"))).toBe(refused)
    const used = await startTest(h.env, "harbor")
    expect(location(await make("Spring", used.slice(5)))).toBe(
      `/portal/campaigns?err=Codes like ${used} are kept for test referrals. Choose another ending.`,
    )
    expect(campaigns()).toEqual([])
    // Only that shape: one character more or fewer is an ordinary code.
    expect(location(await make("Longer", "ab12cd34ef0"))).toContain("Its code is test-ab12cd34ef0,")
    expect(location(await make("Shorter", "ab12cd34e"))).toContain("Its code is test-ab12cd34e,")
  })

  it("refuses a code that exists, whoever has it", async () => {
    h.addPartner({ email: "jane@example.com", code: "sarah-jane" })
    expect(location(await make("Jane", "jane"))).toBe(
      "/portal/campaigns?err=The code sarah-jane is taken. Choose another ending.",
    )
    addCampaign("sarah-mine", "Mine")
    expect(location(await make("Another", "mine"))).toBe(
      "/portal/campaigns?err=The code sarah-mine is taken. Choose another ending.",
    )
    expect(campaigns().map((c) => c.code)).toEqual(["sarah-mine"])
  })

  it("refuses a name the partner has already used, however it is cased", async () => {
    await make("Spring Newsletter", "one")
    expect(location(await make("spring newsletter", "two"))).toBe(
      '/portal/campaigns?err=You already have a campaign called "spring newsletter". Pick another name.',
    )
    addCampaign("sarah-old", "Autumn", { archived: true })
    expect(location(await make("Autumn", "three"))).toBe(
      '/portal/campaigns?err=You already have a campaign called "Autumn", which is archived. Restore it, or pick another name.',
    )
    expect(campaigns().map((c) => c.code)).toEqual(["sarah-old", "sarah-one"])
  })

  it("lets two partners use the same name", async () => {
    const jane = h.addPartner({ email: "jane@example.com", code: "jane" })
    addCampaign("jane-spring", "Spring", { partner: jane })
    expect(location(await make("Spring", "spring"))).toContain("Made.")
  })

  it(`stops at ${MAX_CAMPAIGNS} at once, until one is archived`, async () => {
    for (let n = 0; n < MAX_CAMPAIGNS - 1; n++) addCampaign(`sarah-c${n}`, `Campaign ${n}`)
    expect(location(await make("The last", "last"))).toContain("Made.")
    const full = `/portal/campaigns?err=You have ${MAX_CAMPAIGNS} campaigns, which is the limit. Archive one first.`
    expect(location(await make("One more", "more"))).toBe(full)
    expect(location(await make("One more"))).toBe(full)
    await h.post("/portal/campaigns/archive", { code: "sarah-c0" }, { cookie })
    expect(location(await make("One more", "more"))).toContain("Made.")
  })

  it("doesn't count another partner's campaigns towards the limit", async () => {
    const jane = h.addPartner({ email: "jane@example.com", code: "jane" })
    for (let n = 0; n < MAX_CAMPAIGNS; n++) addCampaign(`jane-c${n}`, `Campaign ${n}`, { partner: jane })
    expect(location(await make("Mine", "mine"))).toContain("Made.")
  })

  it(`stops for good at ${MAX_CAMPAIGNS_EVER} campaigns, archived ones included`, async () => {
    for (let n = 0; n < MAX_CAMPAIGNS_EVER - 1; n++) addCampaign(`sarah-c${n}`, `Campaign ${n}`, { archived: true })
    expect(location(await make("The last", "last"))).toContain("Made.")
    expect(location(await make("One more", "more"))).toBe(
      `/portal/campaigns?err=You have made ${MAX_CAMPAIGNS_EVER} campaigns, which is the most an account can hold. Restore an archived one to use it again.`,
    )
  })

  it("needs a live main code, and doesn't build on a retired one", async () => {
    h.db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE code = 'sarah'").run()
    expect(location(await make("Spring", "spring"))).toBe(
      "/portal/campaigns?err=Your account has no live code. Reply to your welcome email and we'll sort it out.",
    )
    h.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, 'y')").run(id)
    expect(location(await make("Spring", "spring"))).toContain("Its code is sarah2-spring,")
  })

  it("doesn't take a campaign for the main code", async () => {
    // The only live code is a campaign's.
    h.db.raw.prepare("UPDATE codes SET campaign = 'Old' WHERE code = 'sarah'").run()
    expect(location(await make("Spring", "spring"))).toContain("Your account has no live code.")
  })

  it("makes nothing if the main code changes while it is being made", async () => {
    const raced = raceBefore(h, "INSERT INTO codes", () => {
      h.db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE code = 'sarah'").run()
      h.db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES ('sarah2', ?, 'y')").run(id)
    })
    expect(location(await make("Spring", "spring"))).toBe(
      "/portal/campaigns?err=Your code changed just now. Open this page again and try once more.",
    )
    expect(raced()).toBe(true)
    expect(campaigns()).toEqual([])
  })

  it("makes nothing once the session has ended, even mid-request", async () => {
    expect((await h.post("/portal/campaigns", { name: "Spring", ending: "spring" })).status).toBe(403)
    const raced = raceBefore(h, "INSERT INTO codes", () => h.db.raw.prepare("DELETE FROM sessions").run())
    expect((await make("Spring", "spring")).status).toBe(403)
    expect(raced()).toBe(true)
    expect(campaigns()).toEqual([])
  })

  it("makes nothing for a partner disabled mid-request", async () => {
    raceBefore(h, "INSERT INTO codes", () => h.db.raw.prepare("UPDATE partners SET status = 'disabled'").run())
    expect((await make("Spring", "spring")).status).toBe(403)
    expect(campaigns()).toEqual([])
  })

  it("is refused from another site's form", async () => {
    const res = await h.post("/portal/campaigns", { name: "Spring" }, { cookie, origin: "https://evil.example" })
    expect(res.status).toBe(403)
    expect(campaigns()).toEqual([])
  })

  it("refuses an ending that runs into another partner's longer code", async () => {
    const jones = h.addPartner({ email: "jones@example.com", code: "sarah-jones" })
    for (const ending of ["jones-spring", "jones-", "jones-a-b"])
      expect(location(await make("Theirs", ending))).toBe(
        "/portal/campaigns?err=Codes that start sarah-jones- are another partner's. Choose another ending.",
      )
    // One they have replaced still credits them.
    h.db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE partner_id = ?").run(jones)
    expect(location(await make("Theirs", "jones-spring"))).toContain("err=Codes that start sarah-jones-")
    expect(h.db.raw.prepare("SELECT 1 FROM codes WHERE campaign IS NOT NULL").all()).toEqual([])
    // Only a whole word of it counts.
    expect(location(await make("Mine", "jonesy-spring"))).toContain("msg=")
  })

  it("allows an ending that starts like the partner's own earlier code, or another's campaign or shorter code", async () => {
    h.db.raw
      .prepare("INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('sarah-one', ?, 'a', 'b')")
      .run(id)
    const jane = h.addPartner({ email: "jane@example.com", code: "sara" })
    addCampaign("sarah-two", "Two", { partner: jane })
    expect(location(await make("One", "one-spring"))).toContain("msg=")
    expect(location(await make("Two", "two-spring"))).toContain("msg=")
  })

  it("keeps the code a waiting application asks for, and those that start with it", async () => {
    h.db.raw.exec(`INSERT INTO partners (name, email, status, requested_code, created_at)
      VALUES ('Sarah Jones', 'jones@example.com', 'pending', 'sarah-jones', 'a')`)
    expect(location(await make("Theirs", "jones"))).toBe(
      "/portal/campaigns?err=The code sarah-jones is taken. Choose another ending.",
    )
    expect(location(await make("Theirs", "jones-spring"))).toContain("err=Codes that start sarah-jones-")
    expect(campaigns()).toEqual([])
    // Not once it is declined.
    h.db.raw.prepare("UPDATE partners SET status = 'disabled' WHERE requested_code = 'sarah-jones'").run()
    expect(location(await make("Jones", "jones"))).toContain("msg=Made.")
  })

  it("lets a partner whose code extends another's make campaigns under their own", async () => {
    h.addPartner({ email: "jane@example.com", code: "sara" })
    h.db.raw.prepare("UPDATE codes SET code = 'sara-jones' WHERE code = 'sarah'").run()
    expect(location(await make("Spring", "spring"))).toContain("msg=Made. Its code is sara-jones-spring")
  })

  describe("with a random code", () => {
    /** Makes each draw of random bytes all one value: 0 gives "aaaaaaaaaa", 1 "bbbbbbbbbb". */
    const draws = (...values: number[]) => {
      const real = crypto.getRandomValues.bind(crypto)
      let n = 0
      vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
        // Sign-in tokens are 32 bytes; a code's letters are drawn 16 at a time.
        if (!(array instanceof Uint8Array) || array.length !== 16) return real(array as Uint8Array<ArrayBuffer>)
        return array.fill(values[Math.min(n++, values.length - 1)]) as never
      })
    }

    it("starts c- when campaign is another partner's code, now or before, or a waiting application's", async () => {
      const jane = h.addPartner({ email: "jane@example.com", code: "campaign" })
      await make("One", "")
      h.db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE partner_id = ?").run(jane)
      await make("Two", "")
      h.db.raw.prepare("DELETE FROM codes WHERE partner_id = ?").run(jane)
      h.db.raw.prepare("UPDATE partners SET status = 'pending', requested_code = 'campaign' WHERE id = ?").run(jane)
      await make("Three", "")
      expect(campaigns()).toHaveLength(3)
      for (const c of campaigns()) expect(c.code).toMatch(/^c-[a-hjkmnp-z2-9]{10}$/)
    })

    it("starts campaign- for the partner whose own code that is", async () => {
      h.db.raw.prepare("UPDATE codes SET code = 'campaign' WHERE code = 'sarah'").run()
      await make("One", "")
      expect(campaigns()[0].code).toMatch(/^campaign-/)
    })

    it("draws again when the code exists", async () => {
      h.addPartner({ email: "jane@example.com", code: "campaign-aaaaaaaaaa" })
      draws(0, 1)
      expect(location(await make("Podcast"))).toContain("Its code is campaign-bbbbbbbbbb,")
    })

    it("still says so when it is the name that is taken", async () => {
      addCampaign("campaign-aaaaaaaaaa", "Podcast")
      draws(0, 1)
      expect(location(await make("podcast"))).toBe(
        '/portal/campaigns?err=You already have a campaign called "podcast". Pick another name.',
      )
    })

    it("gives up after five draws that all exist", async () => {
      h.addPartner({ email: "jane@example.com", code: "campaign-aaaaaaaaaa" })
      draws(0)
      expect(location(await make("Podcast"))).toBe("/portal/campaigns?err=No code could be made just now. Try again.")
      expect(
        vi.mocked(crypto.getRandomValues).mock.calls.filter(([a]) => (a as Uint8Array).length === 16),
      ).toHaveLength(5)
    })
  })

  it("throws on any other database error", async () => {
    h.db.raw.exec("CREATE TRIGGER no_code BEFORE INSERT ON codes BEGIN SELECT RAISE(ABORT, 'locked'); END")
    await expect(make("Spring", "spring")).rejects.toThrow("locked")
  })
})

describe("archiving a campaign", () => {
  beforeEach(() => {
    addCampaign("sarah-spring", "Spring")
  })
  const archive = (code: string) => h.post("/portal/campaigns/archive", { code }, { cookie })
  const restore = (code: string) => h.post("/portal/campaigns/restore", { code }, { cookie })

  it("hides it, and its links go on crediting the partner", async () => {
    expect(location(await archive("sarah-spring"))).toBe("/portal/campaigns?msg=Archived. Its links still credit you.")
    expect(campaigns()[0].disabled_at).toMatch(/^\d{4}-/)
    expect(await lookupPartner(h.env, "sarah-spring")).toEqual({ code: "sarah-spring", name: "Sarah" })
    expect(await recordSale(h.env, sale({ code: "sarah-spring" }))).toBe("recorded")
    const page = await html()
    expect(page).toContain(`<h2>Your campaigns</h2>\n<p class="muted">None yet.</p>`)
    expect(page).toMatch(
      /<h2>Archived<\/h2>[\s\S]*<td>Spring<\/td><td><code>sarah-spring<\/code><\/td><td>\d{4}-\d\d-\d\d<\/td><td><form method="post" action="\/portal\/campaigns\/restore"><input type="hidden" name="code" value="sarah-spring">/,
    )
  })

  it("says so when it was already archived", async () => {
    await archive("sarah-spring")
    const stamp = campaigns()[0].disabled_at
    expect(location(await archive("sarah-spring"))).toBe("/portal/campaigns?err=That campaign was already archived.")
    expect(campaigns()[0].disabled_at).toBe(stamp)
  })

  it("leaves the main code and other partners' campaigns alone", async () => {
    const jane = h.addPartner({ email: "jane@example.com", code: "jane" })
    addCampaign("jane-spring", "Spring", { partner: jane })
    for (const code of ["sarah", "jane-spring", "jane", "nobody"])
      expect(location(await archive(code)), code).toContain("err=")
    expect(codes().filter((c) => c.disabled_at !== null)).toEqual([])
  })

  it("restores it", async () => {
    await archive("sarah-spring")
    expect(location(await restore("sarah-spring"))).toBe(
      "/portal/campaigns?msg=Restored. It is back among your campaigns.",
    )
    expect(campaigns()).toEqual([{ code: "sarah-spring", campaign: "Spring", disabled_at: null }])
    expect(location(await restore("sarah-spring"))).toContain("err=That campaign couldn't be restored.")
  })

  it("doesn't restore past the limit, or a retired main code, or another partner's", async () => {
    const jane = h.addPartner({ email: "jane@example.com", code: "jane" })
    addCampaign("jane-old", "Old", { partner: jane, archived: true })
    h.db.raw
      .prepare("INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES ('sarah0', ?, 'a', 'b')")
      .run(id)
    await archive("sarah-spring")
    for (let n = 0; n < MAX_CAMPAIGNS; n++) addCampaign(`sarah-c${n}`, `Campaign ${n}`)
    for (const code of ["sarah-spring", "jane-old", "sarah0"]) {
      expect(location(await restore(code)), code).toBe(
        "/portal/campaigns?err=That campaign couldn't be restored. Archive another first if you have as many as an account can hold.",
      )
    }
    expect(codes().filter((c) => c.disabled_at === null)).toHaveLength(MAX_CAMPAIGNS + 2)
    await archive("sarah-c0")
    expect(location(await restore("sarah-spring"))).toContain("msg=Restored.")
  })

  it("changes nothing once the session has ended", async () => {
    expect((await h.post("/portal/campaigns/archive", { code: "sarah-spring" })).status).toBe(403)
    raceBefore(h, "UPDATE codes", () => h.db.raw.prepare("DELETE FROM sessions").run())
    expect(location(await archive("sarah-spring"))).toContain("err=")
    expect(campaigns()[0].disabled_at).toBeNull()
  })
})

describe("the Campaigns page", () => {
  it("is in the navigation, and Your links points to it", async () => {
    expect(await html()).toContain("<title>Campaigns · Example Works Partners</title>")
    expect(await html("/portal/links")).toContain(
      `make a link for each one under <a href="/portal/campaigns">Campaigns</a>.`,
    )
    expect((await h.call("/portal/campaigns")).status).toBe(303)
  })

  it("shows each live campaign's link to each product, with a Copy button", async () => {
    addCampaign("sarah-spring", "Spring <news>")
    const page = await html()
    expect(page).toContain(`<h2>Spring &#60;news&#62; <code class="muted">sarah-spring</code></h2>`)
    expect(page).toContain(
      `<label class="muted" for="campaign-0-0">Cadence Notes link</label>\n<div class="copy"><input id="campaign-0-0" readonly value="https://cadence.example/?ref=sarah-spring"><button type="button" data-copy="campaign-0-0">Copy</button></div>`,
    )
    expect(page).toContain(
      `<label class="muted" for="campaign-0-1">Harbor link</label>\n<div class="copy"><input id="campaign-0-1" readonly value="https://harbor.example/?ref=sarah-spring">`,
    )
    expect(page).toContain(
      `<form method="post" action="/portal/campaigns/archive"><input type="hidden" name="code" value="sarah-spring"><button class="secondary">Archive</button></form>`,
    )
    expect(page).not.toContain("<h2>Archived</h2>")
  })

  it("lists campaigns by name, and leaves unlisted products out", async () => {
    configure({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, harbor: { ...EXAMPLE.products.harbor!, unlisted: true } },
    })
    addCampaign("sarah-b", "beta")
    addCampaign("sarah-a", "Alpha")
    const page = await html()
    expect(page.indexOf("Alpha")).toBeLessThan(page.indexOf("beta"))
    expect(page).toContain(`<label class="muted" for="campaign-0-0">Link</label>`)
    expect(page).not.toContain("harbor.example")
  })

  it("says how long the ending can be", async () => {
    expect(await html()).toContain(
      `<label>Ending for its code <span class="muted">(after sarah-, up to 58 characters; leave blank for a random code)</span> <input name="ending" maxlength="58" pattern="[A-Za-z0-9_\\-]+" placeholder="spring"></label>`,
    )
    mainCodeOf(62)
    expect(await html()).toContain(
      `, up to 1 character; leave blank for a random code)</span> <input name="ending" maxlength="1"`,
    )
  })

  it("asks for no ending when the main code leaves no room", async () => {
    mainCodeOf(63)
    const page = await html()
    expect(page).not.toContain(`name="ending"`)
    expect(page).toContain("Your code is too long to add an ending to, so the campaign gets a random code")
    expect(page).toContain(`<input name="name" required maxlength="60"`)
  })

  it("offers no form to a partner without a live code", async () => {
    h.db.raw.prepare("UPDATE codes SET disabled_at = 'x'").run()
    const page = await html()
    expect(page).toContain(`<p class="msg err">Your account has no live code.`)
    expect(page).not.toContain(`method="post" action="/portal/campaigns"`)
  })

  it("shows what a redirect left for it", async () => {
    expect(await html("/portal/campaigns?msg=Made.")).toContain(`<p class="msg">Made.</p>\n<h1>Campaigns</h1>`)
  })
})

describe("results on the Campaigns page", () => {
  const rows = (page: string) => {
    const body = /<h2>Results[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/.exec(page)?.[1] ?? ""
    return [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) =>
      [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1].replace(/<[^>]*>/g, "").trim()),
    )
  }
  beforeEach(() => {
    addCampaign("sarah-spring", "Spring")
    insertCommission(h.db, { id: "pi_1", partner_id: id, customer_ref: "cus_1", paid_at: "2026-03-05T00:00:00.000Z" })
    insertCommission(h.db, {
      id: "pi_2",
      partner_id: id,
      code: "sarah-spring",
      customer_ref: "cus_2",
      amount_cents: 1500,
      earned_cents: 1500,
      paid_at: "2026-04-05T00:00:00.000Z",
    })
  })

  it("has a row for the plain link and one for each campaign, with no clicks unless they are counted", async () => {
    const page = await html()
    expect(page).toContain(`<h2>Results <span class="muted">so far</span></h2>`)
    expect(page).toMatch(
      /<th>Campaign<\/th><th>Product<\/th><th class="num">New customers<\/th><th class="num">Sales<\/th><th class="num">Earned<\/th>/,
    )
    expect(rows(page)).toEqual([
      ["No campaign", "Harbor", "1", "1", "$30.00"],
      ["Spring sarah-spring", "Harbor", "1", "1", "$15.00"],
    ])
    // The value of the sales is the admin's to see.
    expect(page).not.toContain("Sales value")
  })

  it("shows clicks and conversion for a product that counts them", async () => {
    configure({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, harbor: { ...EXAMPLE.products.harbor!, countClicks: true } },
    })
    h.db.raw.exec(`INSERT INTO clicks (day, code, product, n) VALUES
      ('2026-04-01', 'sarah-spring', 'harbor', 30), ('2026-04-02', 'sarah-spring', 'harbor', 10), ('2026-04-02', 'sarah-spring', 'cadence', 7)`)
    // Cadence doesn't count clicks now. Those it counted before aren't shown.
    insertCommission(h.db, { id: "in_1", partner_id: id, code: "sarah-spring", product: "cadence", customer_ref: "c" })
    const page = await html()
    expect(page).toMatch(
      /<th>Product<\/th><th class="num">Clicks<\/th><th class="num">New customers<\/th><th class="num">Conversion<\/th><th class="num">Sales<\/th>/,
    )
    expect(rows(page)).toEqual([
      ["No campaign", "Harbor", "0", "1", "—", "1", "$30.00"],
      ["Spring sarah-spring", "Cadence Notes", "—", "1", "—", "1", "$30.00"],
      ["Spring sarah-spring", "Harbor", "40", "1", "2.5%", "1", "$15.00"],
    ])
  })

  it("keeps to the dates asked for, and shows them in the form", async () => {
    const page = await html("/portal/campaigns?from=2026-04-01&to=2026-04-05")
    expect(page).toContain(`<h2>Results <span class="muted">in the dates shown</span></h2>`)
    expect(page).toContain(`<form class="inline" method="get" action="/portal/campaigns">`)
    expect(page).toContain(`<input type="date" name="from" value="2026-04-01">`)
    expect(page).toContain(`<input type="date" name="to" value="2026-04-05">`)
    expect(rows(page)).toEqual([["Spring sarah-spring", "Harbor", "1", "1", "$15.00"]])
    expect(rows(await html("/portal/campaigns?to=2026-04-04"))).toEqual([["No campaign", "Harbor", "1", "1", "$30.00"]])
    // A date that isn't one is left out, and not put back in the form.
    const bad = await html(`/portal/campaigns?from=${encodeURIComponent('"><b>')}`)
    expect(rows(bad)).toHaveLength(2)
    expect(bad).toContain(`<input type="date" name="from" value="">`)
  })

  it("marks an archived campaign, and never shows another partner's", async () => {
    const jane = h.addPartner({ email: "jane@example.com", code: "jane" })
    addCampaign("jane-spring", "Jane's", { partner: jane })
    insertCommission(h.db, { id: "pi_3", partner_id: jane, code: "jane-spring" })
    h.db.raw.prepare("UPDATE codes SET disabled_at = 'x' WHERE code = 'sarah-spring'").run()
    const page = await html()
    expect(rows(page)[1][0]).toBe("Spring sarah-spring (archived)")
    expect(page).not.toContain("Jane")
    expect(page).not.toContain("jane-spring")
  })

  it("says None before there is anything", async () => {
    h.db.raw.exec("DELETE FROM commissions")
    expect(await html()).toMatch(/<button class="secondary">Show<\/button><\/form><\/p>\n<p class="muted">None\.<\/p>/)
  })
})

describe("a commission that came by a campaign", () => {
  beforeEach(() => {
    addCampaign("sarah-spring", "Spring <news>")
    insertCommission(h.db, { id: "pi_1", partner_id: id, paid_at: "2026-03-05T00:00:00.000Z" })
  })

  it("isn't mentioned to a partner whose sales all came by their plain link", async () => {
    const page = await html("/portal/referrals")
    expect(page).toContain(`<th>Date</th><th>Product</th><th>Plan</th><th class="num">Amount</th>`)
    const { public_id } = h.db.raw.prepare("SELECT public_id FROM commissions").get() as { public_id: string }
    expect(await html(`/portal/referrals/c_${public_id}`)).toContain("<p>Harbor · License</p>")
  })

  it("names the campaign in the list, on its Details page and in the file", async () => {
    insertCommission(h.db, {
      id: "pi_2",
      partner_id: id,
      code: "sarah-spring",
      public_id: "00000000000000aa",
      paid_at: "2026-04-05T00:00:00.000Z",
    })
    const page = await html("/portal/referrals")
    expect(page).toContain(`<th>Date</th><th>Product</th><th>Campaign</th><th>Plan</th><th class="num">Amount</th>`)
    expect(page).toContain(
      `<td>2026-04-05</td><td>Harbor</td><td>Spring &#60;news&#62;</td><td>License</td><td class="num">$30.00</td>`,
    )
    expect(page).toContain(`<td>2026-03-05</td><td>Harbor</td><td></td><td>License</td>`)
    expect(await html("/portal/referrals/c_00000000000000aa")).toContain(
      "<p>Harbor · License · by your campaign Spring &#60;news&#62;</p>",
    )
    const lines = (await (await h.call("/portal/referrals.csv", { cookie })).text()).trim().split("\r\n")
    expect(lines[0]).toMatch(/,payout_id,campaign$/)
    expect(lines[1]).toMatch(/^c_00000000000000aa,2026-04-05,harbor,License,30\.00,USD,held,[^,]+,,Spring <news>$/)
    expect(lines[2]).toMatch(/,held,[^,]+,,$/)
  })
})
