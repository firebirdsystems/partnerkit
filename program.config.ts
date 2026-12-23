/**
 * The program the tests and `wrangler dev` run under: a made-up company with one product of
 * each kind of sale. It is not part of the package. An install writes its own
 * (template/program.config.ts). src/config.ts documents every field.
 */

import type { ProgramConfig } from "./src/config"

const config: ProgramConfig = {
  company: "Example Works",
  site: "https://works.example",
  products: {
    cadence: {
      name: "Cadence Notes",
      url: "https://cadence.example/",
      blurb: "Cadence Notes keeps a team's notes in one place, shared and searchable. Try it free for 30 days:",
      sale: "subscription",
      terms: { rateBps: 2000, months: 12, holdDays: 60 },
      termsNote:
        "Subscriptions bought in the iPhone or Android app don't count: the App Store and Google Play don't tell us who referred them.",
    },
    harbor: {
      name: "Harbor",
      url: "https://harbor.example/",
      blurb:
        "Harbor is a desktop app that keeps your documents in one clear, private library. One purchase, no subscription:",
      sale: "one_time",
      terms: { rateBps: 3000, months: null, holdDays: 60 },
      item: "license",
    },
  },
}

export default config
