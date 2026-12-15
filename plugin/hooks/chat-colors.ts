// The Layout tab's Chat boxes table: per chat item (`chat.<item>.<cell>` in the colors section,
// part "Chat boxes") text, text mouseover, background, background mouseover, text faded and background faded colors,
// which the chat's render hooks (register.tsx) draw with. An empty cell is the drawing without it.
// Contrast lift (chat.contrast) lifts a text cell to WCAG 4.5:1 against its fill; Mono (chat.mono)
// drops every cell.
import type { DeckConfigValues } from '../types'

/** The table's columns, in show order: each item's 6 cells. */
export const CHAT_CELLS = ['text', 'textHover', 'background', 'backgroundHover', 'textFaded', 'backgroundFaded'] as const
type ChatCell = (typeof CHAT_CELLS)[number]
/** One item's colors: a cell with no color is absent. */
export type ChatColors = Partial<Record<ChatCell, string>>

// The items that are no tool: their empty cells fall back to nothing.
const OWN_ITEMS: readonly string[] = ['user', 'assistant', 'summary', 'code', 'thinking', 'tools']
const TOOL_ITEMS: Readonly<Record<string, string>> = { Bash: 'bash', Read: 'read', Write: 'write', Edit: 'edit', MultiEdit: 'edit', Grep: 'search', Glob: 'search', Agent: 'agent' }

/** A reply block's background while the pointer is over it, when its Background mouseover cell is empty. */
export const HOVER = '#262626'

// WCAG AA for normal text.
const TEXT_CONTRAST = 4.5
const HEX = /^#[0-9a-f]{6}$/i
// The lifts worked out so far, by colour and fill: a drawing asks for the same few pairs on every row.
const lifted = new Map<string, string>()

const channels = (hex: string): number[] => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16))

/** A #rrggbb colour's WCAG relative luminance, 0 (black) to 1 (white). */
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map(v => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** The WCAG contrast ratio of two #rrggbb colours, 1 to 21, in either order. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/** `color` mixed `share` (0 to 1) of the way to `toward`: each channel moves alike, so the hue stays. */
function mix(color: string, toward: string, share: number): string {
  const to = channels(toward)
  return `#${channels(color).map((v, i) => Math.round(v + (to[i]! - v) * share).toString(16).padStart(2, '0')).join('')}`
}

/**
 * A text colour with at least 4.5:1 against `fill`: as it is when it passes (or either is no
 * #rrggbb), else mixed toward white or black, whichever stands out more on the fill, in steps of 2%
 * until it passes; the hue stays, the lightness moves.
 */
export function liftText(color: string, fill: string): string {
  if (!HEX.test(color) || !HEX.test(fill) || contrast(color, fill) >= TEXT_CONTRAST) return color
  const key = `${color}${fill}`
  const known = lifted.get(key)
  if (known !== undefined) return known
  const toward = contrast(fill, '#ffffff') >= contrast(fill, '#000000') ? '#ffffff' : '#000000'
  let share = 0
  while (share < 1 && contrast(mix(color, toward, share), fill) < TEXT_CONTRAST) share = Math.min(1, share + 0.02)
  const lift = mix(color, toward, share)
  lifted.set(key, lift)
  return lift
}

/** The table row a tool's rows draw with: its own, `mcp` for an MCP tool, else `other`. */
export function toolItem(tool: string): string {
  if (tool.startsWith('mcp__')) return 'mcp'
  return TOOL_ITEMS[tool] ?? 'other'
}

/**
 * An item's colors: each cell's own, a tool item's empty cell the Tools row's; an empty cell stays
 * absent. Mono: none. Contrast lift On: the Text cell lifted against the Background cell, else the
 * chat's own background (the base's: black for dark, white for light); the mouseover Text against
 * the Background mouseover cell, else the grey hover. The User message: against its Background
 * cells while Theme by deck is On (the box's theme fill), else the base. Text faded lifts against
 * Background faded when set, else the same fill as Text.
 */
export function chatColors(values: DeckConfigValues, item: string): ChatColors {
  if (values['chat.mono'] === true) return {}
  const cell = (of: string, name: ChatCell): string | undefined => {
    const value = values[`chat.${of}.${name}`]
    return typeof value === 'string' && value !== '' ? value : undefined
  }
  const colors: ChatColors = {}
  for (const name of CHAT_CELLS) {
    const value = cell(item, name) ?? (OWN_ITEMS.includes(item) ? undefined : cell('tools', name))
    if (value !== undefined) colors[name] = value
  }
  if (values['chat.contrast'] === false) return colors
  // shortcut: the terminal's own background is unknown, so black or white stands in; read it once the engine tells it.
  const base = values['colors.base'] === 'light' ? '#ffffff' : '#000000'
  // The User message box fills with the theme's userMessageBackground keys (its Background cells)
  // only while Theme by deck is On, else with Claude's own, unknown here; under the pointer it keeps its fill.
  const user = item === 'user'
  const themed = values['colors.enabled'] === true
  const fill = user && !themed ? base : (colors.background ?? base)
  const hoverFill = user ? (themed ? (colors.backgroundHover ?? fill) : base) : (colors.backgroundHover ?? HOVER)
  if (colors.text !== undefined) colors.text = liftText(colors.text, fill)
  if (colors.textHover !== undefined) colors.textHover = liftText(colors.textHover, hoverFill)
  if (colors.textFaded !== undefined) colors.textFaded = liftText(colors.textFaded, colors.backgroundFaded ?? fill)
  return colors
}
