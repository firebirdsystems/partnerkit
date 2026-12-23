/** Turns the config's look into the pages' colors, logo and extra CSS. */

import type { LookColors, LookConfig } from "./config"

const DARK: Required<LookColors> = {
  background: "#0d0d0f",
  card: "#161619",
  border: "#2a2a2f",
  text: "#e8e8ec",
  muted: "#888899",
  accent: "#f97316",
  onAccent: "#111111",
  error: "#ef4444",
}
const LIGHT: Required<LookColors> = {
  background: "#ffffff",
  card: "#f5f5f7",
  border: "#d8d8de",
  text: "#18181b",
  muted: "#5c5c68",
  accent: "#b93c0a",
  onAccent: "#ffffff",
  error: "#b91c1c",
}

export const COLOR_NAMES = Object.keys(DARK) as (keyof LookColors)[]
export const HEX_COLOR = /^#[0-9a-f]{6}$/i

/** WCAG relative luminance of a #rrggbb color. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** Near-black or white, whichever is easier to read on the color. */
export function readableOn(hex: string): string {
  const l = luminance(hex)
  return (l + 0.05) / (luminance("#111111") + 0.05) >= 1.05 / (l + 0.05) ? "#111111" : "#ffffff"
}

export const isSvg = (url: string) => /\.svgz?$/i.test(new URL(url).pathname)

/** Every color, from the config or else the scheme. */
export function palette(look: LookConfig = {}): Required<LookColors> {
  const c = { ...(look.scheme === "light" ? LIGHT : DARK) }
  for (const name of COLOR_NAMES) c[name] = look.colors?.[name] ?? c[name]
  if (look.colors?.accent && !look.colors.onAccent) c.onAccent = readableOn(look.colors.accent)
  return c
}

/** The :root rule that every other rule takes its colors from. */
export function lookColors(look: LookConfig = {}): string {
  const scheme = look.scheme ?? "dark"
  const c = palette(look)
  return `:root { color-scheme: ${scheme}; --bg:${c.background}; --card:${c.card}; --border:${c.border}; --text:${c.text}; --muted:${c.muted}; --accent:${c.accent}; --on-accent:${c.onAccent}; --bad:${c.error}; }`
}
