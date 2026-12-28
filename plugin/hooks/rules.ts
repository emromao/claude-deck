// The rules switches (Coding rules, Peer messages): each writes deck's rules/*.md as
// <claude dir>/rules/deck-<name> (the claude dir is $CLAUDE_CONFIG_DIR when set, else ~/.claude),
// which Claude loads when a session reads a file their `paths:` match (a plugin cannot ship rule
// files). Pure functions, then the writes that run in the settings queue. A deck-named file is
// deck's when its sha256 is the one deck recorded in ~/.claude/claude-deck/rules.json when it last
// wrote it, or the shipped text's: only such a file is rewritten or removed; a changed one stays.
import type { EngineInterface } from 'claude-code'

import { claudeDirOf } from './config'
import { inSettingsQueue, parseObject } from './settings-file'
import { readOrNone, runAtRoot, withFileLock, writeWhole } from './run'

// Each switch's shipped names under the plugin's rules/, by its list key's last segment;
// installed as `deck-` + the name, a contract with any other installer of the same files, so a
// machine never loads two copies.
export const SWITCH_FILES: Readonly<Record<string, readonly string[]>> = {
  codingRules: ['coding.md', 'shell-scripts.md'],
  peerMessages: ['peer-messages.md'],
  consultRule: ['consult.md'],
}

// Every shipped name: the files a session-start refresh covers.
export const RULE_FILES: readonly string[] = Object.values(SWITCH_FILES).flat()

/** The file set of the switch a list row names (its key's last segment); an unknown switch has none. */
export function filesOf(key: string): readonly string[] {
  return SWITCH_FILES[key.slice(key.lastIndexOf('.') + 1)] ?? []
}

export type RuleMode = 'on' | 'off' | 'refresh'
export type RuleAction = 'write' | 'remove' | 'keep' | 'none'

/** What one deck-named file needs: `installed`, `recorded` and `shipped` are sha256s (installed absent: no file). */
export function ruleAction(mode: RuleMode, installed: string | undefined, recorded: string | undefined, shipped: string): RuleAction {
  if (installed === undefined) return mode === 'on' ? 'write' : 'none'
  if (installed !== recorded && installed !== shipped) return 'keep'
  if (mode === 'off') return 'remove'
  return installed === shipped ? 'none' : 'write'
}

/** rules.json's text as installed name → sha256; a missing or bad file, or a non-string value, records nothing. */
export function parseHashes(text: string | undefined): Record<string, string> {
  if (text === undefined) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  return Object.fromEntries(Object.entries(parsed).filter((pair): pair is [string, string] => typeof pair[1] === 'string'))
}

/** The text's sha256 as lowercase hex. */
export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** The error for the changed files Off kept, by path, with $HOME shown as ~: one or two files. */
export function keptMessage(paths: readonly string[], home: string): string {
  const shown = paths.map(path => (path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path)).join(' and ')
  return paths.length === 1
    ? `${shown} changed since deck wrote it: Off kept it; delete it by hand to drop it`
    : `${shown} changed since deck wrote them: Off kept them; delete them by hand to drop them`
}

/** $HOME (shown in the kept files' error) and the claude dir's rules and claude-deck folders. */
async function placesOf($: EngineInterface): Promise<{ home: string; claude: string; rules: string }> {
  const [home, claude] = await Promise.all([$.env.get('HOME'), $.env.get('CLAUDE_CONFIG_DIR')])
  if (!home) throw new Error('HOME is not set')
  const dir = claudeDirOf({ CLAUDE_CONFIG_DIR: claude, HOME: home })
  return { home, claude: dir, rules: `${dir}/rules` }
}

/** Whether the switch over `names` reads On: one of its deck-named files exists (the file is the state). */
export async function rulesOn($: EngineInterface, names: readonly string[]): Promise<boolean> {
  const { rules } = await placesOf($)
  const there = await Promise.all(names.map(name => $.fs.exists(`${rules}/deck-${name}`)))
  return there.includes(true)
}

/** Applies `mode` to the deck-named files of `names` and records what deck wrote; returns $HOME and the kept (changed) files' paths. */
async function applyRules($: EngineInterface, mode: RuleMode, names: readonly string[]): Promise<{ home: string; kept: string[] }> {
  const { home, claude, rules } = await placesOf($)
  const statePath = `${claude}/claude-deck/rules.json`
  return withFileLock($, `${statePath}.lock.d`, async mine => {
    const state = await readOrNone($, statePath)
    const hashes = parseHashes(state)
    const kept: string[] = []
    // This run's records: a hash set, or undefined for a record dropped.
    const changes: Record<string, string | undefined> = {}
    for (const name of names) {
      const installedName = `deck-${name}`
      const path = `${rules}/${installedName}`
      const shipped = await $.fs.read(`${$.plugin.root}/rules/${name}`)
      const shippedHash = await sha256(shipped)
      const text = await readOrNone($, path)
      const action = ruleAction(mode, text === undefined ? undefined : await sha256(text), hashes[installedName], shippedHash)
      if (action === 'write') {
        // $.fs.write makes the rules folder when it is missing.
        await writeWhole($, path, shipped, mine)
        changes[installedName] = shippedHash
      } else if (action === 'remove') {
        const removed = await runAtRoot($, ['rm', '-f', '--', path])
        if (removed.exitCode !== 0) throw new Error(removed.stderr.trim() || `could not remove ${path}`)
        changes[installedName] = undefined
      } else if (action === 'keep') kept.push(path)
    }
    if (Object.keys(changes).length === 0) return { home, kept }
    if (parseObject(state) === undefined) {
      // A file that does not parse is kept aside, as config.ts keeps config.json: never written over.
      const bad = `${statePath}.bad-${Date.now()}`
      await mine()
      const moved = await runAtRoot($, ['mv', '-f', '--', statePath, bad])
      if (moved.exitCode !== 0) throw new Error(`${statePath} does not parse, and it could not be kept as ${bad}: ${moved.stderr.trim()}`)
    }
    await writeWhole($, statePath, `${JSON.stringify({ ...hashes, ...changes }, null, 2)}\n`, mine)
    return { home, kept }
  })
}

/** Turns the rule files of `names` on or off in the settings queue; Off throws, naming each changed file it kept. */
export async function writeRules($: EngineInterface, on: boolean, names: readonly string[]): Promise<void> {
  const { home, kept } = await inSettingsQueue(() => applyRules($, on ? 'on' : 'off', names))
  if (!on && kept.length > 0) throw new Error(keptMessage(kept, home))
}

/** At session start: rewrites a deck file an upgrade changed; a changed or missing file stays as it is. */
export async function refreshRules($: EngineInterface): Promise<void> {
  await inSettingsQueue(() => applyRules($, 'refresh', RULE_FILES))
}
