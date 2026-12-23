import { describe, expect, it } from "vitest"
import { TOKEN_PATTERN, base64url, base64urlBytes, newToken, sha256Hex } from "../src/tokens"

describe("base64url", () => {
  it("encodes without padding, in the URL-safe alphabet", () => {
    // 0xfb 0xff 0xbf is "+/+/" in standard base64.
    expect(base64url("\xfb\xff\xbf")).toBe("-_-_")
    expect(base64url("a")).toBe("YQ")
    expect(base64url("ab")).toBe("YWI")
    expect(base64url("abc")).toBe("YWJj")
  })

  it("decodes padded and unpadded input, URL-safe or not", () => {
    expect([...base64urlBytes("-_-_")]).toEqual([0xfb, 0xff, 0xbf])
    expect([...base64urlBytes("+/+/")]).toEqual([0xfb, 0xff, 0xbf])
    expect(new TextDecoder().decode(base64urlBytes("YQ"))).toBe("a")
    expect(new TextDecoder().decode(base64urlBytes("YQ=="))).toBe("a")
    expect(new TextDecoder().decode(base64urlBytes("YWI"))).toBe("ab")
    expect(new TextDecoder().decode(base64urlBytes("YWJj"))).toBe("abc")
    expect([...base64urlBytes("")]).toEqual([])
  })

  it("round-trips every byte value", () => {
    const binary = String.fromCharCode(...Array.from({ length: 256 }, (_, i) => i))
    expect(String.fromCharCode(...base64urlBytes(base64url(binary)))).toBe(binary)
  })

  it("throws on input that isn't base64", () => {
    expect(() => base64urlBytes("!!!!")).toThrow()
  })
})

describe("sha256Hex", () => {
  it("returns the lower-case hex digest", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  })
})

describe("newToken", () => {
  it("makes a 43-character base64url token from 32 random bytes", async () => {
    const { token } = await newToken()
    expect(token).toMatch(new RegExp(`^${TOKEN_PATTERN}$`))
    expect(base64urlBytes(token)).toHaveLength(32)
  })

  it("makes a different token each time", async () => {
    expect((await newToken()).token).not.toBe((await newToken()).token)
  })

  it("returns the token's hash with it", async () => {
    const { token, hash } = await newToken()
    expect(hash).toBe(await sha256Hex(token))
  })
})
