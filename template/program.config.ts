/**
 * Your program: who runs it and what it pays on. This example has one product of each kind of
 * sale. ProgramConfig documents every field, and a mistake here stops the Worker at startup
 * with a message that names the field.
 *
 * A product's id (the key: "notes", "atlas") is permanent once it has a sale. It names the
 * product's webhook endpoint, /webhooks/<id>, and its secrets, STRIPE_WEBHOOK_SECRET_<ID>.
 */

import type { ProgramConfig } from "partnerkit"

const config: ProgramConfig = {
  company: "Example Co",
  // Where the program is described. With no site of your own, use this
  // service's address and the page it serves at /program.
  site: "https://partners.example.com",
  programPath: "/program",
  products: {
    notes: {
      name: "Example Notes",
      url: "https://notes.example.com/",
      blurb: "Example Notes keeps a team's notes in one place. Try it free for 30 days:",
      sale: "subscription",
      // 20% of each payment for a subscription's first 12 months, payable 60 days after the payment.
      // For a fixed amount, or the first payment only, see docs/terms.md in the package:
      //   terms: { amounts: { usd: 1500 }, payments: 1, holdDays: 60 },
      terms: { rateBps: 2000, months: 12, holdDays: 60 },
    },
    atlas: {
      name: "Example Atlas",
      url: "https://atlas.example.com/",
      blurb: "Example Atlas is a map of everything you have read. One purchase, no subscription:",
      sale: "one_time",
      // 30% of the purchase.
      terms: { rateBps: 3000, months: null, holdDays: 60 },
      item: "license",
    },
  },
}

export default config
