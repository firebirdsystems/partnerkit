/**
 * Configures the program every unit test runs under. src/ has no config of
 * its own; a deployment's entry file supplies one through createProgram.
 */
import { configure } from "../src/config"
import config from "../program.config"

configure(config)
