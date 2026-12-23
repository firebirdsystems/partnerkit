import { vi } from "vitest"
import type { Harness } from "./portal-harness"

/**
 * Runs hook once, just before the first statement whose SQL starts with
 * prefix: another request changing things after this one has read them.
 * Returns a function that tells whether the hook ran, so a test can't pass
 * because the statement was reworded.
 */
export function raceBefore(h: Harness, prefix: string, hook: () => void): () => boolean {
  const real = h.env.DB!
  let done = false
  h.env = {
    ...h.env,
    DB: {
      ...real,
      prepare(sql) {
        if (!done && sql.startsWith(prefix)) {
          done = true
          hook()
        }
        return real.prepare(sql)
      },
    },
  }
  return () => done
}

/**
 * Posts to a sign-in or email-change link twice at once: both requests read the
 * link as unused before either spends it, at the same clock reading.
 */
export async function useTwiceAtOnce(h: Harness, path: string): Promise<Response[]> {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
  try {
    const real = h.env.DB!
    let arrived = 0
    let release!: () => void
    const bothRead = new Promise<void>((r) => (release = r))
    let queue = Promise.resolve<unknown>(null)
    h.env = {
      ...h.env,
      DB: {
        prepare(sql) {
          const s = real.prepare(sql)
          if (!sql.includes("l.new_email")) return s
          return {
            ...s,
            bind: (...v: unknown[]) => {
              const b = s.bind(...v)
              return {
                ...b,
                first: async <T>() => {
                  const r = await b.first<T>()
                  if (++arrived === 2) release()
                  await bothRead
                  return r
                },
              }
            },
          }
        },
        // D1 runs batches one at a time.
        batch: (st) => (queue = queue.then(() => real.batch(st))) as never,
      },
    }
    return await Promise.all([h.post(path), h.post(path)])
  } finally {
    vi.useRealTimers()
  }
}
