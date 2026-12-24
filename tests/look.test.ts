import { afterEach, describe, expect, it } from "vitest"
import { checkProgram, configure, program, type LookConfig } from "../src/config"
import { errorPage, page } from "../src/html"
import { isSvg, lookColors, readableOn } from "../src/look"

const EXAMPLE = program()
afterEach(() => void configure(EXAMPLE))

const show = async (look?: LookConfig) => {
  configure({ ...EXAMPLE, look })
  const res = page("T", "<p>x</p>", { nav: [["/a", "A"]], brand: "Brand", script: "/s.js" })
  return { html: await res.text(), csp: res.headers.get("Content-Security-Policy")! }
}

describe("a program with no look", () => {
  it("keeps the dark and orange pages of 0.1.0", async () => {
    const { html, csp } = await show()
    expect(html).toContain(
      "<style>:root { color-scheme: dark; --bg:#0d0d0f; --card:#161619; --border:#2a2a2f; --text:#e8e8ec; --muted:#888899; --accent:#f97316; --on-accent:#111111; --bad:#ef4444; }",
    )
    expect(html).toContain("<nav><strong>Brand</strong>")
    expect(html).not.toContain("<img")
    expect(csp).not.toContain("img-src")
  })

  it("is the same as an empty look", async () => {
    expect((await show({})).html).toBe((await show()).html)
    expect((await show({ colors: {} })).html).toBe((await show()).html)
  })
})

describe("look", () => {
  it("starts from the light colors when asked", () => {
    expect(lookColors({ scheme: "light" })).toBe(
      ":root { color-scheme: light; --bg:#ffffff; --card:#f5f5f7; --border:#d8d8de; --text:#18181b; --muted:#5c5c68; --accent:#b93c0a; --on-accent:#ffffff; --bad:#b91c1c; }",
    )
  })

  it("puts each color where it belongs and keeps the rest", () => {
    const css = lookColors({
      colors: {
        background: "#000001",
        card: "#000002",
        border: "#000003",
        text: "#000004",
        muted: "#000005",
        accent: "#000006",
        onAccent: "#000007",
        error: "#000008",
      },
    })
    expect(css).toBe(
      ":root { color-scheme: dark; --bg:#000001; --card:#000002; --border:#000003; --text:#000004; --muted:#000005; --accent:#000006; --on-accent:#000007; --bad:#000008; }",
    )
    expect(lookColors({ colors: { text: "#ffffff", card: undefined } })).toContain(
      "--card:#161619; --border:#2a2a2f; --text:#ffffff;",
    )
  })

  it("picks button text that reads on the accent", () => {
    expect(readableOn("#1a5c3d")).toBe("#ffffff")
    expect(readableOn("#ffd02e")).toBe("#111111")
    expect(readableOn("#000000")).toBe("#ffffff")
    expect(readableOn("#ffffff")).toBe("#111111")
    // Just light enough, and only with its blue counted.
    expect(readableOn("#0082ff")).toBe("#111111")
    expect(lookColors({ colors: { accent: "#1a5c3d" } })).toContain("--on-accent:#ffffff")
    expect(lookColors({ scheme: "light", colors: { accent: "#ffd02e" } })).toContain("--on-accent:#111111")
  })

  it("shows the logo and lets the browser load images from its origin only", async () => {
    const { html, csp } = await show({ logo: "https://cdn.acme.example/a.svg?x=1&y=2" })
    expect(html).toContain(`<nav><img src="https://cdn.acme.example/a.svg?x=1&#38;y=2" alt=""><strong>Brand</strong>`)
    expect(csp).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; img-src https://cdn.acme.example; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    )
  })

  it("can't break out of the attribute or the policy through the logo", async () => {
    const { html, csp } = await show({ logo: `https://acme.example/"><script>;script-src *` })
    expect(html).not.toContain("<script>")
    expect(csp).toContain("img-src https://acme.example; form-action")
  })

  it("adds the CSS last, so it wins", async () => {
    const { html } = await show({ css: "main > p { color: red }" })
    expect(html).toContain(".hp { display:none; }\nmain > p { color: red }</style>")
  })

  it("covers the error pages", async () => {
    configure({ ...EXAMPLE, look: { scheme: "light" } })
    expect(await errorPage("T", "m", { href: "/", label: "b" }, 400).text()).toContain("color-scheme: light")
  })
})

describe("isSvg", () => {
  it("goes by the end of the path", () => {
    for (const url of ["https://a.example/l.svg", "https://a.example/l.SVGZ?v=1"]) expect(isSvg(url), url).toBe(true)
    for (const url of ["https://a.example/l.svg.png", "https://a.example/l.png?from=l.svg"])
      expect(isSvg(url), url).toBe(false)
  })
})

describe("checkProgram on look", () => {
  const check = (look: unknown) => () => checkProgram({ ...EXAMPLE, look: look as LookConfig })

  it("accepts every setting", () => {
    expect(
      check({ scheme: "light", colors: { accent: "#1A5c3D" }, logo: "https://a.example/l.png", css: "a > b {}" }),
    ).not.toThrow()
    expect(check({ scheme: "dark" })).not.toThrow()
    expect(check({ colors: { accent: undefined } })).not.toThrow()
  })

  it.each([
    ["null", null, "look must be an object"],
    ["text", "dark", "look must be an object"],
    ["a list", [], "look must be an object"],
    ["a misspelled setting", { color: {} }, "look.color is not a setting"],
    ["an unknown scheme", { scheme: "auto" }, 'look.scheme must be "dark" or "light"'],
    ["colors that aren't an object", { colors: "#ffffff" }, "look.colors must be an object"],
    ["a misspelled color", { colors: { acent: "#ffffff" } }, "look.colors.acent is not a color: use background, card,"],
    ["a color by name", { colors: { accent: "green" } }, 'look.colors.accent must be a color like "#1a5c3d"'],
    ["a short color", { colors: { accent: "#fff" } }, "look.colors.accent must be a color"],
    ["a color with more after it", { colors: { text: "#ffffff;}" } }, "look.colors.text must be a color"],
    ["a color with more before it", { colors: { text: "red;#ffffff" } }, "look.colors.text must be a color"],
    ["a color in a list", { colors: { text: ["#ffffff"] } }, "look.colors.text must be a color"],
    ["a color over two lines", { colors: { text: "#ffffff\n" } }, "look.colors.text must be a color"],
    ["an http logo", { logo: "http://a.example/l.png" }, "look.logo must be an https URL"],
    ["a logo path", { logo: "/l.png" }, "look.logo must be an https URL"],
    ["CSS that isn't text", { css: {} }, "look.css must be CSS text"],
    [
      "CSS that ends the style element",
      { css: "a{}</STYLE><script>" },
      "look.css must be CSS text, without a </style> tag",
    ],
  ])("refuses %s", (_, look, message) => {
    expect(check(look)).toThrow(`program.config: ${message}`)
  })
})
