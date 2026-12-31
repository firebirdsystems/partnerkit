/**
 * An in-memory stand-in for D1 on Node's built-in SQLite, running the real
 * schema (schema/).
 */
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import type { D1Database, D1PreparedStatement, D1Result } from "../../src/d1"

const MIGRATIONS = path.resolve(import.meta.dirname, "../../schema")

function toSqlValue(value: unknown): SQLInputValue {
  // D1 rejects undefined instead of storing NULL (tests/integration checks this).
  if (value === undefined) throw new TypeError("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'")
  if (typeof value === "boolean") return value ? 1 : 0
  return value as SQLInputValue
}

function currentSchema(): DatabaseSync {
  const raw = new DatabaseSync(":memory:")
  raw.exec("PRAGMA foreign_keys = ON")
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    raw.exec(readFileSync(path.join(MIGRATIONS, file), "utf8"))
  }
  return raw
}

/** An empty database with the current schema, or the one given. */
export function createD1(raw = currentSchema()): D1Database & { raw: DatabaseSync } {
  let batchFailed = false

  function statement(sql: string, params: SQLInputValue[] = []): D1PreparedStatement {
    return {
      bind: (...values) => statement(sql, values.map(toSqlValue)),
      first: async <T>() => (raw.prepare(sql).get(...params) as T | undefined) ?? null,
      all: async <T>() => ({ results: raw.prepare(sql).all(...params) as T[] }),
      run: async <T>() => {
        try {
          const stmt = raw.prepare(sql)
          if (stmt.columns().length === 0) {
            return { results: [], meta: { changes: Number(stmt.run(...params).changes) } }
          }
          return { results: stmt.all(...params) as T[], meta: { changes: 0 } }
        } catch (err) {
          batchFailed = true
          throw err
        }
      },
    }
  }

  return {
    raw,
    prepare: (sql) => statement(sql),
    batch: async <T>(statements: D1PreparedStatement[]) => {
      // As D1 does (tests/integration checks this).
      if (statements.length === 0) throw new Error("D1_ERROR: No SQL statements detected.")
      raw.exec("BEGIN")
      batchFailed = false
      const results: D1Result<T>[] = []
      try {
        for (const s of statements) results.push(await s.run<T>())
      } catch (err) {
        raw.exec("ROLLBACK")
        throw err
      }
      raw.exec(batchFailed ? "ROLLBACK" : "COMMIT")
      return results
    },
  }
}
