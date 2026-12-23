// The one piece of the Workers runtime this service imports, declared here instead of pulled
// from @cloudflare/workers-types (see env.ts). The tests alias the module to
// tests/helpers/cloudflare-workers.ts.
declare module "cloudflare:workers" {
  export abstract class WorkerEntrypoint<Env = unknown> {
    protected ctx: unknown
    protected env: Env
    constructor(ctx: unknown, env: Env)
  }
}
