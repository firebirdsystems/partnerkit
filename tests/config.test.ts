import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  PRODUCT_ID,
  programName,
  checkProgram,
  configure,
  cookieDays,
  isProduct,
  joinNames,
  offeredProducts,
  productConfig,
  productIds,
  productName,
  program,
  programPath,
  secretName,
  thanksPath,
  type ProgramConfig,
} from "../src/config"
import shipped from "../program.config"

const EXAMPLE = program()
afterEach(() => void configure(EXAMPLE))

/** A valid program, to break one field at a time. */
const acme = (): ProgramConfig => ({
  company: "Acme",
  site: "https://acme.example",
  products: {
    widget: {
      name: "Widget",
      url: "https://widget.example/",
      blurb: "A widget:",
      sale: "one_time",
      terms: { rateBps: 1000, months: null, holdDays: 14 },
    },
    club: {
      name: "Club",
      url: "https://club.example/",
      blurb: "",
      sale: "subscription",
      terms: { rateBps: 1500, months: 6, holdDays: 0 },
    },
  },
})

describe("the program in use", () => {
  it("throws until a program is configured", async () => {
    vi.resetModules()
    const fresh = await import("../src/config")
    expect(() => fresh.program()).toThrow(
      "No program is configured: export default createProgram(config) from the Worker's entry file",
    )
    expect(() => fresh.productIds()).toThrow("No program is configured")
  })

  it("takes its first program from configure", async () => {
    vi.resetModules()
    const fresh = await import("../src/config")
    expect(fresh.configure(acme())).toBeUndefined()
    expect(fresh.program().company).toBe("Acme")
  })

  it("starts as program.config.ts", () => {
    expect(program()).toBe(shipped)
    expect(productIds()).toEqual(["cadence", "harbor"])
    expect(programName()).toBe("Example Works Partners")
    expect(programPath()).toBe("/partners")
    expect(thanksPath()).toBe("/partners/thanks")
    expect(cookieDays()).toBe(60)
  })

  it("recognizes only the configured product ids", () => {
    expect(isProduct("cadence")).toBe(true)
    expect(isProduct("harbor")).toBe(true)
    expect(isProduct("other")).toBe(false)
    expect(isProduct("toString")).toBe(false)
    expect(isProduct("__proto__")).toBe(false)
  })

  it("looks up a product's config by id", () => {
    expect(productConfig("harbor")).toMatchObject({ name: "Harbor", sale: "one_time", item: "license" })
    expect(productConfig("toString")).toBeUndefined()
  })

  it("names a product, or gives its id when the config has dropped it", () => {
    expect(productName("cadence")).toBe("Cadence Notes")
    // Old rows can still name a product the config no longer has.
    expect(productName("retired")).toBe("retired")
  })

  describe("with an unlisted product", () => {
    beforeEach(() => {
      const { widget, club } = acme().products
      configure({ ...acme(), products: { club: club!, gone: { ...widget!, unlisted: true }, widget: widget! } })
    })

    it("offers the listed products in the config's order", () => {
      expect(offeredProducts().map(([id]) => id)).toEqual(["club", "widget"])
      expect(offeredProducts()[1]![1].name).toBe("Widget")
    })

    it("still knows the unlisted product", () => {
      expect(isProduct("gone")).toBe(true)
      expect(productIds()).toEqual(["club", "gone", "widget"])
    })
  })
})

describe("the Worker's entry file", () => {
  // A bare default export would deploy without a program and then throw on every request.
  it("has no default export", async () => {
    vi.resetModules()
    const entry = await import("../src/index")
    expect("default" in entry).toBe(false)
  })

  it("refuses an invalid config in createProgram", async () => {
    vi.resetModules()
    const { createProgram } = await import("../src/index")
    expect(() => createProgram({ ...acme(), company: "" })).toThrow("program.config: company is required")
  })

  it("returns the Worker from createProgram and configures the program", async () => {
    vi.resetModules()
    const { createProgram } = await import("../src/index")
    const made = createProgram(acme())
    expect(typeof made.fetch).toBe("function")
    expect(typeof made.scheduled).toBe("function")
    expect((await import("../src/config")).program().company).toBe("Acme")
  })
})

