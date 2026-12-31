import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    setupFiles: ["tests/setup.ts"],
    // Stryker sandboxes hold stale copies of the tests. The integration suite
    // runs in workerd (vitest.integration.config.ts), the install test on its
    // own (vitest.install.config.ts), the browser tests in Playwright
    // (playwright.config.ts), and the live checks only on request
    // (vitest.live.config.ts).
    exclude: [
      "**/node_modules/**",
      ".stryker-tmp*/**",
      "reports/**",
      "tests/integration/**",
      "tests/install/**",
      "tests/browser/**",
      "tests/live/**",
    ],
  },
  resolve: {
    alias: {
      // The template and the example import the package by name, as an install would.
      "partnerkit/site": fileURLToPath(new URL("./src/site.ts", import.meta.url)),
      partnerkit: fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      // The Workers runtime module, which Node can't load.
      "cloudflare:workers": fileURLToPath(new URL("./tests/helpers/cloudflare-workers.ts", import.meta.url)),
    },
  },
})
