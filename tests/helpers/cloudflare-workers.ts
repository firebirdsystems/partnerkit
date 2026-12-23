// Stands in for the runtime's `cloudflare:workers` module under Node (see
// vitest.config.ts), with only enough of WorkerEntrypoint to construct one.
export abstract class WorkerEntrypoint<Env = unknown> {
  protected ctx: unknown
  protected env: Env
  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx
    this.env = env
  }
}
