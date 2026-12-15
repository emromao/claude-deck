// The recency fade (layout.recencyFade): how far a row's text dims by its turn's age, and the
// theme token each fade level draws in. Pure; register.tsx binds rows to turns (compact.ts's
// turnIndexes) and hands the level to its text cells. Error red and hover fills never fade.
export type Fade = 0 | 1 | 2

/**
 * 0 for the current turn's rows, 1 for the previous turn's, 2 for anything older. A row no turn
 * knows is 0 while `live` (first drawn since the current turn began: the api read reaches it up
 * to a tick late, so dimming it would flash) or while no turn exists, else 2.
 */
export function fadeOf(rowTurn: number | undefined, currentTurn: number, enabled: boolean, live: boolean): Fade {
  if (!enabled) return 0
  if (rowTurn === undefined) return live || currentTurn < 0 ? 0 : 2
  const age = currentTurn - rowTurn
  return age <= 0 ? 0 : age === 1 ? 1 : 2
}

/**
 * The turn rows fade against: the newest the read holds, but the one before while a turn runs and
 * the read already holds it, so the previous turn dims only once the running turn ends.
 */
export function fadeRef(newest: number, heldRunning: boolean): number {
  return heldRunning ? newest - 1 : newest
}

/**
 * The turn of the person's prompt that `turn` follows: a woken turn (in `wakes`, one Claude Code
 * opened on its own) counts as the turn before it, so it fades and divides with its prompt.
 */
export function promptTurn(turn: number, wakes: readonly number[]): number {
  while (turn > 0 && wakes.includes(turn)) turn--
  return turn
}

/**
 * Whether a prompt of `rowTurn` (undefined: no read binds it) opens the reference turn with an
 * older turn above it: the oldest bright prompt, by its turn.
 */
export function opensRef(rowTurn: number | undefined, refTurn: number): boolean {
  return rowTurn !== undefined && rowTurn === refTurn && rowTurn >= 1
}

/**
 * The fade divider's character (layout.fadeDivider) over a prompt: only over the oldest bright
 * one with an older turn above (`top`), `-` with ASCII lines; none for `off`.
 */
export function dividerOf(top: boolean, choice: unknown, ascii: boolean): string | undefined {
  if (typeof choice !== 'string' || choice === 'off' || !top) return undefined
  return ascii ? '-' : choice
}

/** A colour as it reads at a fade level: 0 keeps it (a missing one stays missing), then the theme's dimmer tokens. */
export function tone(color: string | undefined, fade: Fade): string | undefined {
  return fade === 0 ? color : fade === 1 ? 'inactive' : 'subtle'
}
