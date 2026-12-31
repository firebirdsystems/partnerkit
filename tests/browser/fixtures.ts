/**
 * Chromium at the service's real address. Every hostname leads to the world's port on this machine, over
 * https, so cookies, forms and Content-Security-Policy work as in production and nothing reaches the
 * internet. A test fails if a page broke its own policy or threw an error.
 */
import { type Browser, type Page, test as base, expect } from "@playwright/test"
import { type Look, type World, PROGRAM, openWorld } from "./world"

interface Fixtures {
  /** Which of the worlds' programs to run. */
  look: Look
  world: World
  chromium: Browser
  faults: string[]
  /** A visitor's page, and a partner's once they sign in. */
  page: Page
  /** The owner's page: Access has let them in, so admin is open. */
  owner: Page
}

async function open({ chromium, faults }: Pick<Fixtures, "chromium" | "faults">, headers: Record<string, string> = {}) {
  const context = await chromium.newContext({
    ignoreHTTPSErrors: true,
    baseURL: PROGRAM,
    extraHTTPHeaders: headers,
  })
  context.on("console", (m) => {
    if (/Content.Security.Policy|Refused to/i.test(m.text())) faults.push(m.text())
  })
  context.on("weberror", (e) => faults.push(String(e.error())))
  return context.newPage()
}

export const test = base.extend<Fixtures>({
  look: ["plain", { option: true }],
  world: async ({ look }, use) => {
    const world = await openWorld(look)
    await use(world)
    await world.close()
    expect(world.refused, "addresses asked for that this world doesn't have").toEqual([])
  },
  chromium: async ({ world, playwright }, use) => {
    const browser = await playwright.chromium.launch({
      args: ["--ignore-certificate-errors", `--host-resolver-rules=MAP * 127.0.0.1:${world.port}`],
    })
    await use(browser)
    // A context's trace is kept only if it is closed before its browser.
    for (const context of browser.contexts()) await context.close()
    await browser.close()
  },
  // eslint-disable-next-line no-empty-pattern
  faults: async ({}, use) => {
    const faults: string[] = []
    await use(faults)
    expect(faults, "what the pages were refused, or threw").toEqual([])
  },
  page: async ({ chromium, faults }, use) => use(await open({ chromium, faults })),
  owner: async ({ chromium, faults, world }, use) =>
    use(await open({ chromium, faults }, { "Cf-Access-Jwt-Assertion": world.accessToken })),
})
export { expect }

/** The portal or admin link in a mail. */
export const linkIn = (mail: { text: string }) => /https:\/\/partners\.works\.example\/\S+/.exec(mail.text)![0]

/** Signs in through the pages, with the link from the email. */
export async function signIn(page: Page, world: World, email: string) {
  await page.goto("/portal/login")
  await page.getByLabel("Email").fill(email)
  await page.getByRole("button", { name: "Email me a sign-in link" }).click()
  await expect(page.getByRole("heading", { name: "Check your inbox" })).toBeVisible()
  await page.goto(linkIn(await world.mailTo(email, /sign.?in/i)))
  await page.getByRole("button", { name: "Sign in to the partner portal" }).click()
  await expect(page.getByRole("heading", { name: /^Hi, / })).toBeVisible()
}
