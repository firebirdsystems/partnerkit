export const DAY = 86_400

/** 15 Jan 2026, 10:00 UTC, in unix seconds. */
export const T0 = Date.UTC(2026, 0, 15, 10, 0, 0) / 1000

export const iso = (unix: number) => new Date(unix * 1000).toISOString()
