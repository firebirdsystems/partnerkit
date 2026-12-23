/** The parts of the D1 API this service uses, written out so the tests can run under Node. */

export interface D1Result<T = unknown> {
  results: T[]
  meta: { changes: number }
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
  run<T = unknown>(): Promise<D1Result<T>>
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement
  /** Runs the statements in one round trip, as one transaction. */
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>
}

/** True for D1's error on a UNIQUE or PRIMARY KEY conflict. */
export const isUniqueViolation = (err: unknown) => /UNIQUE constraint/i.test((err as Error)?.message ?? "")
