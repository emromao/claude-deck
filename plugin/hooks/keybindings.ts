// ~/.claude/keybindings.json as deck changes it: the key sets of the selection's switches (the 13
// Global bindings the prompt selection's borrowed actions hang on, select.tsx's ACTIONS; the 3
// Chat bindings; the 5 leader chords, leader.ts), read, merged and written: pure functions, and
// the write that runs in the settings queue. Claude refuses a file whose `bindings` is no array or whose blocks are no `{ context,
// bindings }` objects, so a merge refuses such a file too.
import type { EngineInterface } from 'claude-code'

import { claudeDir, isObject } from './config'
import { chordPairs } from './leader'
import { inSettingsQueue } from './settings-file'
import { backupFile, withFileLock, writeWhole } from './run'

const SCHEMA = 'https://www.schemastore.org/claude-code-keybindings.json'

// The keys and the band buttons' actions, one row of the README's table each: what the switch
// writes, and what Off takes back out.
export const TEXT_KEYS: Readonly<Record<string, string>> = {
  'ctrl+a': 'theme:editCustom',
  'ctrl+shift+left': 'help:dismiss',
  'ctrl+shift+right': 'attachments:next',
  'meta+c': 'footer:close',
  'meta+x': 'diff:dismiss',
  'meta+j': 'transcript:toggleShowAll',
  'meta+k': 'diff:previousSource',
  'meta+i': 'diff:previousFile',
  'meta+s': 'diff:nextFile',
  'ctrl+shift+home': 'attachments:previous',
  'ctrl+shift+end': 'attachments:exit',
  'meta+z': 'diff:nextSource',
  'meta+e': 'diff:back',
}

// The keys of the Chat context block: newline, submit, undo (action names from the 2.1.316 binary
// and the live keybindings.json). The band's toggle moved to the leader chords (leader.ts), which
// own `meta+a` and everything bound to it.
export const CHAT_KEYS: Readonly<Record<string, string>> = {
  'shift+enter': 'chat:newline',
  enter: 'chat:submit',
  'ctrl+z': 'chat:undo',
}

// The key sets a `keybindings` entry selects with its `target` ('text' when it names none): the
// pairs it writes and the context block they live in.
export const KEY_SETS: Readonly<Record<string, { keys: Readonly<Record<string, string>>; context: string }>> = {
  text: { keys: TEXT_KEYS, context: 'Global' },
  chat: { keys: CHAT_KEYS, context: 'Chat' },
  leader: { keys: chordPairs(), context: 'Chat' },
}

/** One keybindings entry's set: its `target`'s, the text keys when it names none or an unknown one. */
export function keySetOf(target: string | undefined): { keys: Readonly<Record<string, string>>; context: string } {
  return KEY_SETS[target ?? 'text'] ?? KEY_SETS.text!
}

// Pairs an earlier deck wrote and no set owns now: a merge in their context takes each out while
// it still holds deck's action, so an install that had them loses them on its next press.
const RETIRED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Chat: { 'meta+a': 'abovePrompt:toggle', 'meta+a a': 'chat:cycleMode', 'meta+a u': 'abovePrompt:toggle' },
}

// One bindings block; the objects stay the parsed file's own, so a merge mutates them in place.
type Block = { context: string; bindings: Record<string, unknown> }


/** The file as its parsed root and typed blocks; a missing file starts empty, a refused one gives undefined. */
function parseFile(text: string | undefined): { root: Record<string, unknown>; blocks: Block[] } | undefined {
  let root: Record<string, unknown> = { $schema: SCHEMA, bindings: [] }
  if (text !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return undefined
    }
    if (!isObject(parsed) || !Array.isArray(parsed.bindings)) return undefined
    root = parsed
  }
  const blocks: Block[] = []
  for (const block of root.bindings as unknown[]) {
    if (!isObject(block) || typeof block.context !== 'string' || !isObject(block.bindings)) return undefined
    blocks.push(block as Block)
  }
  return { root, blocks }
}

/** Whether the file turns every pair of `keys` on: for each, the value in the last `context` block
 *  that has it (Claude takes a repeated key's last value) is the set's action. Missing or refused: false. */
export function keysOn(text: string | undefined, keys: Readonly<Record<string, string>>, context: string): boolean {
  const file = parseFile(text)
  if (file === undefined) return false
  for (const [key, action] of Object.entries(keys)) {
    let value: unknown
    for (const block of file.blocks) {
      if (block.context === context && key in block.bindings) value = block.bindings[key]
    }
    if (value !== action) return false
  }
  return true
}

/** The file with the pairs of `keys` set in (on) or only those pairs taken out of (off) its
 *  `context` blocks, and deck's retired pairs taken out; undefined when the file is one Claude
 *  refuses, or (on) a key of the set or a chord's bare prefix is the user's own pair. Everything else stays, in order. */
