/** What a partner and the owner do, start to finish, in a browser. */
import { expect, linkIn, signIn, test } from "./fixtures"
import { OWNER, PROGRAM } from "./world"

const SARAH = "sarah@example.com"

test("someone applies, is approved, sends a sale and is paid", async ({ page, owner, world }) => {
  await page.goto("/partners")
  await page.getByLabel("Name", { exact: true }).fill("Sarah")
  await page.getByLabel("Email", { exact: true }).fill(SARAH)
  await page.getByLabel(/^PayPal email/).fill("sarah.pay@example.com")
  await page.getByLabel(/^Code you'd like/).fill("sarah")
  await page.getByLabel(/^Where would you share us/).fill("The Weekly Parent, a newsletter")
  await page.getByRole("button", { name: "Send application" }).click()
  await expect(page.getByRole("heading", { name: "Thanks, we've got it." })).toBeVisible()
  await world.mailTo(OWNER, /application|Sarah/i)

  await owner.goto("/admin")
  await expect(owner.getByRole("row", { name: /Sarah.*The Weekly Parent/ })).toBeVisible()
  await expect(owner.getByPlaceholder("CODE", { exact: true })).toHaveValue("SARAH")
  await owner.getByRole("button", { name: "Approve" }).click()
  await expect(owner.getByText("Approved Sarah with code SARAH. Welcome email sent.")).toBeVisible()

  // The welcome email signs them in.
  const welcome = await world.mailTo(SARAH, /./)
  await page.goto(/https:\/\/\S+\/portal\/login\/\S+/.exec(welcome.text)![0])
  await page.getByRole("button", { name: "Sign in to the partner portal" }).click()
  await expect(page.getByRole("heading", { name: "Hi, Sarah" })).toBeVisible()

  expect(await world.sell("sarah", 10_000)).toBe("recorded")
  await page.getByRole("link", { name: "Referrals" }).click()
  await expect(page.getByRole("row", { name: /Harbor/ })).toContainText("$30.00")
  await expect(page.getByRole("row", { name: /Harbor/ })).toContainText("held until")
  await owner.goto("/admin/payouts")
  await expect(owner.getByRole("button", { name: "Record payout" })).toHaveCount(0)

  await world.endHolds()
  await owner.goto("/admin/payouts")
  const due = owner.getByRole("row", { name: /Sarah/ })
  await expect(due).toContainText("sarah.pay@example.com")
  await expect(due).toContainText("$30.00")
  await due.getByPlaceholder("Transaction id of this payment").fill("PAYPAL-1")
  await due.getByRole("button", { name: "Record payout" }).click()
  await expect(owner.getByText(/^Recorded \$30\.00/)).toBeVisible()
  await expect(owner.getByRole("button", { name: "Record payout" })).toHaveCount(0)

  const told = await world.mailTo(SARAH, /paid|payout|payment/i)
  expect(told.text).toContain("$30.00")
  await page.getByRole("link", { name: "Payouts" }).click()
  await expect(page.getByRole("row", { name: /PAYPAL-1/ })).toContainText("$30.00")
})

test("a new PayPal address holds a partner's payout until the owner confirms it", async ({ page, owner, world }) => {
  const id = await world.addPartner(SARAH, "sarah")
  await world.sell("sarah", 10_000)
  await world.endHolds()

  await signIn(page, world, SARAH)
  await page.getByRole("link", { name: "Account" }).click()
  await page.getByLabel(/^PayPal email/).fill("new@example.com")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByLabel(/^PayPal email/)).toHaveValue("new@example.com")

  await owner.goto("/admin/payouts")
  await expect(owner.getByText(/PayPal email changed in the portal; held until/)).toBeVisible()
  await expect(owner.getByRole("button", { name: "Record payout" })).toHaveCount(0)
  await owner.goto(`/admin/partners/${id}`)
  await expect(owner.getByText(/from sarah@example\.com to new@example\.com/)).toBeVisible()
  await owner.getByRole("button", { name: "Confirm the new PayPal email" }).click()
  await owner.goto("/admin/payouts")
  await expect(owner.getByRole("row", { name: /new@example\.com/ }).getByRole("button")).toHaveText("Record payout")
})

test("the owner sends PayPal a file, and records its payment when a refund has changed the balance", async ({
  owner,
  world,
}) => {
  await world.addPartner(SARAH, "sarah")
  await world.sell("sarah", 20_000)
  await world.endHolds()

  await owner.goto("/admin/payouts")
  await owner.getByRole("button", { name: "Make the USD file (1 payment)" }).click()
  const [download] = await Promise.all([
    owner.waitForEvent("download"),
    owner.getByRole("link", { name: "Download it" }).click(),
  ])
  expect(download.suggestedFilename()).toMatch(/^paypal-payouts-usd-.*\.csv$/)
  const file = Buffer.concat(await (await download.createReadStream()).toArray()).toString()
  expect(file).toContain("sarah@example.com")
  expect(file).toContain("60.00")

  // Half the sale is refunded after the file went. What was sent is still what is recorded.
  await world.stripe("charge.refunded", "ch_1", {
    id: "ch_1",
    payment_intent: "pi_1",
    amount: 20_000,
    amount_refunded: 10_000,
  })
  await owner.goto("/admin/payouts")
  await owner.getByPlaceholder("Transaction id of this payment").fill("PAYPAL-FILE-1")
  await owner.getByRole("button", { name: "Record payout" }).click()
  await expect(owner.getByRole("heading", { name: "The balance changed" })).toBeVisible()
  await owner.getByRole("button", { name: "Record $60.00 as sent" }).click()
  await expect(owner.getByText(/^Recorded \$60\.00/)).toBeVisible()
  await expect(owner.getByRole("row", { name: /Sarah/ })).toContainText("-$30.00")
})

