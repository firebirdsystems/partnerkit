import { onTestFinished } from "vitest"
import { configure, program, type ProgramConfig, type TermsConfig } from "../../src/config"
import EXAMPLE from "../../program.config"

/** Changes the program until the test ends. */
export function reconfigure(change: (now: ProgramConfig) => ProgramConfig) {
  onTestFinished(() => void configure(EXAMPLE))
  configure(change(program()))
}

export const setTerms = (product: "cadence" | "harbor", terms: TermsConfig) =>
  reconfigure((now) => ({ ...now, products: { ...now.products, [product]: { ...now.products[product]!, terms } } }))

export const FIXED: TermsConfig = { amounts: { usd: 1500, jpy: 2000 }, months: 12, holdDays: 60 }
export const FIRST_ONLY: TermsConfig = { rateBps: 2000, payments: 1, holdDays: 60 }
