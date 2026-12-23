// Bindings the integration config adds on top of wrangler.jsonc's.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[]
    STRIPE_WEBHOOK_SECRET_CADENCE: string
    STRIPE_WEBHOOK_SECRET_HARBOR: string
    STRIPE_KEY_CADENCE: string
    ALLOW_TEST_EVENTS: string
  }
}