test("the owner records several payments made outside PayPal in one go", async ({ owner, world }) => {
  await world.addPartner(SARAH, "sarah")
  await world.addPartner("tom@example.com", "tomtom", null)
  await world.addPartner("ana@example.com", "anabel")
  await world.sell("sarah", 10_000, "pi_1")
  await world.sell("tomtom", 20_000, "pi_2")
  await world.sell("anabel", 30_000, "pi_3")
  await world.endHolds()

  await owner.goto("/admin/payouts")
  await owner.getByRole("link", { name: "Record USD payments together" }).click()
  await owner.getByRole("checkbox", { name: "Sarah, $30.00" }).check()
  await owner.getByRole("checkbox", { name: "Tomtom, $60.00" }).check()
  await owner.getByLabel("Paid with").selectOption({ label: "Another way" })
  await owner.getByLabel("Reference", { exact: true }).fill("Wise March")
  await owner.getByLabel("Own reference for Tomtom").fill("WISE-77")
  await owner.getByRole("button", { name: "Review" }).click()
  await expect(owner.getByRole("heading", { name: "Record 2 payments, $90.00?" })).toBeVisible()
  await owner.getByRole("button", { name: "Go back" }).click()
  await expect(owner.getByRole("checkbox", { name: "Sarah, $30.00" })).toBeChecked()
  await owner.getByRole("button", { name: "Review" }).click()
  await owner.getByRole("button", { name: "Record 2 payments" }).click()

  await expect(owner.getByText("Recorded 2 payouts, $90.00. The partners were emailed.")).toBeVisible()
  await expect(owner.getByRole("row", { name: /Anabel/ })).toContainText("$90.00")
  await expect(owner.getByRole("row", { name: /Sarah|Tomtom/ })).toHaveCount(0)
  expect((await world.mailTo("tom@example.com", /paid you \$60\.00/)).text).toContain("The reference is WISE-77.")
})

test("a partner makes a campaign, copies its link, and sees the sale it brings", async ({ page, world }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: PROGRAM })
  await world.addPartner(SARAH, "sarah")
  await signIn(page, world, SARAH)
  await page.getByRole("link", { name: "Campaigns" }).click()
  await page.getByLabel(/^Name/).fill("Spring newsletter")
  await page.getByLabel(/^Ending for its code/).fill("spring")
  await page.getByRole("button", { name: "Make the campaign" }).click()

  const link = page.getByLabel("Harbor link")
  await expect(link).toHaveValue("https://harbor.example/?ref=sarah-spring")
  const copy = page.locator(`button[data-copy="${await link.getAttribute("id")}"]`)
  await copy.click()
  await expect(copy).toHaveText("Copied")
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("https://harbor.example/?ref=sarah-spring")

  expect(await world.sell("sarah-spring", 10_000)).toBe("recorded")
  await page.reload()
  await expect(page.getByRole("row", { name: /Spring newsletter.*Harbor/ })).toContainText("$30.00")
  await page.getByRole("button", { name: "Archive" }).click()
  await expect(page.getByRole("button", { name: "Restore" })).toBeVisible()
})

test("the owner adds a partner, sets their rate, and shuts them out", async ({ page, owner, world }) => {
  await owner.goto("/admin")
  await owner.getByPlaceholder("Name").fill("Tom")
  await owner.getByPlaceholder("Email (login and contact)").fill("tom@example.com")
  await owner.getByPlaceholder("Code, e.g. SARAH").fill("tomtom")
  await owner.getByRole("button", { name: "Add as active partner" }).click()
  await owner.getByRole("link", { name: "Tom" }).click()
  await owner.getByLabel(/^Harbor/).fill("40")
  await owner.getByRole("button", { name: "Save rates" }).click()
  await expect(owner.getByLabel(/^Harbor/)).toHaveValue("40")

  await signIn(page, world, "tom@example.com")
  expect(await world.sell("tomtom", 10_000)).toBe("recorded")
  await page.getByRole("link", { name: "Referrals" }).click()
  await expect(page.getByRole("row", { name: /Harbor/ })).toContainText("$40.00")

  await owner.getByRole("button", { name: "Disable" }).click()
  await expect(owner.getByRole("button", { name: "Re-enable" })).toBeVisible()
  await page.reload()
  await expect(page.getByRole("heading", { name: "Partner sign-in" })).toBeVisible()
})

