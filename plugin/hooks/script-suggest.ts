// deck's side of the script suggestions scan (skills/claude-audit/script_suggest.py): it starts the scan
// detached at session start and once an hour while the session stays open, at most once a day (a stamp
// under <claudeDir>/claude-deck; the scan's own flock keeps two sessions' runs apart), and reads its
// suggestions.json (the tools tab's rows, the band's ✦ after each hourly check and decide). Every path
// and id goes to the command as its own argument, never into shell text.
import type { EngineInterface } from 'claude-code'

import { claudeDir, isObject } from './config'
import { cut } from './grid'
import { logError } from './health-log'
import { bump } from './redraw'
import { runAtRoot } from './run'

/** A scan at most once a day; a check an hour, so a session open for days still scans daily. */
export const EVERY_MS = 86_400_000
export const CHECK_MS = 3_600_000
/** `$0` the script, `$@` its arguments: sh returns once the scan is forked, its output to /dev/null (model-econ.ts DETACHED). */
const DETACHED = 'nohup python3 "$0" "$@" >/dev/null 2>&1 &'
/** The scan's ids: 10 hex of a sha1. Anything else is no id, so no flag or shell text reaches a command. */
const ID = /^[0-9a-f]{10}$/

/** One suggestions.json item, without its sample and lines; worth: the scan found it worth a Make. */
export type Suggestion = { id: string; count: number; sessions: number; tokens: number; skill: string | null; head: string; last_seen: string; worth: boolean }
/** One suggestions.json `unused` entry: a made script not used within the scan's UNUSED_DAYS. */
export type Unused = { id: string; path: string; uses: number; last_used: string | null }

const counted = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0

/** The items of suggestions.json; null for no JSON or no `items` array. An item in another shape is skipped. */
export function parseSuggestions(text: string): Suggestion[] | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(value) || !Array.isArray(value.items)) return null
  const items: Suggestion[] = []
  for (const it of value.items as unknown[]) {
    if (!isObject(it) || typeof it.id !== 'string' || !ID.test(it.id)) continue
    if (!counted(it.count) || !counted(it.sessions) || !counted(it.tokens)) continue
    if ((it.skill !== null && typeof it.skill !== 'string') || typeof it.head !== 'string' || typeof it.last_seen !== 'string') continue
    items.push({ id: it.id, count: it.count, sessions: it.sessions, tokens: it.tokens, skill: it.skill as string | null, head: it.head, last_seen: it.last_seen, worth: it.worth === true })
  }
  return items
}

/** suggestions.json's `unused` list; [] for no JSON or no array. An entry in another shape is skipped. */
export function parseUnused(text: string): Unused[] {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return []
  }
  if (!isObject(value) || !Array.isArray(value.unused)) return []
  const out: Unused[] = []
  for (const u of value.unused as unknown[]) {
    if (!isObject(u) || typeof u.id !== 'string' || !ID.test(u.id) || typeof u.path !== 'string' || !counted(u.uses)) continue
    if (u.last_used !== null && typeof u.last_used !== 'string') continue
    out.push({ id: u.id, path: u.path, uses: u.uses, last_used: u.last_used as string | null })
  }
  return out
}

/** The deck icon's mark: ✦ when a suggestion is worth a Make, else nothing. */
export function bandMark(items: Suggestion[] | null): string {
  return items?.some(s => s.worth) ? '✦' : ''
}

/** True when the stamp holds no number, lies in the future (clock set back), or EVERY_MS has passed since it. */
export function due(stampText: string, now: number): boolean {
  const last = Number(stampText)
  return stampText.trim() === '' || !Number.isFinite(last) || last > now || now - last >= EVERY_MS
}

/** `7× · 4 sessions · ~2.1K tok · sdd`: tokens from 1000 on in K, `no skill` without one. */
export function hint(s: Suggestion): string {
  const tokens = s.tokens < 1000 ? String(s.tokens) : `${(s.tokens / 1000).toFixed(1)}K`
  return `${s.count}× · ${s.sessions} session${s.sessions === 1 ? '' : 's'} · ~${tokens} tok · ${s.skill ?? 'no skill'}`
}

/** The tools tab's row label: the head cut to HEAD_MAX with a trailing …; its own grid column, wider than LABEL_MAX. */
export const HEAD_MAX = 38
export function rowLabel(s: Suggestion): string {
  return cut(s.head, HEAD_MAX)
}

// Declarations, not arrows: the hooks loader follows $ past an import only into a function declaration.
function script($: EngineInterface): string {
  return `${$.plugin.root}/skills/claude-audit/script_suggest.py`
}

/** Starts the scan detached when the stamp is due, the stamp written first; resolves when sh returns. */
export async function startScriptSuggest($: EngineInterface): Promise<void> {
  const stamp = `${await claudeDir($)}/claude-deck/script-suggest.stamp`
  if (!due(await $.fs.read(stamp).catch(() => ''), Date.now())) return
  await $.fs.write(stamp, String(Date.now()))
  const ran = await runAtRoot($, ['sh', '-c', DETACHED, script($), 'run'])
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `sh: exit code ${ran.exitCode}`)
}

let watching = false
// The band's mark as the last read of suggestions.json found it.
let worthMark = ''

/** The band's mark as the last refresh found it; no read. */
export function bandWorthMark(): string {
  return worthMark
}

/** Reads suggestions.json again for the band's mark; the panel is bumped only when it changes. Never rejects. */
async function refreshWorthMark($: EngineInterface): Promise<void> {
  try {
    const mark = bandMark(await readSuggestions($))
    if (mark === worthMark) return
    worthMark = mark
    bump($, 'panel')
  } catch (err) {
    logError($, `deck: the script suggestions mark: ${err}`)
  }
}

/** One start now, then one check every CHECK_MS in this process, each followed by a mark refresh; a failed start goes to the error log. */
export function startScriptSuggestWatch($: EngineInterface): void {
  const start = (): void =>
    void startScriptSuggest($)
      .catch((err: unknown) => logError($, `deck: the script suggestions scan: ${err}`))
      .then(() => refreshWorthMark($))
  start()
  if (watching) return
  watching = true
  $.clock.every(CHECK_MS, start)
}

/** suggestions.json's text; '' when missing. */
async function suggestionsText($: EngineInterface): Promise<string> {
  return $.fs.read(`${await claudeDir($)}/claude-deck/script-suggest/suggestions.json`).catch(() => '')
}

/** suggestions.json's items; null when missing, half-written or not a scan. */
export async function readSuggestions($: EngineInterface): Promise<Suggestion[] | null> {
  return parseSuggestions(await suggestionsText($))
}

/** suggestions.json's unused made scripts; [] when missing or half-written. */
export async function readUnused($: EngineInterface): Promise<Unused[]> {
  return parseUnused(await suggestionsText($))
}

/** Records Reject or Make for a suggestion (script_suggest.py decide), then refreshes the band's mark; rejects on a bad id or a failed run. */
export async function decideSuggestion($: EngineInterface, id: string, status: 'rejected' | 'made'): Promise<void> {
  if (!ID.test(id)) throw new Error(`${JSON.stringify(id)} is not a suggestion id`)
  const ran = await runAtRoot($, ['python3', script($), 'decide', id, status])
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `script_suggest.py decide: exit code ${ran.exitCode}`)
  await refreshWorthMark($)
}
