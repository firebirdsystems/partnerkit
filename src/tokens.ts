/** Random tokens and the hashes stored in their place. */

/** Decodes base64url, padded or not. Throws on input that isn't base64. */
export function base64urlBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

/** Encodes a binary string (one char per byte) as unpadded base64url. */
export const base64url = (binary: string) => btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/** The shape of a newToken token (32 random bytes as base64url), for checking one before hashing it. */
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