test("admin is closed to someone Access hasn't let in, signed-in partner or not", async ({ page, world }) => {
  expect((await page.goto("/admin"))!.status()).toBe(403)
  await world.addPartner(SARAH, "sarah")
  await signIn(page, world, SARAH)
  for (const path of ["/admin", "/admin/payouts", "/admin/partners/1"])
    expect((await page.goto(path))!.status(), path).toBe(403)
})

test.describe("a program with terms of its own", () => {
  test.use({ look: "branded" })

  test("asks a partner to accept them, and shows the owner who has", async ({ page, owner, world }) => {
    await world.addPartner(SARAH, "sarah")
    await owner.goto("/admin")
    await expect(owner.getByRole("row", { name: /SARAH/ })).toContainText("not accepted")

    await signIn(page, world, SARAH)
    const accept = page.getByRole("button", { name: /accept/i })
    const tick = page.getByRole("checkbox")
    if (await tick.count()) await tick.first().check()
    await accept.first().click()
    await expect(accept).toHaveCount(0)
    await owner.reload()
    await expect(owner.getByRole("row", { name: /SARAH/ })).not.toContainText("not accepted")
  })

  test("takes no application without them", async ({ page }) => {
    await page.goto("/partners")
    await page.getByLabel("Name", { exact: true }).fill("Sarah")
    await page.getByLabel("Email", { exact: true }).fill(SARAH)
    await page.getByRole("button", { name: "Send application" }).click()
    // The browser stops it at the box.
    await expect(page).toHaveURL(`${PROGRAM}/partners`)
    await page.getByRole("checkbox").check()
    await page.getByRole("button", { name: "Send application" }).click()
    await expect(page.getByRole("heading", { name: "Thanks, we've got it." })).toBeVisible()
  })
})

test("the owner sees what each partner and product brought, and downloads it", async ({ owner, world }) => {
  await world.addPartner(SARAH, "sarah")
  await world.addPartner("tom@example.com", "tomtom")
  await world.sell("sarah", 10_000, "pi_1")
  await world.sell("sarah", 5_000, "pi_2")
  await world.sell("tomtom", 20_000, "pi_3")

  await owner.goto("/admin")
  await owner.getByRole("link", { name: "Results" }).click()
  await expect(owner.getByRole("row", { name: `Sarah ${SARAH} Harbor 2 2 $150.00 $45.00` })).toBeVisible()
  await expect(owner.getByRole("row", { name: "USD 3 3 $350.00 $105.00" })).toBeVisible()
  await owner.getByLabel("Group by").selectOption({ label: "Product" })
  await owner.getByRole("button", { name: "Show" }).click()
  await expect(owner.getByLabel("Group by")).toHaveValue("product")
  await expect(owner.getByRole("row", { name: "Harbor 3 3 $350.00 $105.00" })).toBeVisible()
  const [download] = await Promise.all([
    owner.waitForEvent("download"),
    owner.getByRole("link", { name: "Download as a file" }).click(),
  ])
  expect(download.suggestedFilename()).toBe("results-by-product.csv")
})

test("a sign-in link works once", async ({ page, world }) => {
  await world.addPartner(SARAH, "sarah")
  await signIn(page, world, SARAH)
  await page.getByRole("button", { name: "Sign out" }).click()
  await page.goto(linkIn(await world.mailTo(SARAH, /sign.?in/i)))
  await page.getByRole("button", { name: "Sign in to the partner portal" }).click()
  await expect(page.getByText("That sign-in link has expired or was already used.")).toBeVisible()
})

test("the owner brings partners from another tool, and one signs in and earns at their own rate", async ({
  page,
  owner,
  world,
}) => {
  await owner.goto("/admin")
  await owner.getByRole("link", { name: "Import many from a CSV" }).click()
  const csv = owner.getByLabel("Partners", { exact: true })
  await csv.fill(`name,email,code,rate:harbor\nSarah,${SARAH},1234,45\nTom,tom@example.com,abc,`)
  await owner.getByRole("button", { name: "Review" }).click()
  await expect(owner.getByRole("alert")).toContainText("Line 3: Codes are 4–64")
  await csv.fill((await csv.inputValue()).replace("abc,", "tomd,"))
  await owner.getByRole("button", { name: "Review" }).click()
  await expect(owner.getByRole("heading", { name: "Add 2 partners?" })).toBeVisible()
  await expect(owner.getByRole("row", { name: /Sarah/ })).toContainText("45%")
  await owner.getByRole("button", { name: "Add 2 partners" }).click()
  await expect(owner.getByText(/^Added 2 partners\./)).toBeVisible()

  await signIn(page, world, SARAH)
  expect(await world.sell("1234", 10_000)).toBe("recorded")
  await page.getByRole("link", { name: "Referrals" }).click()
  await expect(page.getByRole("row", { name: /Harbor/ })).toContainText("$45.00")
})
