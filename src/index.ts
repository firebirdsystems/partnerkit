/**
 * The package entry. There is deliberately no default export: use createProgram to get the
 * Worker, so it can't be deployed without a program.
 */

import { configure, type ProgramConfig } from "./config"
import type { Env, SendEmail } from "./env"
import service from "./service"

export { PartnerLookup } from "./lookup-entrypoint"
export { checkProgram, type LookColors, type LookConfig, type ProductConfig, type ProgramConfig } from "./config"
export type { Env, SendEmail } from "./env"
export type { ReferralPartner } from "./lookup"
export { resend } from "./resend"

export interface ProgramOptions<E extends Env = Env> {
  /**
   * Sends the program's email through another service instead of Cloudflare's. Given the Worker's
   * env, it returns an object whose send() delivers one message or throws. resend is one.
   */
  email?: (env: E) => SendEmail
}

/**
 * Returns the Worker for a program. The config is validated here, as the Worker loads, so a
 * bad one fails the deploy instead of the first request.
 */
export function createProgram<E extends Env = Env>(
  config: ProgramConfig,
  options: ProgramOptions<E> = {},
): typeof service {
  configure(config)
  const { email } = options
  if (!email) return service
  // Called at each send, where an error is logged like any failed send: a mistake in it
  // can't stop webhooks and the rest of the service, which don't need email.
  const withEmail = (env: Env): Env => ({ ...env, EMAIL: { send: async (message) => email(env as E).send(message) } })
  return {
    fetch: (req, env, ctx) => service.fetch(req, withEmail(env), ctx),
    scheduled: (controller, env, ctx) => service.scheduled(controller, withEmail(env), ctx),
  }
}
