/**
 * The integration suite (tests/integration) runs the Worker inside workerd with the bindings
 * wrangler.jsonc declares, instead of the Node stand-ins the unit suite uses. It covers what
 * the stand-ins can't: D1's own transactions and SQL, the cron, the RPC entrypoint and the
 * bindings' real shapes. Run it with `npm run test:integration`.
 */
import path from "node:path"
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineConfig } from "vitest/config"
import { unstable_readConfig } from "wrangler"

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // The plugin also reads your .dev.vars. These put back what wrangler.jsonc says, and turn off
          // what only a .dev.vars would set.
          ...unstable_readConfig({ config: "./wrangler.jsonc" }).vars,
          TURNSTILE_SECRET: "",
          TURNSTILE_SITEKEY: "",
          // Applied in tests/integration/setup.ts, before each file.
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "schema")),
          // Secrets aren't in wrangler.jsonc; these stand in for them.
          STRIPE_WEBHOOK_SECRET_CADENCE: "whsec_cb_integration",
          STRIPE_WEBHOOK_SECRET_HARBOR: "whsec_hv_integration",
          STRIPE_KEY_CADENCE: "rk_test_integration",
          ALLOW_TEST_EVENTS: "1",
          ADMIN_EMAIL: "admin@works.example",
        },
      },
    })),
  ],
  test: {
    include: ["tests/integration/**/*.test.ts"],
    setupFiles: ["tests/integration/setup.ts"],
  },
})
