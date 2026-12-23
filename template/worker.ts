/**
 * The whole Worker. The package does the work and program.config.ts describes your program.
 * PartnerLookup is for your product sites (README, step 8).
 */

import { createProgram } from "partnerkit"
import config from "./program.config"

export { PartnerLookup } from "partnerkit"
export default createProgram(config)
