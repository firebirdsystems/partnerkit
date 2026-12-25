/** Random tokens and the hashes stored in their place. */

/** Decodes base64url, padded or not. Throws on input that isn't base64. */
export function base64urlBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

/** Encodes a binary string (one char per byte) as unpadded base64url. */
export const base64url = (binary: string) => btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/** The shape of a token, checked before hashing it. */
export const TOKEN_PATTERN = "[A-Za-z0-9_-]{43}"

/** A random 256-bit token and the SHA-256 hex stored in its place. */
export async function newToken(): Promise<{ token: string; hash: string }> {
  const token = base64url(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  return { token, hash: await sha256Hex(token) }
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** Without the letters and digits that are easily mistaken for one another. */
const CLEAR_LETTERS = "abcdefghjkmnpqrstuvwxyz23456789"

export function randomLetters(length: number): string {
  // 31 letters: 248 is the largest multiple under 256, so none comes up more than another.
  let out = ""
  while (out.length < length)
    for (const byte of crypto.getRandomValues(new Uint8Array(16)))
      if (byte < 248 && out.length < length) out += CLEAR_LETTERS[byte % CLEAR_LETTERS.length]
  return out
}
