// The leader key table: the prefix alt+a then one key changes the model, the chat mode, the effort,
// the todos, the cache warmer stop, opens the deck menu or toggles the band. Claude's
// keybindings take the chord form `meta+a <key>`; the status bar hints and the band's
// key row read the same rows, so one table feeds every consumer.
export const LEADER = 'alt+a'

export const LEADER_KEYS: readonly { key: string; action: string; hint: 'model' | 'mode' | 'effort' | 'todos' | 'band' | 'cache' | 'menu' }[] = [
  { key: 'm', action: 'chat:modelPicker', hint: 'model' },
  { key: 'o', action: 'chat:cycleMode', hint: 'mode' },
  { key: 'e', action: 'command:effort', hint: 'effort' },
  { key: 'y', action: 'app:toggleTodos', hint: 'todos' },
  // c: a spare engine action with no handler at the prompt, carried by the band's hidden button
  // (panel.tsx); u: the /deck command, as no other spare action reached a band button (Claude 2.1.325).
  { key: 'c', action: 'theme:toggleSyntaxHighlighting', hint: 'cache' },
  { key: 'u', action: 'command:deck', hint: 'menu' },
  { key: 'f', action: 'abovePrompt:toggle', hint: 'band' },
]

/** The table as a keybindings pair set: `meta+a <key>` → the action. */
export function chordPairs(): Record<string, string> {
  return Object.fromEntries(LEADER_KEYS.map(({ key, action }) => [`${LEADER.replace('alt+', 'meta+')} ${key}`, action]))
}
