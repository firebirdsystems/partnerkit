/**
 * The deployment the tests and `wrangler dev` run: the package (src/) with the made-up program
 * in program.config.ts. It is not part of the package. An install's entry file is
 * template/worker.ts.
 */
import config from "./program.config"
import { createProgram } from "./src/index"

export { PartnerLookup } from "./src/index"
export default createProgram(config)
