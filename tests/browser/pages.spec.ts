/** Every page, as a browser lays it out: on a phone, and for assistive technology, in each look. */
import AxeBuilder from "@axe-core/playwright"
import type { Page } from "@playwright/test"
import { expect, signIn, test } from "./fixtures"
import type { World } from "./world"

const PUBLIC = ["/partners", "/partners/thanks", "/portal/login", `/portal/login/${"x".repeat(43)}`]
const PORTAL = [
  "/portal",
  "/portal/links",
  "/portal/campaigns",
  "/portal/referrals",
  "/portal/payouts",
  "/portal/account",
]
const ADMIN = [
  "/admin",
  "/admin/partners/1",
  "/admin/import",
  "/admin/payouts",
  "/admin/payouts/batch?currency=usd",
  "/admin/campaigns",
  "/admin/campaigns?by=campaign",
  "/admin/reversed",
  "/admin/unrecorded",
  "/admin/email",
  "/admin/test",
  "/admin/test/harbor",
  "/admin/year",
]

/** Puts something on each page: a partner with sales in every state, an application, and a sale nobody was credited with. */
async function furnish(world: World) {
  const at = new Date().toISOString()
  const id = await world.addPartner("sarah@example.com", "sarah")
  await world.run(
    "INSERT INTO partners (name, email, status, notes, created_at, requested_code) VALUES (?, ?, 'pending', ?, ?, 'anas')",
    "Ana",
    "ana.with.a.rather.long.address@newsletter.example.com",
    "A podcast for parents of young children, with about 4,000 listeners an episode.",
    at,
  )
  await world.run(
    "INSERT INTO codes (code, partner_id, created_at, campaign) VALUES ('sarah-spring', ?, ?, 'Spring')",
    id,
    at,
  )
  await world.run("INSERT INTO payouts VALUES ('po_1', ?, 3000, 'usd', 'PAYPAL-0', ?, 'owner@works.example')", id, at)
  const refund = (payment: string) =>
    world.stripe("charge.refunded", `ch_${payment}`, {
      id: `ch_${payment}`,
      payment_intent: payment,
      amount: 10_000,
      amount_refunded: 10_000,
    })
  await world.sell("sarah", 10_000, "pi_paid")
  await world.run("UPDATE commissions SET state = 'paid', payout_id = 'po_1' WHERE id = 'pi_paid'")
  await world.sell("sarah", 10_000, "pi_refunded")
  await refund("pi_refunded")
  await world.sell("sarah", 20_000, "pi_payable")
  await world.endHolds()
  await world.sell("sarah-spring", 10_000, "pi_held")
  await world.sell("sarha", 10_000, "pi_typo")
}

/** Each page in turn, with every page's faults told together. */
async function each(
  { page, owner, world }: { page: Page; owner: Page; world: World },
  look: (page: Page) => Promise<string[]>,
) {
  await furnish(world)
  const faults: string[] = []
  const visit = async (as: Page, paths: string[]) => {
    for (const path of paths) {
      const res = await as.goto(path)
      if (res!.status() !== 200) faults.push(`${path}: answered ${res!.status()}`)
      for (const fault of await look(as)) faults.push(`${path}: ${fault}`)
    }
  }
  await visit(page, PUBLIC)
  await signIn(page, world, "sarah@example.com")
  await visit(page, PORTAL)
  // The page of one commission.
  await page.goto("/portal/referrals")
  await visit(page, [(await page.locator('a[href^="/portal/referrals/"]').first().getAttribute("href"))!])
  await visit(owner, ADMIN)
  expect(faults).toEqual([])
}

for (const look of ["plain", "branded"] as const) {
  test.describe(`the ${look} look`, () => {
    test.use({ look })

    test("fits a phone, with one heading to a page", async ({ page, owner, world }) => {
      for (const p of [page, owner]) await p.setViewportSize({ width: 360, height: 740 })
      await each({ page, owner, world }, (p) =>
        p.evaluate(() => {
          const faults: string[] = []
          const headings = document.querySelectorAll("h1").length
          if (headings !== 1) faults.push(`${headings} h1 headings`)
          const { scrollWidth, clientWidth } = document.documentElement
          if (scrollWidth > clientWidth) {
            const wide = Array.from(document.querySelectorAll("body *"))
              .filter((el) => el.getBoundingClientRect().right > clientWidth + 1 && !el.closest(".table, nav, pre"))
              .slice(0, 3)
              .map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
            faults.push(`${scrollWidth - clientWidth}px too wide: ${wide.join(", ")}`)
          }
          return faults
        }),
      )
    })

    test("meets WCAG AA, as far as a tool can tell", async ({ page, owner, world }) => {
      await each({ page, owner, world }, async (p) => {
        const { violations } = await new AxeBuilder({ page: p })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
          .analyze()
        return violations.map(
          (v) =>
            `${v.id} (${v.impact}) at ${v.nodes
              .slice(0, 3)
              .map((n) => n.target.join(" "))
              .join("; ")}`,
        )
      })
    })
  })
}

test.describe("the branded look", () => {
  test.use({ look: "branded" })

  test("reaches the portal, the admin and the program page", async ({ page, owner }) => {
    for (const [as, path] of [
      [page, "/partners"],
      [page, "/portal/login"],
      [owner, "/admin"],
    ] as const) {
      await as.goto(path)
      await expect(as.getByRole("button").first(), path).toHaveCSS("background-color", "rgb(26, 92, 61)")
      await expect(as.locator("body"), path).toHaveCSS("background-color", "rgb(255, 255, 255)")
      await expect(as.locator("h1"), path).toHaveCSS("font-family", /Georgia/)
    }
  })
})
