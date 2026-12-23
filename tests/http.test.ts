import { afterEach, describe, expect, it, vi } from "vitest"
import type { RateLimit } from "../src/env"
import { clientIp, json, readCapped, readForm, runAfterResponse, underRateLimit } from "../src/http"

afterEach(() => vi.restoreAllMocks())

describe("underRateLimit", () => {
  it("allows everything without a limiter", async () => {
    expect(await underRateLimit(undefined, "k")).toBe(true)
  })

  it("returns the limiter's answer for the key", async () => {
    const calls: string[] = []
    const limiter = (success: boolean): RateLimit => ({ limit: async ({ key }) => (calls.push(key), { success }) })
    expect(await underRateLimit(limiter(true), "ip:1")).toBe(true)
    expect(await underRateLimit(limiter(false), "ip:2")).toBe(false)
    expect(calls).toEqual(["ip:1", "ip:2"])
  })

  it("allows the request and logs when the limiter throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(
      await underRateLimit(
        {
          limit: async () => {
            throw new Error("outage")
          },
        },
        "k",
      ),
    ).toBe(true)
    expect(error).toHaveBeenCalledWith("[ratelimit] failed:", "outage")
  })
})

describe("clientIp", () => {
  it("reads CF-Connecting-IP", () => {
    expect(clientIp(new Request("https://x/", { headers: { "CF-Connecting-IP": "1.2.3.4" } }))).toBe("1.2.3.4")
  })

  it("is unknown without the header", () => {
    expect(clientIp(new Request("https://x/"))).toBe("unknown")
  })
})

describe("json", () => {
  it("builds a JSON response with the status and extra headers", async () => {
    const res = json({ a: 1 }, 418, { "X-Test": "y" })
    expect(res.status).toBe(418)
    expect(res.headers.get("Content-Type")).toBe("application/json")
    expect(res.headers.get("X-Test")).toBe("y")
    expect(await res.json()).toEqual({ a: 1 })
  })

  it("defaults to 200", () => {
    expect(json(null).status).toBe(200)
  })
})

function streamRequest(chunks: string[], headers: Record<string, string> = {}) {
  const enc = new TextEncoder()
  let cancelled = false
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]))
      else c.close()
    },
    cancel() {
      cancelled = true
    },
  })
  const req = new Request("https://x/", { method: "POST", body, headers, duplex: "half" } as RequestInit)
  return { req, cancelled: () => cancelled, read: () => i }
}

describe("readCapped", () => {
  it("reads a body up to the cap", async () => {
    expect(await readCapped(new Request("https://x/", { method: "POST", body: "hello" }), 5)).toBe("hello")
    expect(await readCapped(streamRequest(["ab", "cd"]).req, 4)).toBe("abcd")
  })

  it("is empty with no body", async () => {
    expect(await readCapped(new Request("https://x/"), 5)).toBe("")
  })

  it("refuses a Content-Length over the cap without reading", async () => {
    const s = streamRequest(["a"], { "Content-Length": "6" })
    expect(await readCapped(s.req, 5)).toBeNull()
  })

  it("reads a body whose Content-Length is exactly the cap", async () => {
    const ok = streamRequest(["abcde"], { "Content-Length": "5" })
    expect(await readCapped(ok.req, 5)).toBe("abcde")
  })

  it("cancels the stream once the body passes the cap", async () => {
    const s = streamRequest(["abc", "def", "ghi", "jkl"])
    expect(await readCapped(s.req, 5)).toBeNull()
    expect(s.cancelled()).toBe(true)
    expect(s.read()).toBeLessThan(4)
  })

  it("decodes multi-byte characters split across chunks", async () => {
    const bytes = new TextEncoder().encode("é")
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 1))
        c.enqueue(bytes.slice(1))
        c.close()
      },
    })
    const req = new Request("https://x/", { method: "POST", body, duplex: "half" } as RequestInit)
    expect(await readCapped(req, 10)).toBe("é")
  })
})

describe("readForm", () => {
  const post = (body: string, origin?: string) =>
    new Request("https://x/", { method: "POST", body, headers: origin ? { Origin: origin } : {} })

  it("refuses a foreign Origin", async () => {
    const res = await readForm(post("a=1", "https://evil.example"), ["https://ok.example"])
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(403)
    expect(await (res as Response).text()).toBe("Forbidden")
  })

  it("refuses a missing Origin", async () => {
    const none = await readForm(post("a=1"), ["https://ok.example"])
    expect((none as Response).status).toBe(403)
  })

  it("treats a missing Origin as the empty string", async () => {
    const empty = await readForm(post("a=1"), [""])
    expect(empty).not.toBeInstanceOf(Response)
  })

  it("refuses a body over 32 KiB", async () => {
    const res = await readForm(post(`a=${"x".repeat(32 * 1024)}`, "https://ok.example"), ["https://ok.example"])
    expect((res as Response).status).toBe(413)
    expect(await (res as Response).text()).toBe("Payload too large")
  })

  it("accepts a body of exactly 32 KiB", async () => {
    const fits = await readForm(post(`a=${"x".repeat(32 * 1024 - 2)}`, "https://ok.example"), ["https://ok.example"])
    expect(fits).not.toBeInstanceOf(Response)
  })

  it("returns trimmed fields, empty for missing ones", async () => {
    const field = await readForm(post("name=+Sam+Smith+&x=%20y", "https://b.example"), [
      "https://a.example",
      "https://b.example",
    ])
    if (field instanceof Response) throw new Error("refused")
    expect(field("name")).toBe("Sam Smith")
    expect(field("x")).toBe("y")
    expect(field("missing")).toBe("")
  })
})

describe("runAfterResponse", () => {
  it("hands a promise, or a function's promise, to waitUntil", async () => {
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }
    let ran = false
    runAfterResponse(ctx, "l", Promise.resolve(1))
    runAfterResponse(ctx, "l", async () => {
      ran = true
    })
    expect(pending).toHaveLength(2)
    await Promise.all(pending)
    expect(ran).toBe(true)
  })

  it("logs a failure under its label instead of rejecting", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const pending: Promise<unknown>[] = []
    runAfterResponse({ waitUntil: (p) => void pending.push(p) }, "[x] job", async () => {
      throw new Error("boom")
    })
    await expect(pending[0]).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith("[x] job failed:", "boom")
  })
})
