/** A Stripe event, and readers for its untyped fields. */

export interface StripeEvent {
  id: string
  type: string
  /** Unix seconds. */
  created: number
  livemode: boolean
  data: { object: Record<string, unknown> }
}

export const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null)

export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)

export const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null

/** Stripe sends a related object as either its id or the expanded object. */
export const idOf = (v: unknown): string | null => str(v) ?? str(obj(v)?.id)

export const unixToIso = (seconds: number) => new Date(seconds * 1000).toISOString()