describe("configure", () => {
  const next = { ...acme(), programPath: "/affiliates", cookieDays: 30 }

  it("returns the program it replaces", () => {
    expect(configure(next)).toBe(EXAMPLE)
    expect(configure(EXAMPLE)).toBe(next)
  })

  it("replaces the program", () => {
    configure(next)
    expect(program()).toBe(next)
    expect(productIds()).toEqual(["widget", "club"])
    expect(isProduct("cadence")).toBe(false)
    expect(programName()).toBe("Acme Partners")
    expect(programPath()).toBe("/affiliates")
    expect(thanksPath()).toBe("/affiliates/thanks")
    expect(cookieDays()).toBe(30)
  })

  it("puts the thank-you page under the program path", () => {
    configure({ ...acme(), programPath: "/" })
    expect(thanksPath()).toBe("/thanks")
    configure({ ...acme(), programPath: "/a/b" })
    expect(thanksPath()).toBe("/a/b/thanks")
  })

  it("keeps the current program when the new one is refused", () => {
    expect(() => configure({ ...acme(), company: "" })).toThrow(
      "program.config: company is required and must be one line",
    )
    expect(program()).toBe(EXAMPLE)
  })
})

describe("checkProgram", () => {
  it("returns a valid program unchanged", () => {
    const config = acme()
    expect(checkProgram(config)).toBe(config)
    expect(checkProgram({ ...config, programPath: "/", cookieDays: 1 })).toMatchObject({ programPath: "/" })
  })

  it("accepts program paths of several parts, dots included", () => {
    for (const programPath of ["/partners", "/a/b", "/a/bc/def", "/a-b_c.html", "/.a", "/a..b", "/..."])
      expect(() => checkProgram({ ...acme(), programPath })).not.toThrow()
  })

  it("accepts a site with a trailing slash or a port", () => {
    expect(() => checkProgram({ ...acme(), site: "https://acme.example/" })).not.toThrow()
    expect(() => checkProgram({ ...acme(), site: "https://acme.example:8443" })).not.toThrow()
  })

  it("accepts a product's optional fields", () => {
    const config = acme()
    const widget = config.products.widget!
    expect(() =>
      checkProgram({
        ...config,
        products: { ...config.products, widget: { ...widget, url: "https://widget.example/a?b=1#c", unlisted: true } },
      }),
    ).not.toThrow()
    expect(() =>
      checkProgram({ ...config, products: { widget: { ...widget, item: "license", termsNote: "A note." } } }),
    ).not.toThrow()
    expect(() => checkProgram({ ...config, products: { widget: { ...widget, unlisted: false } } })).not.toThrow()
  })

  it("accepts any pattern of Stripe account names", () => {
    const config = acme()
    const w = config.products.widget!
    // One product alone on an account, two of a kind sharing one, and kinds mixed.
    expect(() =>
      checkProgram({
        ...config,
        products: {
          widget: { ...w, stripeAccount: "main" },
          gadget: { ...w, stripeAccount: "main", unlisted: true },
          club: { ...config.products.club!, stripeAccount: "acct_1 (EU)" },
        },
      }),
    ).not.toThrow()
  })

  it("accepts rates of 0 and 100%", () => {
    const config = acme()
    const { widget } = config.products
    expect(() =>
      checkProgram({
        ...config,
        products: { widget: { ...widget, terms: { rateBps: 0, months: null, holdDays: 0 } } },
      }),
    ).not.toThrow()
    expect(() =>
      checkProgram({
        ...config,
        products: { widget: { ...widget, terms: { rateBps: 10000, months: null, holdDays: 0 } } },
      }),
    ).not.toThrow()
  })

  it("accepts product ids of up to 32 characters, with digits and underscores", () => {
    const config = acme()
    const { widget } = config.products
    expect(() => checkProgram({ ...config, products: { ["a".repeat(32)]: widget, a1_b: widget } })).not.toThrow()
  })

  const product = (over: object) => ({ ...acme(), products: { widget: { ...acme().products.widget!, ...over } } })
  const club = (terms: object) => ({
    ...acme(),
    products: { club: { ...acme().products.club!, terms: { ...acme().products.club!.terms, ...terms } } },
  })
  const refusals: [string, object, string][] = [
    ["a blank company", { ...acme(), company: "  " }, "company is required and must be one line"],
    ["a company that isn't text", { ...acme(), company: 7 }, "company is required"],
    [
      "a company over two lines",
      { ...acme(), company: "Acme\r\nBcc: x@example.com" },
      "company is required and must be one line",
    ],
    [
      "a company with a line separator",
      { ...acme(), company: "Acme\u2028Inc" },
      "company is required and must be one line",
    ],
    ["a null product", { ...acme(), products: { widget: null } }, "products.widget must be an object"],
    [
      "a product that isn't an object",
      { ...acme(), products: { widget: "Widget" } },
      "products.widget must be an object",
    ],
    [
      "a program path with a non-ASCII letter",
      { ...acme(), programPath: "/partenaires-affiliés" },
      'programPath must be a path like "/partners" or "/", using only letters, digits, - . _ ~',
    ],
    ["a program path with .. in the middle", { ...acme(), programPath: "/a/../b" }, "programPath must be a path like"],
    ["a program path that starts with ..", { ...acme(), programPath: "/../a" }, "programPath must be a path like"],
    ["a program path that ends with ..", { ...acme(), programPath: "/a/.." }, "programPath must be a path like"],
    [
      "a site that is an array",
      { ...acme(), site: ["https://acme.example"] as unknown as string },
      "site must be an https origin",
    ],
    ["a program path of a single dot", { ...acme(), programPath: "/." }, "programPath must be a path like"],
    ["a program path with a quote", { ...acme(), programPath: '/a"b' }, "programPath must be a path like"],
    ["a program path with a percent sign", { ...acme(), programPath: "/a%20b" }, "programPath must be a path like"],
    [
      "an unknown codeIn",
      product({ codeIn: "client_reference_id" }),
      'products.widget.codeIn can only be "metadata", and only on a one_time product',
    ],
    ["a codeIn that isn't text", product({ codeIn: true }), "products.widget.codeIn can only be"],
    [
      "promotionCodes that isn't true or false",
      product({ promotionCodes: "yes" }),
      "products.widget.promotionCodes must be true or false",
    ],
    [
      "countClicks that isn't true or false",
      product({ countClicks: 1 }),
      "products.widget.countClicks must be true or false",
    ],
    ["samples that aren't a list", product({ samples: "Try it" }), "products.widget.samples must be a list of up to 5"],
    ["a blank sample", product({ samples: ["Try it", " "] }), "products.widget.samples must be a list of up to 5"],
    [
      "six samples",
      product({ samples: ["a", "b", "c", "d", "e", "f"] }),
      "products.widget.samples must be a list of up to 5",
    ],
    [
      "a weeklySummary that isn't true or false",
      { ...acme(), weeklySummary: "no" as unknown as boolean },
      "weeklySummary must be true or false",
    ],
    ...[0, 1001, 2.5, "50"].map((n): [string, ProgramConfig, string] => [
      `emailsPerRun of ${JSON.stringify(n)}`,
      { ...acme(), emailsPerRun: n as number },
      "emailsPerRun must be a whole number from 1 to 1000",
    ]),
    ["materials that are a list", { ...acme(), materials: [] as unknown as object }, "materials must be an object"],
    [
      "a materials setting that doesn't exist",
      { ...acme(), materials: { logo: "x" } as unknown as object },
      "materials.logo is not a setting",
    ],
    ["a blank materials note", { ...acme(), materials: { note: " " } }, "materials.note must be a sentence or two"],
    [
      "a file that isn't https",
      { ...acme(), materials: { files: [{ label: "Logo", url: "http://acme.example/logo.svg" }] } },
      "materials.files[0].url must be an https URL",
    ],
    [
      "a file with a script address",
      { ...acme(), materials: { files: [{ label: "Logo", url: "javascript:alert(1)" }] } },
      "materials.files[0].url must be an https URL",
    ],
    [
      "a file without a label",
      { ...acme(), materials: { files: [{ label: "", url: "https://acme.example/logo.svg" }] } },
      "materials.files[0].label must be one line",
    ],
    [
      "a file label on two lines",
      { ...acme(), materials: { files: [{ label: "a\nb", url: "https://acme.example/logo.svg" }] } },
      "materials.files[0].label must be one line",
    ],
    [
      "a file that is text",
      { ...acme(), materials: { files: ["https://acme.example/logo.svg"] as unknown as [] } },
      "materials.files[0] must be an object",
    ],
    [
      "more than 20 files",
      {
        ...acme(),
        materials: { files: Array.from({ length: 21 }, () => ({ label: "L", url: "https://acme.example/l.svg" })) },
      },
      "materials.files must be a list of up to 20 files",
    ],
    ["an item that is a space", product({ item: " " }), "products.widget.item must be a word or two, or omitted"],
    ["an item that isn't text", product({ item: 5 }), "products.widget.item must be a word or two, or omitted"],
    ["a blank terms note", product({ termsNote: "  " }), "products.widget.termsNote must be a sentence, or omitted"],
    ["an item that is a tab", product({ item: "\t" }), "products.widget.item must be a word or two, or omitted"],
    ["an empty terms note", product({ termsNote: "" }), "products.widget.termsNote must be a sentence, or omitted"],
    [
      "a terms note that isn't text",
      product({ termsNote: {} }),
      "products.widget.termsNote must be a sentence, or omitted",
    ],
    [
      "a stripeAccount that isn't text",
      product({ stripeAccount: true }),
      "products.widget.stripeAccount must be a name for the Stripe account, or omitted",
    ],
    ["a blank stripeAccount", product({ stripeAccount: " " }), "products.widget.stripeAccount must be a name"],
    [
      "a stripeAccount over two lines",
      product({ stripeAccount: "a\nb" }),
      "products.widget.stripeAccount must be a name",
    ],
    [
      "every product unlisted",
      {
        ...acme(),
        products: {
          widget: { ...acme().products.widget, unlisted: true },
          club: { ...acme().products.club, unlisted: true },
        },
      },
      "at least one product must not be unlisted",
    ],
    ["the only product unlisted", product({ unlisted: true }), "at least one product must not be unlisted"],
    [
      "a site that isn't https",
      { ...acme(), site: "http://acme.example" },
      "site must be an https origin, like https://example.com",
    ],
    ["a site that isn't a URL", { ...acme(), site: "acme" }, "site must be an https origin"],
    ["a site that isn't text", { ...acme(), site: undefined }, "site must be an https origin"],
    ["a site with a path", { ...acme(), site: "https://acme.example/partners" }, "site must be an https origin"],
    ["a site with a query", { ...acme(), site: "https://acme.example?x=1" }, "site must be an https origin"],
    ["a site with a fragment", { ...acme(), site: "https://acme.example/#top" }, "site must be an https origin"],
    ["a site with two trailing slashes", { ...acme(), site: "https://acme.example//" }, "site must be an https origin"],
    ["a site with an upper case host", { ...acme(), site: "https://ACME.example" }, "site must be an https origin"],
    [
      "an unlisted that isn't a boolean",
      product({ unlisted: "yes" }),
      "products.widget.unlisted must be true or false",
    ],
    [
      "a program path without a leading slash",
      { ...acme(), programPath: "partners" },
      'programPath must be a path like "/partners" or "/"',
    ],
    ["a program path with a query", { ...acme(), programPath: "/partners?x=1" }, "programPath must be a path like"],
    [
      "a program path with a fragment",
      { ...acme(), programPath: "/partners#apply" },
      "programPath must be a path like",
    ],
    [
      "a program path that ends in a slash",
      { ...acme(), programPath: "/partners/" },
      "programPath must be a path like",
    ],
    ["a program path with an empty part", { ...acme(), programPath: "/a//b" }, "programPath must be a path like"],
    ["a program path of two slashes", { ...acme(), programPath: "//" }, "programPath must be a path like"],
    ["a program path with a space", { ...acme(), programPath: "/our partners" }, "programPath must be a path like"],
    ["an empty program path", { ...acme(), programPath: "" }, "programPath must be a path like"],
    ["zero cookie days", { ...acme(), cookieDays: 0 }, "cookieDays must be a whole number of days, 1 or more"],
    [
      "a fractional number of cookie days",
      { ...acme(), cookieDays: 1.5 },
      "cookieDays must be a whole number of days, 1 or more",
    ],
    ["no products", { ...acme(), products: {} }, "at least one product is required"],
    ["missing products", { ...acme(), products: undefined }, "at least one product is required"],
    [
      "a product id in upper case",
      { ...acme(), products: { Widget: acme().products.widget } },
      'product id "Widget" must start with a lower case letter',
    ],
    [
      "a product id that starts with a digit",
      { ...acme(), products: { "1up": acme().products.widget } },
      'product id "1up" must start with',
    ],
    [
      "a product id with a hyphen",
      { ...acme(), products: { "my-app": acme().products.widget } },
      'product id "my-app" must start with',
    ],
    [
      "a product id of 33 characters",
      { ...acme(), products: { ["a".repeat(33)]: acme().products.widget } },
      `product id "${"a".repeat(33)}" must start with a lower case letter`,
    ],
    ["a blank product name", product({ name: " " }), "products.widget.name is required"],
    ["a product name that isn't text", product({ name: 1 }), "products.widget.name is required"],
    [
      "a product url that isn't https",
      product({ url: "http://widget.example/" }),
      "products.widget.url must be an https URL",
    ],
    ["a product without a blurb", product({ blurb: undefined }), "products.widget.blurb is required"],
    ["an unknown sale type", product({ sale: "both" }), 'products.widget.sale must be "subscription" or "one_time"'],
    ["a product without terms", product({ terms: undefined }), "products.widget.terms is required"],
    [
      "a rate over 100%",
      product({ terms: { rateBps: 10001, months: null, holdDays: 0 } }),
      "products.widget.terms.rateBps must be a whole number from 0 to 10000",
    ],
    [
      "a negative rate",
      product({ terms: { rateBps: -1, months: null, holdDays: 0 } }),
      "products.widget.terms.rateBps must be",
    ],
    [
      "a rate that isn't whole",
      product({ terms: { rateBps: 12.5, months: null, holdDays: 0 } }),
      "products.widget.terms.rateBps must be",
    ],
    [
      "months on a one-time product",
      product({ terms: { rateBps: 1000, months: 12, holdDays: 0 } }),
      "products.widget.terms.months must be null for a one_time product",
    ],
    ["zero months", club({ months: 0 }), "products.club.terms.months must be null or a whole number, 1 or more"],
    [
      "a fractional number of months",
      club({ months: 1.5 }),
      "products.club.terms.months must be null or a whole number, 1 or more",
    ],
    [
      "missing months",
      club({ months: undefined }),
      "products.club.terms must have months or payments, and not both. months: null pays with no limit",
    ],
    [
      "a negative hold",
      club({ holdDays: -1 }),
      "products.club.terms.holdDays must be a whole number of days, 0 or more",
    ],
    [
      "a fractional hold",
      club({ holdDays: 0.5 }),
      "products.club.terms.holdDays must be a whole number of days, 0 or more",
    ],
  ]
  it.each(refusals)("refuses %s", (_what, config, message) => {
    expect(() => checkProgram(config as ProgramConfig)).toThrow(`program.config: ${message}`)
  })

  it("allows a subscription to earn for one month or indefinitely", () => {
    expect(() => checkProgram(club({ months: 1 }))).not.toThrow()
    expect(() => checkProgram(club({ months: null }))).not.toThrow()
  })
})

