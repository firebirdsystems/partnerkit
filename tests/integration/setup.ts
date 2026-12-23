// Applies the real schema to each test file's local D1 (vitest.integration.config.ts).
import { applyD1Migrations, env } from "cloudflare:test"

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)

// Tests also call src/ directly, in their own copy of the modules, which
// needs the program configured as well.
import { configure } from "../../src/config"
import config from "../../program.config"

configure(config)
