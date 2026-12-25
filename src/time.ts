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
  return { from: from?.toISOString(), to: to ? new Date(to.getTime() + DAY_MS).toISOString() : undefined }
}
