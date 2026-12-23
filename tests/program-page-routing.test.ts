/** Where the service serves the program page, and the warning when the page's path is one of the service's own. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program } from "../src/config"
import { resetPageWarning } from "../src/program-page"
import { ACME, FORM, ORIGIN, programPageHarness, type ProgramPageHarness } from "./helpers/program-page-harness"

const EXAMPLE = program()

let h: ProgramPageHarness

beforeEach(() => {
  configure(ACME)
  h = programPageHarness()
})
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
})

const muteLog = () => vi.spyOn(console, "error").mockImplementation(() => {})
const configWarnings = (logged: ReturnType<typeof muteLog>) =>
  logged.mock.calls.filter(([m]) => String(m).startsWith("[config]"))

describe.each([
  ["the default programPath", undefined, "/partners", "/partners/thanks"],
  ["programPath /", "/", "/", "/thanks"],
  ["a programPath of two parts", "/join/us", "/join/us", "/join/us/thanks"],
] as const)("a config whose site is the service, with %s", (_label, programPath, at, thanks) => {
  beforeEach(() => void configure({ ...ACME, site: ORIGIN, programPath }))

  it("gives the page's address in the public description", async () => {
    const described = (await (await h.call("/.well-known/partner-program.json")).json()) as { program_url: string }
    expect(described.program_url).toBe(`${ORIGIN}${at}`)
  })

  it("serves the page there", async () => {
    const page = await h.call(at)
    expect(page.status, at).toBe(200)
    expect(await page.text()).toContain('<h2 id="apply">Apply</h2>')
  })

  it("serves the thank-you page under it, linking back", async () => {
    const thanked = await (await h.call(thanks)).text()
    expect(thanked).toContain("Thanks, we've got it.")
    expect(thanked).toContain(`<a href="${at}">Back to the program</a>`)
  })

  it("refuses a POST to the page", async () => {
    expect((await h.call(at, { method: "POST" })).status).toBe(405)
  })

  it("has nothing at /program", async () => {
    expect((await h.call("/program")).status).toBe(404)
  })

  it("redirects an application to the thank-you page", async () => {
    const res = await h.apply({ ...FORM, email: `a${at.length}@example.com` })
    expect(res.headers.get("Location")).toBe(`${ORIGIN}${thanks}`)
  })

  it("links a refused application back to the page's form", async () => {
    const bad = await h.apply({ ...FORM, email: "x" })
    expect(await bad.text()).toContain(`<a href="${ORIGIN}${at}#apply">Back to the form</a>`)
  })
})

describe("SITE_ORIGIN naming the service", () => {
  beforeEach(() => void configure({ ...ACME, site: "https://acme.example", programPath: "/join" }))

  it("makes the service serve the page", async () => {
    expect((await h.call("/join")).status).toBe(404)
    h.env.SITE_ORIGIN = ORIGIN
    expect((await h.call("/join")).status).toBe(200)
  })

  it("may be written with capitals, the default port or a trailing slash", async () => {
    for (const written of [
      "https://Partners.Acme.Example",
      "https://partners.acme.example:443",
      "https://partners.acme.example/",
    ]) {
      h.env.SITE_ORIGIN = written
      expect((await h.call("/join")).status, written).toBe(200)
    }
  })

  it("doesn't match on another scheme or port", async () => {
    for (const other of ["http://partners.acme.example", "https://partners.acme.example:8443"]) {
      h.env.SITE_ORIGIN = other
      expect((await h.call("/join")).status, other).toBe(404)
    }
  })

  it("lets the page's form through however it is written", async () => {
    for (const [i, written] of [
      "https://Partners.Acme.Example",
      "https://partners.acme.example:443/",
      "https://partners.acme.example/some/path",
    ].entries()) {
      h.env.SITE_ORIGIN = written
      const res = await h.apply({ ...FORM, email: `w${i}@example.com` })
      expect(res.status, written).toBe(303)
      expect(res.headers.get("Location")).toBe(`${ORIGIN}/join/thanks`)
      expect((await h.call("/join/thanks")).status).toBe(200)
    }
  })
})

describe("a SITE_ORIGIN that isn't a URL", () => {
  const NOT_URLS = ["not a url", "partners.acme.example", "mailto:x@example.com"]
  beforeEach(() => void configure({ ...ACME, site: ORIGIN, programPath: "/join" }))

  // Failing every request over a typo in a variable would be worse.
  it("falls back to the config's site", async () => {
    muteLog()
    for (const bad of NOT_URLS) {
      h.env.SITE_ORIGIN = bad
      expect((await h.call("/join")).status, bad).toBe(200)
      expect((await h.apply({ ...FORM, email: `${bad.length}@example.com` })).status, bad).toBe(303)
    }
  })

  it("is logged", async () => {
    const logged = muteLog()
    h.env.SITE_ORIGIN = NOT_URLS[0]
    await h.call("/join")
    expect(logged.mock.calls[0]![0]).toBe(
      `[config] SITE_ORIGIN is not a valid URL like "https://example.com"; using the config's site, ${ORIGIN}`,
    )
  })
})

describe("a programPath that is one of the service's own paths", () => {
  let logged: ReturnType<typeof muteLog>

  beforeEach(() => {
    logged = muteLog()
    resetPageWarning()
  })

  // checkProgram accepts such a path because it is fine on a site elsewhere. Here the service's own route wins.
  it("doesn't serve the page there", async () => {
    configure({ ...ACME, site: ORIGIN, programPath: "/portal/join" })
    expect(await (await h.call("/portal/join")).text()).not.toContain('<h2 id="apply">Apply</h2>')
  })

  it("is logged once", async () => {
    configure({ ...ACME, site: ORIGIN, programPath: "/portal/join" })
    await h.call("/portal/join")
    await h.call("/portal/join")
    expect(logged.mock.calls).toEqual([
      [
        '[config] programPath "/portal/join" is one of this service\'s own routes, so the program page is not served at /portal/join. Choose another programPath, like "/program".',
      ],
    ])
  })

  it("is logged for every route that comes before the page", async () => {
    // [programPath, requested path]. The last two request the page with a trailing slash, and a thank-you page.
    const shadowed = [
      ["/admin", "/admin"],
      ["/feed/v1/summary", "/feed/v1/summary"],
      ["/.well-known/partner-program.json", "/.well-known/partner-program.json"],
      ["/.well-known/partner-program-status.json", "/.well-known/partner-program-status.json"],
      ["/feed/v1/summary", "/feed/v1/summary/"],
      ["/feed/v1", "/feed/v1/thanks"],
    ]
    for (const [programPath, asked] of shadowed) {
      resetPageWarning()
      logged.mockClear()
      configure({ ...ACME, site: ORIGIN, programPath })
      expect(await (await h.call(asked)).text(), asked).not.toContain("Send application")
      expect(
        logged.mock.calls.map(([m]) => String(m).split(". Choose")[0]),
        asked,
      ).toEqual([
        `[config] programPath "${programPath}" is one of this service's own routes, so the program page is not served at ${asked}`,
      ])
    }
  })

  it("isn't logged until the page itself is requested", async () => {
    configure({ ...ACME, site: ORIGIN, programPath: "/feed/v1/summary" })
    await h.call("/portal/login")
    await h.call("/feed/v1/commissions")
    expect(configWarnings(logged)).toEqual([])
  })

  it("is logged for a HEAD request too", async () => {
    configure({ ...ACME, site: ORIGIN, programPath: "/portal/join" })
    await h.call("/portal/join", { method: "HEAD" })
    expect(configWarnings(logged)).toHaveLength(1)
  })

  // The webhook and /apply routes take only POST, so a GET there reaches the page.
  it("still serves the page where the service's route takes only POST", async () => {
    for (const programPath of ["/webhooks/widget", "/apply"]) {
      configure({ ...ACME, site: ORIGIN, programPath })
      expect(await (await h.call(programPath)).text(), programPath).toContain("Send application")
    }
    expect(configWarnings(logged)).toEqual([])
  })

  it("isn't logged for a POST those routes handle", async () => {
    configure({ ...ACME, site: ORIGIN, programPath: "/apply" })
    expect((await h.apply(FORM)).status).toBe(303)
    configure({ ...ACME, site: ORIGIN, programPath: "/webhooks/widget" })
    await h.call("/webhooks/widget", { method: "POST", body: "{}" })
    expect(configWarnings(logged)).toEqual([])
  })

  it("isn't logged when the site is elsewhere", async () => {
    configure({ ...ACME, site: "https://acme.example", programPath: "/admin" })
    await h.call("/admin")
    expect(logged).not.toHaveBeenCalled()
  })

  it("isn't logged for a path that only resembles one of the service's", async () => {
    for (const programPath of ["/apply", "/administrators", "/feed", "/"]) {
      configure({ ...ACME, site: ORIGIN, programPath })
      await h.call("/portal/login")
      expect((await h.call(programPath)).status, programPath).toBe(200)
    }
    expect(logged).not.toHaveBeenCalled()
  })
})

describe("the service's root", () => {
  it("redirects to the portal when the page isn't put there", async () => {
    expect((await h.call("/")).status).toBe(302)
  })
})