describe("names", () => {
  it("joins names with commas and a final and", () => {
    expect(joinNames([])).toBe("")
    expect(joinNames(["A"])).toBe("A")
    expect(joinNames(["A", "B"])).toBe("A and B")
    expect(joinNames(["A", "B", "C"])).toBe("A, B and C")
    expect(joinNames(["A", "B", "C", "D"])).toBe("A, B, C and D")
  })

  it("names a product's secrets after its id, in upper case", () => {
    expect(secretName("STRIPE_WEBHOOK_SECRET", "cadence")).toBe("STRIPE_WEBHOOK_SECRET_CADENCE")
    expect(secretName("STRIPE_KEY", "my_app2")).toBe("STRIPE_KEY_MY_APP2")
  })

  it("matches product ids of lower case letters, digits and underscores", () => {
    for (const id of ["a", "cadence", "my_app2", "a".repeat(32)]) expect(PRODUCT_ID.test(id)).toBe(true)
  })

  it("matches no other product id", () => {
    for (const id of ["", "A", "1a", "_a", "my-app", "a b", "a".repeat(33)]) expect(PRODUCT_ID.test(id)).toBe(false)
  })
})

describe("a product's samples and the materials", () => {
  const EXAMPLE = program()
  const samples = (value: unknown) =>
    checkProgram({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, harbor: { ...EXAMPLE.products.harbor!, samples: value as string[] } },
    })
  const materials = (value: unknown) => checkProgram({ ...EXAMPLE, materials: value as ProgramConfig["materials"] })
  const file = (over: Record<string, unknown> = {}) => ({ label: "Logo", url: "https://works.example/l.svg", ...over })

  it("takes up to five samples, each of them text", () => {
    expect(() => samples(Array(5).fill("Try it."))).not.toThrow()
    for (const bad of [Array(6).fill("Try it."), [7], [null], [" "], "Try it."])
      expect(() => samples(bad)).toThrow("samples must be a list of up to 5 pieces of text")
  })

  it("takes a note and up to twenty files, with labels of up to 80 characters", () => {
    expect(() => materials({ note: "Ours.", files: Array(20).fill(file({ label: "x".repeat(80) })) })).not.toThrow()
    expect(() => materials({ files: Array(21).fill(file()) })).toThrow("materials.files must be a list of up to 20")
  })

  it.each([
    ["not an object", "logos", "materials must be an object"],
    ["null", null, "materials must be an object"],
    ["a list", [], "materials must be an object"],
    ["a note that isn't text", { note: 7 }, "materials.note must be a sentence or two"],
    ["a file that is null", { files: [null] }, "materials.files[0] must be an object with a label and a url"],
    ["a label that isn't text", { files: [file({ label: 7 })] }, "materials.files[0].label must be one line"],
    ["a blank label", { files: [file({ label: "  " })] }, "materials.files[0].label must be one line"],
    ["a long label", { files: [file({ label: "x".repeat(81) })] }, "materials.files[0].label must be one line"],
  ])("names what is wrong with materials: %s", (_, value, message) => {
    expect(() => materials(value)).toThrow(`program.config: ${message}`)
  })
})

describe("a name that isn't a setting", () => {
  const { cadence, harbor } = EXAMPLE.products
  it.each([
    ["at the top", { ...EXAMPLE, minimumPayouts: 50 }, "minimumPayouts is not a setting"],
    [
      "in a product",
      { ...EXAMPLE, products: { cadence: { ...cadence, stripeAcount: "main" }, harbor } },
      "products.cadence.stripeAcount is not a setting",
    ],
    [
      "in a product's terms",
      { ...EXAMPLE, products: { cadence, harbor: { ...harbor, terms: { ...harbor!.terms, holdDay: 1 } } } },
      "products.harbor.terms.holdDay is not a setting",
    ],
    ["named like an object's own method", { ...EXAMPLE, toString: 1 }, "toString is not a setting"],
  ])("is refused %s", (_, config, message) => {
    expect(() => checkProgram(config as unknown as ProgramConfig)).toThrow(message)
  })
})
