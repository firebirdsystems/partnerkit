/**
 * Checks against real services, run only on request (`npm run test:live`) and
 * skipped unless their settings are in the environment. See tests/live/.
 */
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: { include: ["tests/live/**/*.test.ts"], testTimeout: 15_000 },
})
