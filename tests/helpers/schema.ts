/**
 * Checks a value against one of the JSON Schemas in spec/. It supports only
 * the keywords those schemas use and reports any other keyword as a problem,
 * so a check is never skipped silently.
 */
import { readFileSync } from "node:fs"
import path from "node:path"

type Schema = Record<string, unknown>

const KNOWN = new Set([
  "$schema",
  "$defs",
  "title",
  "description",
  "type",
  "const",
  "enum",
  "pattern",
  "minimum",
  "maximum",
  "minLength",
  "minItems",
  "items",
  "properties",
  "required",
  "additionalProperties",
])

const typeOf = (v: unknown) =>
  v === null
    ? "null"
    : Array.isArray(v)
      ? "array"
      : typeof v === "number"
        ? Number.isInteger(v)
          ? "integer"
          : "number"
        : typeof v

export function loadSchema(name: string): Schema {
  return JSON.parse(
    readFileSync(path.resolve(import.meta.dirname, "../../spec", `${name}.schema.json`), "utf8"),
  ) as Schema
}

/** Returns what is wrong with value as "path: problem" lines; empty when it fits. */
export function problems(schema: Schema, value: unknown, at = "$"): string[] {
  const out: string[] = []
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) out.push(`${at}: the checker doesn't know "${k}"`)
  const t = typeOf(value)
  if (schema.type !== undefined) {
    const types = ([] as unknown[]).concat(schema.type)
    if (!types.includes(t) && !(t === "integer" && types.includes("number")))
      return [...out, `${at}: is ${t}, not ${types.join(" or ")}`]
  }
  if ("const" in schema && value !== schema.const) out.push(`${at}: is not ${JSON.stringify(schema.const)}`)
  if (schema.enum && !(schema.enum as unknown[]).includes(value))
    out.push(`${at}: ${JSON.stringify(value)} is not one of the values allowed`)
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern as string).test(value))
      out.push(`${at}: ${JSON.stringify(value)} doesn't match ${schema.pattern as string}`)
    if (typeof schema.minLength === "number" && value.length < schema.minLength) out.push(`${at}: is too short`)
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) out.push(`${at}: is below ${schema.minimum}`)
    if (typeof schema.maximum === "number" && value > schema.maximum) out.push(`${at}: is above ${schema.maximum}`)
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) out.push(`${at}: has too few items`)
    if (schema.items) value.forEach((v, i) => out.push(...problems(schema.items as Schema, v, `${at}[${i}]`)))
  }
  if (t === "object") {
    const o = value as Record<string, unknown>
    const props = (schema.properties ?? {}) as Record<string, Schema>
    for (const k of (schema.required ?? []) as string[]) if (!(k in o)) out.push(`${at}: lacks ${k}`)
    for (const [k, v] of Object.entries(o)) {
      if (props[k]) out.push(...problems(props[k], v, `${at}.${k}`))
      else if (schema.additionalProperties === false) out.push(`${at}: has ${k}, which the schema doesn't`)
    }
  }
  return out
}
