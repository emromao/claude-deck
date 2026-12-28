// ~/.claude/settings.json as deck changes it: pure read and merge functions, the queue that runs every
// deck change of that file one after another (a per-process order; inFileLock adds the file's lock
// between sessions), and the writes of one key,
// of one `env` name, of one `permissions.deny` rule, of one model's `modelSettings` entry, of one
// envFlags row's names, of `permissions.defaultMode` and of one cache TTL key.
import type { EngineInterface } from 'claude-code'

import { claudeDir, isObject, saveSetting, storedValue, writable } from './config'
import { logError } from './health-log'
import { ensureDir, fileSign, runAtRoot, withFileLock, writeWhole } from './run'

const SKIP_PROMPT = 'skipDangerousModePermissionPrompt'
// deck's config key: true while the skip key in settings.json is one deck wrote.
export const SKIP_WRITTEN = 'claude.permissionMode.skipPromptWritten'

// The settings file's steps, one after another; a failed step does not stop the next.
let queue: Promise<unknown> = Promise.resolve()

// shortcut: 1 copy, from before this process's first edit; a second session replaces it. Upgrade to dated copies when one is lost.
let firstEdit = true

/**
 * One read-merge-write of ~/.claude/settings.json for a step of inFileLock, whose `mine` it takes:
 * `merge` makes the new text from the one read (undefined writes nothing). Claude Code writes the file
 * without deck's lock: when it changed since the read, it is read and merged again, 3 tries in all, then this throws.
 */
export async function writeSettings($: EngineInterface, mine: () => Promise<void>, merge: (text: string | undefined) => string | undefined | Promise<string | undefined>): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    const sign = await fileSign($, await settingsPath($))
    const { path, text } = await readSettings($)
    const merged = await merge(text)
    if (merged === undefined) return
    await keepFirst($, path)
    let changed = false
    try {
      return await writeWhole($, path, merged, async () => {
        await mine()
        changed = (await fileSign($, path)) !== sign
        if (changed) throw new Error('~/.claude/settings.json changed during each of 3 tries; nothing written')
      })
    } catch (err) {
      if (!changed || tries === 3) throw err
    }
  }
}

/** The copy of the settings file before this process's first edit of it (firstEdit). */
async function keepFirst($: EngineInterface, path: string): Promise<void> {
  if (firstEdit) {
    firstEdit = false
    try {
      if (await $.fs.exists(path)) {
        const dir = `${await claudeDir($)}/claude-deck`
        await ensureDir($, dir)
        // Copied beside the target, then renamed: a failed copy leaves the older one whole.
        const copy = await runAtRoot($, ['sh', '-c', 'cp -p -- "$1" "$2.tmp" && mv -f -- "$2.tmp" "$2"', 'sh', path, `${dir}/settings.json.before-edit`], { timeoutMs: 5000 })
        if (copy.exitCode !== 0) throw new Error(copy.stderr.trim() || `cp: exit code ${copy.exitCode}`)
      }
    } catch (err) {
      logError($, `deck: settings: could not back up ${path}: ${err}`)
    }
  }
}

