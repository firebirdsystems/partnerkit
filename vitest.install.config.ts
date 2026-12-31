/**
 * The install test (npm run test:install): packs the package and sets up the template from it, as an
 * adopter does. It downloads wrangler from npm, so it is apart from the unit suite.
 */
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: { include: ["tests/install/**/*.test.ts"], testTimeout: 60_000, hookTimeout: 180_000 },
})
