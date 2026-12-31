/** The tests' program with a look and partner terms of its own. */
import config from "../../program.config"
import { createProgram } from "../../src/index"

export { PartnerLookup } from "../../src/index"
export default createProgram({
  ...config,
  agreement: { url: "https://works.example/partner-terms", version: "2027-01" },
  look: {
    scheme: "light",
    colors: { accent: "#1a5c3d" },
    css: "h1 { font-family: Georgia, serif }",
  },
})
