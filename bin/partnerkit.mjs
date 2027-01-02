#!/usr/bin/env node
/** `npx partnerkit lemonsqueezy`: the package's commands. Plain JavaScript, as Node runs it from node_modules. */
import { HELP, main } from "./lemonsqueezy.mjs"

const [command, ...args] = process.argv.slice(2)
if (command === "lemonsqueezy" && !args.includes("--help")) {
  try {
    await main(args, process.env)
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
} else {
  console.log(HELP)
  if (command && command !== "lemonsqueezy" && command !== "--help") process.exitCode = 1
}
