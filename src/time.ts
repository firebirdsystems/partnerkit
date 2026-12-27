export const now = () => new Date().toISOString()

export const MINUTE_MS = 60 * 1000
export const DAY_MS = 24 * 60 * MINUTE_MS

/** Parses from= and to= (YYYY-MM-DD, both inclusive) into ISO instants: from `from`, and before `to`. */
export function dateRange(q: URLSearchParams): { from?: string; to?: string } {
  const date = (k: string) => {
    const v = q.get(k) ?? ""
    return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v) : null
  }
  const from = date("from")
  const to = date("to")
  const after = to && new Date(to.getTime() + DAY_MS)
  // Past the year 9999 the text starts with "+", which sorts before every date. Nothing is that late anyway.
  return {
    from: from?.toISOString(),
    to: after && after.getUTCFullYear() <= 9999 ? after.toISOString() : undefined,
  }
}