export function mergeKeys(text: string | undefined, on: boolean, keys: Readonly<Record<string, string>>, context: string): string | undefined {
  const file = parseFile(text)
  if (file === undefined) return undefined
  // Off takes out only deck's values, so a user's value On overwrote would be lost: On refuses instead.
  if (on && userKey(text, keys, context) !== undefined) return undefined
  const { root, blocks } = file
  for (const block of blocks) {
    if (block.context !== context) continue
    for (const [key, action] of Object.entries(RETIRED[context] ?? {})) {
      if (block.bindings[key] === action) delete block.bindings[key]
    }
  }
  if (on) {
    // A chord `p k` needs `p` free: a `p` still bound (deck's retired pairs are gone above) is the
    // user's own pair, so the merge refuses and overwrites nothing.
    for (const key of Object.keys(keys)) {
      const space = key.indexOf(' ')
      if (space === -1) continue
      const prefix = key.slice(0, space)
      const holder = [...blocks].reverse().find(block => block.context === context && prefix in block.bindings)
      if (holder !== undefined) return undefined
    }
    // The last block of the context wins, so the pairs go there; with none, one is appended at the end.
    const last = [...blocks].reverse().find(block => block.context === context)
    if (last !== undefined) Object.assign(last.bindings, keys)
    else (root.bindings as unknown[]).push({ context, bindings: { ...keys } })
  } else {
    const kept: unknown[] = []
    for (const block of blocks) {
      if (block.context === context) {
        // A key the switch does not own (another action, or null) stays the user's.
        for (const [key, action] of Object.entries(keys)) {
          if (block.bindings[key] === action) delete block.bindings[key]
        }
        if (Object.keys(block.bindings).length === 0) continue
      }
      kept.push(block)
    }
    root.bindings = kept
  }
  return `${JSON.stringify(root, null, 2)}\n`
}

/** The first chord prefix of `keys` that the file binds alone in `context` (deck's retired pairs
 *  aside); undefined when every prefix is free or the file is refused. */
export function boundPrefix(text: string | undefined, keys: Readonly<Record<string, string>>, context: string): string | undefined {
  const file = parseFile(text)
  if (file === undefined) return undefined
  const retired = RETIRED[context] ?? {}
  for (const key of Object.keys(keys)) {
    const space = key.indexOf(' ')
    if (space === -1) continue
    const prefix = key.slice(0, space)
    const held = file.blocks.some(block => block.context === context && prefix in block.bindings && block.bindings[prefix] !== retired[prefix])
    if (held) return prefix
  }
  return undefined
}

/** The first key of `keys` the file binds in `context` to another value than the set's (the user's
 *  own action or null; deck's retired pairs aside); undefined when there is none or the file is refused. */
export function userKey(text: string | undefined, keys: Readonly<Record<string, string>>, context: string): string | undefined {
  const file = parseFile(text)
  if (file === undefined) return undefined
  const retired = RETIRED[context] ?? {}
  return Object.keys(keys).find(key =>
    file.blocks.some(block => block.context === context && key in block.bindings && block.bindings[key] !== keys[key] && block.bindings[key] !== retired[key]),
  )
}

export function textKeysOn(text: string | undefined): boolean {
  return keysOn(text, TEXT_KEYS, 'Global')
}

export function mergeTextKeys(text: string | undefined, on: boolean): string | undefined {
  return mergeKeys(text, on, TEXT_KEYS, 'Global')
}

export function chatKeysOn(text: string | undefined): boolean {
  return keysOn(text, CHAT_KEYS, 'Chat')
}

export function mergeChatKeys(text: string | undefined, on: boolean): string | undefined {
  return mergeKeys(text, on, CHAT_KEYS, 'Chat')
}

/** Sets or clears one key set's bindings of ~/.claude/keybindings.json in the settings queue; a file
 *  Claude would refuse stays, said in the thrown error. With `backup`, the file is copied aside first. */
export async function writeKeys($: EngineInterface, keys: Readonly<Record<string, string>>, context: string, on: boolean, backup = false): Promise<void> {
  await inSettingsQueue(() => writeKeysNow($, keys, context, on, backup))
}

/** writeKeys' read-merge-write for a caller already in the settings queue (a nested queue step would
 *  wait for itself), under the file's lock, so another session's write cannot land between them. */
export async function writeKeysNow($: EngineInterface, keys: Readonly<Record<string, string>>, context: string, on: boolean, backup: boolean): Promise<void> {
  const path = `${await claudeDir($)}/keybindings.json`
  await withFileLock($, `${path}.lock.d`, async () => {
    const text = (await $.fs.exists(path)) ? await $.fs.read(path) : undefined
    const merged = mergeKeys(text, on, keys, context)
    if (merged === undefined) {
      const taken = boundPrefix(text, keys, context)
      const own = userKey(text, keys, context)
      throw new Error(
        taken !== undefined
          ? `keybindings.json binds ${taken} to your own action, and deck's chords start with ${taken}; nothing changed`
          : own !== undefined
            ? `keybindings.json binds ${own} to your own action, and deck's keys use ${own}; nothing changed`
            : 'keybindings.json is not a keybindings file Claude reads; nothing changed',
      )
    }
    if (merged === text) return
    if (backup) await backupFile($, path)
    await writeWhole($, path, merged)
  })
}