/** A JSON object's text as the object; a missing file (`undefined`) reads as {}; anything else is undefined. */
export function parseObject(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** parseObject for a file deck writes back whole: one holding a number JSON.stringify cannot write again is undefined too. */
export function parseWritable(text: string | undefined): Record<string, unknown> | undefined {
  const settings = parseObject(text)
  return settings !== undefined && writable(settings) ? settings : undefined
}

/**
 * `node` with the value at the key path set, or removed for `undefined` (a parent object left empty
 * goes too); undefined when a parent on the path is there but no JSON object.
 */
function mergeAt(node: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> | undefined {
  const [key = '', ...rest] = path
  // JSON.stringify leaves out a key whose value is undefined; a kept key keeps its place.
  if (rest.length === 0) return { ...node, [key]: value }
  const had = node[key] === undefined ? {} : node[key]
  if (!isObject(had)) return undefined
  const child = mergeAt(had, rest, value)
  if (child === undefined) return undefined
  return { ...node, [key]: Object.values(child).some(one => one !== undefined) ? child : undefined }
}

/** The settings file with `key` set, or removed for `undefined`, a dotted key a path (`worktree.baseRef`: `baseRef` of `worktree`); undefined when it, or a parent on the path, is no JSON object. */
export function mergeSetting(text: string | undefined, key: string, value: unknown): string | undefined {
  const settings = parseWritable(text)
  const merged = settings === undefined ? undefined : mergeAt(settings, key.split('.'), value)
  return merged === undefined ? undefined : `${JSON.stringify(merged, null, 2)}\n`
}

/**
 * The settings file with one `env` name set, or removed for `undefined` (an `env` left empty goes),
 * every other name and key kept; undefined when the file, or its `env`, is no JSON object.
 */
export function mergeEnv(text: string | undefined, name: string, value: string | undefined): string | undefined {
  // An env that is there as null is no object: it stays, as one that is a list.
  const settings = parseWritable(text)
  const had = settings?.env === undefined ? {} : settings.env
  if (!isObject(had)) return undefined
  const env = Object.fromEntries(Object.entries({ ...had, [name]: value }).filter(([, one]) => one !== undefined))
  return mergeSetting(text, 'env', Object.keys(env).length > 0 ? env : undefined)
}

/**
 * The settings file with one rule added to, or removed from, `permissions.deny`: `on` adds `rule`
 * once at the end when missing, `!on` removes every copy; an emptied `deny` goes, then an emptied
 * `permissions`; every other key and rule stays in order; undefined when the file is no JSON object.
 */
export function mergeDeny(text: string | undefined, rule: string, on: boolean): string | undefined {
  const settings = parseWritable(text)
  if (settings === undefined) return undefined
  const { permissions: had = {} } = settings
  if (!isObject(had)) return undefined
  const { deny = [] } = had
  if (!Array.isArray(deny)) return undefined
  const rules = on ? (deny.includes(rule) ? deny : [...deny, rule]) : deny.filter(one => one !== rule)
  const others = Object.fromEntries(Object.entries(had).filter(([key]) => key !== 'deny'))
  const permissions =
    rules.length === 0 && Object.keys(others).length === 0
      ? undefined // an emptied deny and permissions go; JSON.stringify drops a key whose value is undefined
      : { ...others, ...(rules.length > 0 ? { deny: rules } : {}) }
  return `${JSON.stringify({ ...settings, permissions }, null, 2)}\n`
}

/**
 * The settings file with one model's `modelSettings.<id>.effortLevel` set, or removed for
 * `undefined` (an emptied model entry goes, then an emptied `modelSettings`); every other key of the
 * model and every other model id stays in order; undefined when the file is no JSON object.
 */
export function mergeModelEffort(text: string | undefined, id: string, value: string | undefined): string | undefined {
  const settings = parseWritable(text)
  const merged = settings === undefined ? undefined : mergeAt(settings, ['modelSettings', id, 'effortLevel'], value)
  return merged === undefined ? undefined : `${JSON.stringify(merged, null, 2)}\n`
}

/**
 * The settings file with `permissions.defaultMode` set, or removed for `undefined` (an emptied
 * `permissions` goes), every other key kept, and whether deck owns the skip key after it: bypass
 * writes `skipDangerousModePermissionPrompt: true` when absent (deck owns it then); leaving bypass
 * removes it only when deck owns it. Undefined when the file, or its `permissions`, is no JSON object.
 */
export function mergePermissionMode(text: string | undefined, mode: string | undefined, owned: boolean): { text: string; owned: boolean } | undefined {
  const settings = parseWritable(text)
  if (settings === undefined) return undefined
  const had = settings.permissions ?? {}
  if (!isObject(had)) return undefined
  const permissions: Record<string, unknown> = { ...had, defaultMode: mode }
  if (mode === undefined) delete permissions.defaultMode
  const next: Record<string, unknown> = { ...settings, permissions: Object.keys(permissions).length > 0 ? permissions : undefined }
  let mine = owned
  if (mode === 'bypassPermissions' && !(SKIP_PROMPT in settings)) {
    next[SKIP_PROMPT] = true
    mine = true
  } else if (mode !== 'bypassPermissions' && owned) {
    if (next[SKIP_PROMPT] === true) delete next[SKIP_PROMPT]
    mine = false
  }
  return { text: `${JSON.stringify(next, null, 2)}\n`, owned: mine }
}

/** Runs `step` after every earlier step of this process, so a read-decide-write sees the one before it. */
export function inSettingsQueue<T>(step: () => Promise<T>): Promise<T> {
  const run = queue.then(step)
  queue = run.catch(() => undefined)
  return run
}

/**
 * Runs `step` in the queue holding `<file>.lock.d` (withFileLock), so another session's
 * read-decide-write of the same file cannot land between this step's read and its write; `file`
 * defaults to the settings file. `step` gets the lock's `mine`, for its writes. It must not take the same file's lock again.
 */
export function inFileLock<T>($: EngineInterface, step: (mine: () => Promise<void>) => Promise<T>, file?: string): Promise<T> {
  return inSettingsQueue(async () => withFileLock($, `${file ?? (await settingsPath($))}.lock.d`, step))
}

/** ~/.claude/settings.json's path; a set CLAUDE_CONFIG_DIR moves it to <dir>/settings.json. */
export async function settingsPath($: EngineInterface): Promise<string> {
  return `${await claudeDir($)}/settings.json`
}

/** The settings file's path (settingsPath) and text, undefined when there is no file. */
export async function readSettings($: EngineInterface): Promise<{ path: string; text: string | undefined }> {
  const path = await settingsPath($)
  return { path, text: (await $.fs.exists(path)) ? await $.fs.read(path) : undefined }
}

/** Sets one key of ~/.claude/settings.json in the locked queue (inFileLock), every other key kept; a file that is no JSON object stays. */
export async function writeSetting($: EngineInterface, key: string, value: unknown): Promise<void> {
  await inFileLock($, mine => writeSettings($, mine, text => {
    const merged = mergeSetting(text, key, value)
    if (merged === undefined) throw new Error(`~/.claude/settings.json${key.includes('.') ? `, or its ${key.split('.')[0]}` : ''}, is not a JSON object; nothing changed`)
    return merged
  }))
}

/** Sets one `env` name of ~/.claude/settings.json in the queue (undefined removes it), every other name and key kept. */
export async function writeEnv($: EngineInterface, name: string, value: string | undefined): Promise<void> {
  await inFileLock($, mine => writeSettings($, mine, text => {
    const merged = mergeEnv(text, name, value)
    if (merged === undefined) throw new Error('~/.claude/settings.json, or its env, is not a JSON object; nothing changed')
    return merged
  }))
}

/** Adds one rule to, or removes it from, `permissions.deny` of ~/.claude/settings.json in the queue. */
export async function writeDeny($: EngineInterface, rule: string, on: boolean): Promise<void> {
  await inFileLock($, mine => writeSettings($, mine, text => {
    const merged = mergeDeny(text, rule, on)
    if (merged === undefined) throw new Error('~/.claude/settings.json is not a JSON object; nothing changed')
    return merged
  }))
}

/** Sets `modelSettings.<id>.effortLevel` of each id in ~/.claude/settings.json in the queue (undefined removes it). */
export async function writeModelEffort($: EngineInterface, ids: readonly string[], value: string | undefined): Promise<void> {
  await inFileLock($, mine => writeSettings($, mine, text => {
    let merged = text
    // Stop at the first refusal, as writeEnvFlags does.
    for (const id of ids) {
      merged = mergeModelEffort(merged, id, value)
      if (merged === undefined) break
    }
    if (merged === undefined) throw new Error('~/.claude/settings.json is not a JSON object; nothing changed')
    return merged
  }))
}

/** Sets every name of an envFlags row to "1" in `env`, or removes them all, in the queue. */
export async function writeEnvFlags($: EngineInterface, names: readonly string[], on: boolean): Promise<void> {
  await inFileLock($, mine => writeSettings($, mine, text => {
    let merged = text
    // Stop at the first refusal: mergeEnv(undefined) would start a new file and drop every other key.
    for (const name of names) {
      merged = mergeEnv(merged, name, on ? '1' : undefined)
      if (merged === undefined) break
    }
    if (merged === undefined) throw new Error('~/.claude/settings.json, or its env, is not a JSON object; nothing changed')
    return merged
  }))
}

/**
 * Sets `permissions.defaultMode` of ~/.claude/settings.json in the queue (undefined removes it), the
 * skip key with it (mergePermissionMode). deck's marker is written before the settings file (taken
 * back when that write fails) and cleared after it, so a failed step never leaves a skip key deck
 * wrote unmarked, nor a marker for a skip key deck never wrote (after a failed write, the file says which).
 */
export async function writePermissionMode($: EngineInterface, mode: string | undefined): Promise<void> {
  await inFileLock($, async mine => {
    const owned = (await storedValue($, SKIP_WRITTEN)) === true
    let merged: { text: string; owned: boolean } | undefined
    let marked = false
    await writeSettings($, mine, async text => {
      merged = mergePermissionMode(text, mode, owned)
      if (merged === undefined) throw new Error('~/.claude/settings.json, or its permissions, is not a JSON object; nothing changed')
      // A second try can find the skip key there by another hand: the marker of the first goes again.
      const mark = merged.owned && !owned
      if (mark !== marked) await saveSetting($, SKIP_WRITTEN, mark ? true : undefined)
      marked = mark
      return merged.text
    }).catch(async (err: unknown) => {
      // A run timeout can fire after the rename landed: the file, not the error, says whether deck's skip key is there.
      const landed = await readSettings($).then(now => merged !== undefined && now.text === merged.text, () => false)
      if (marked && !landed) await saveSetting($, SKIP_WRITTEN, undefined)
      if (landed && merged?.owned === false && owned) await saveSetting($, SKIP_WRITTEN, undefined)
      throw err
    })
    if (merged?.owned === false && owned) await saveSetting($, SKIP_WRITTEN, undefined)
  })
}

/**
 * Sets one cache TTL key of ~/.claude/settings.json in the queue: `ttl` set, or removed for
 * `undefined`; a main row's `off` name is removed from `env` (an emptied `env` goes), never written:
 * deck does not turn caching off. One read-decide-write, the way writeEnvFlags runs.
 */
export async function writeCacheTtl($: EngineInterface, key: string, off: string | undefined, ttl: string | undefined): Promise<void> {
  await inFileLock($, mine => writeSettings($, mine, text => {
    let merged = mergeSetting(text, key, ttl)
    if (merged === undefined) throw new Error('~/.claude/settings.json is not a JSON object; nothing changed')
    if (off !== undefined) {
      merged = mergeEnv(merged, off, undefined)
      if (merged === undefined) throw new Error('~/.claude/settings.json, or its env, is not a JSON object; nothing changed')
    }
    return merged
  }))
}
