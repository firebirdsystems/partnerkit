/** The browser tests (npm run test:browser). Each opens a world of its own (tests/browser/world.ts), so there is no server to start here. */
import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: "tests/browser",
  outputDir: "reports/browser",
  fullyParallel: true,
  // Each test runs a Worker as well as a browser.
  workers: 2,
  forbidOnly: !!process.env.CI,
  timeout: 45_000,
  expect: { timeout: 5_000 },
  reporter: [["list"]],
  use: { actionTimeout: 5_000, trace: "retain-on-failure" },
})
