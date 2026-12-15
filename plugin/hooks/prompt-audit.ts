// The Doctor Prompt card's data: the newest prompt-audit run of this checkout (the deck:prompt-audit
// skill's findings.json and manifest.json under <config>/claude-deck/prompt-audit/<slug>/), the due
// check against a fresh scope.py snapshot (settings model, file hashes, plugin versions — no model
// call), the card's rows and one finding's detail. Every failure becomes an error value the card
// shows as one row, never a throw out of the render (the health tab's rule).
import type { EngineInterface } from 'claude-code'

import { claudeDir, isObject } from './config'
import type { Detail } from './detail'
import { why } from './health-tab'
import type { DoctorRow } from './health-tab'
import { runAtRoot } from './run'
import { runDirs } from './tools-tab'
import { runTime } from './tools-tab'

/** The skill the card's Run starts; the deck command names carry the plugin prefix (tools-tab). */
export const PROMPT_AUDIT_COMMAND = 'deck:prompt-audit'

/** One finding of findings.json, the skill's shape; every field is validated before use. */
export type PromptFinding = { id: string; file: string; line: number; pattern: string; evidence: string; why: string;
  confidence: 'high' | 'medium' | 'low'; action: 'remove' | 'rewrite' | 'move' | 'add' | 'flag'; replacement?: string; plugin: boolean }

/** findings.json as the card reads it. */
export type PromptFindings = { at: string; model: string; scope: string[]; findings: PromptFinding[]; complete?: boolean }

/** A scope.py snapshot: the settings model, the scope files' sha256 and the installed plugin versions. */
export type ScopeSnapshot = { model: string | null; files: Record<string, string>; plugins: Record<string, string> }

/** One prompt-audit read: the newest run's findings and manifest, none yet, or why no run reads. */
export type PromptAuditRead = { findings: PromptFindings; manifest: ScopeSnapshot; dir: string } | { none: true } | { error: string }

/** The fresh scope snapshot the due check compares with, or why scope.py did not answer. */
export type ScopeNow = ScopeSnapshot | { error: string }

const CONFIDENCES: readonly string[] = ['high', 'medium', 'low']
const ACTIONS: readonly string[] = ['remove', 'rewrite', 'move', 'add', 'flag']

/** An error's message, an Error or not. */
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** A run file's text; undefined only when the file is not there (a run still being written) —
 *  any other read error (permission denied, a dir) throws. */
function readMaybe($: EngineInterface, path: string): Promise<string | undefined> {
  return $.fs.read(path).catch((err: unknown) => {
    if (String((err as { code?: unknown } | undefined)?.code ?? err).includes('ENOENT')) return undefined
    throw err
  })
}

/** Whether one finding holds every field the rows and the detail draw (a non-empty id and file, a
 *  finite line, a known confidence and action, a boolean plugin, a string replacement when there). */
function isFinding(value: unknown): value is PromptFinding {
  if (!isObject(value)) return false
  const fit = (choices: readonly string[], field: unknown) => typeof field === 'string' && choices.includes(field)
  return typeof value.id === 'string' && value.id !== '' && typeof value.file === 'string' && value.file !== '' &&
    typeof value.line === 'number' && Number.isFinite(value.line) &&
    typeof value.pattern === 'string' && typeof value.evidence === 'string' && typeof value.why === 'string' &&
    fit(CONFIDENCES, value.confidence) && fit(ACTIONS, value.action) &&
    typeof value.plugin === 'boolean' && (value.replacement === undefined || typeof value.replacement === 'string')
}

/** A findings.json text, or why it does not read: a finding without its fields draws garbage. */
export function parsePromptFindings(text: string): PromptFindings | string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return 'bad JSON'
  }
  if (!isObject(parsed)) return 'not an object'
  const { at, model, scope, findings, complete } = parsed
  if (typeof at !== 'string' || typeof model !== 'string') return 'at or model is not a string'
  if (!Array.isArray(scope) || !scope.every(one => typeof one === 'string')) return 'scope is not a string list'
  if (complete !== undefined && typeof complete !== 'boolean') return 'complete is not a boolean'
  if (!Array.isArray(findings)) return 'no findings array'
  const bad = findings.findIndex(one => !isFinding(one))
  if (bad !== -1) return `finding ${bad + 1} does not fit`
  return { at, model, scope: scope as string[], findings: findings as PromptFinding[], complete }
}

/** A manifest (a scope.py snapshot) text, or why it does not read. */
export function parseScope(text: string): ScopeSnapshot | string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return 'bad JSON'
  }
  if (!isObject(parsed)) return 'not an object'
  const { model, files, plugins } = parsed
  if (model !== null && typeof model !== 'string') return 'model is not a string or null'
  const hashes = (value: unknown, what: string): Record<string, string> | string => {
    if (!isObject(value)) return `${what} is not an object`
    for (const [key, one] of Object.entries(value)) if (typeof one !== 'string') return `${what}.${key} is not a hash string`
    return value as Record<string, string>
  }
  const scopedFiles = hashes(files, 'files')
  if (typeof scopedFiles === 'string') return scopedFiles
  const scopedPlugins = hashes(plugins, 'plugins')
  if (typeof scopedPlugins === 'string') return scopedPlugins
  return { model, files: scopedFiles, plugins: scopedPlugins }
}

/** The checkout root as the run dir names it: each non-alphanumeric character becomes `-` (scope.py's slug). */
export function projectSlug(root: string): string {
  return root.replace(/[^A-Za-z0-9]/g, '-')
}

/** The first due reason, in the card's order; `''` when the fresh snapshot matches the run's. The
 *  model compares with any context suffix (`[1m]`) stripped; a null model is skipped, never `model
 *  changed (null → …)`. */
export function dueReason(then: ScopeSnapshot, now: ScopeSnapshot): string {
  const cut = (model: string) => model.replace(/\[.*\]$/, '')
  const oldModel = then.model === null ? null : cut(then.model)
  const newModel = now.model === null ? null : cut(now.model)
  if (oldModel !== null && newModel !== null && oldModel !== newModel) return `model changed (${oldModel} → ${newModel})`
  let files = 0
  for (const key of new Set([...Object.keys(then.files), ...Object.keys(now.files)])) if (then.files[key] !== now.files[key]) files += 1
  if (files > 0) return `${files} files changed`
  let plugins = 0
  for (const key of new Set([...Object.keys(then.plugins), ...Object.keys(now.plugins)])) if (then.plugins[key] !== now.plugins[key]) plugins += 1
  if (plugins > 0) return `${plugins} plugins updated`
  return ''
}

// Declarations, not arrows: the hooks loader follows $ past an import only into a function declaration.
function scopeScript($: EngineInterface): string {
  return `${$.plugin.root}/skills/prompt-audit/scope.py`
}

/** The checkout the card reads: the session cwd's git toplevel (a worktree is its own checkout),
 *  else the cwd. `''` when even the cwd cannot be read — the caller turns it into the error row. */
export async function checkoutRoot($: EngineInterface): Promise<string> {
  const cwd = await $.session.cwd().catch(() => '')
  if (cwd === '') return ''
  const ran = await runAtRoot($, ['git', '-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: 5_000 }).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  const top = ran instanceof Error || ran.exitCode !== 0 ? '' : ran.stdout.split('\n')[0]?.trim() ?? ''
  return top === '' ? cwd : top
}

/** The newest run of this checkout that holds both files (a missing file means a run still being
 *  written: the next older wins); a dir holding both whose file does not read (another read error,
 *  or it does not parse) stops the walk with the error naming the file. No run dir at all is
 *  `{ none: true }`. */
export async function readPromptAudit($: EngineInterface, root: string): Promise<PromptAuditRead> {
  const dir = await claudeDir($).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (dir instanceof Error) return { error: dir.message }
  const base = `${dir}/claude-deck/prompt-audit/${projectSlug(root)}`
  const names = await $.fs.list(base).catch(() => [])
  for (const name of [...runDirs(names.map(one => one.name))].reverse()) {
    const run = `${base}/${name}`
    const [findingsText, manifestText] = await Promise.all([
      readMaybe($, `${run}/findings.json`).catch((err: unknown) => ({ failed: `${run}/findings.json: ${message(err)}` })),
      readMaybe($, `${run}/manifest.json`).catch((err: unknown) => ({ failed: `${run}/manifest.json: ${message(err)}` })),
    ])
    if (typeof findingsText === 'object') return { error: findingsText.failed }
    if (typeof manifestText === 'object') return { error: manifestText.failed }
    if (findingsText === undefined || manifestText === undefined) continue
    const findings = parsePromptFindings(findingsText)
    if (typeof findings === 'string') return { error: `${run}/findings.json: ${findings}` }
    const manifest = parseScope(manifestText)
    if (typeof manifest === 'string') return { error: `${run}/manifest.json: ${manifest}` }
    return { findings, manifest, dir: run }
  }
  return { none: true }
}

/** The scope now: scope.py at root with a 20 s cap; every failure (no python3, a timeout, a
 *  non-zero exit, a bad body) is an error value. */
export async function scopeNow($: EngineInterface, root: string): Promise<ScopeNow> {
  const config = await claudeDir($).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (config instanceof Error) return { error: config.message }
  const ran = await runAtRoot($, ['python3', scopeScript($), '--root', root, '--config', config], { timeoutMs: 20_000 }).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (ran instanceof Error) return { error: ran.message }
  if (ran.exitCode !== 0) return { error: why(ran) }
  const snap = parseScope(ran.stdout)
  return typeof snap === 'string' ? { error: snap } : snap
}

/** The card's rows: Last run (the Run control) with the run time and model, Findings by confidence,
 *  Due (the first reason, or the failed check), then one row per finding, high first. A broken read
 *  is one error row plus Due; before any read the three placeholder rows draw. */
export function promptAuditRows(read: PromptAuditRead | undefined, now: ScopeNow | undefined, running: boolean): DoctorRow[] {
  const hint = running ? 'running…' : ''
  const due = (cell: string): DoctorRow => ({ key: 'health-prompt-due', label: 'Due', cell, hint: '' })
  if (read === undefined) {
    return [
      { key: 'health-prompt-last', label: 'Last run', cell: '…', hint, run: true },
      { key: 'health-prompt-findings', label: 'Findings', cell: '…', hint: '' },
      due('…'),
    ]
  }
  const dueCell = now === undefined ? '…' : 'error' in now ? `due check failed: ${now.error}` : 'manifest' in read ? dueReason(read.manifest, now) : 'none' in read ? '' : 'unknown: the last run does not read'
  if ('error' in read) return [{ key: 'health-prompt-error', label: 'Error', cell: read.error, hint: '' }, due(dueCell)]
  if ('none' in read) {
    return [
      { key: 'health-prompt-last', label: 'Last run', cell: 'never', hint, run: true },
      { key: 'health-prompt-findings', label: 'Findings', cell: 'none', hint: '' },
      due(dueCell),
    ]
  }
  const partial = read.findings.complete === false
  const counts = { high: 0, medium: 0, low: 0 }
  for (const one of read.findings.findings) counts[one.confidence] += 1
  const rank = { high: 0, medium: 1, low: 2 }
  const ordered = [...read.findings.findings].sort((a, b) => rank[a.confidence] - rank[b.confidence])
  return [
    { key: 'health-prompt-last', label: 'Last run', cell: `${runTime(read.dir.split('/').pop() ?? '')} · ${read.findings.model}${partial ? ' · partial' : ''}`, hint, run: true },
    { key: 'health-prompt-findings', label: 'Findings', cell: `${counts.high} high · ${counts.medium} medium · ${counts.low} low`, hint: '' },
    due(dueCell || (partial ? 'last run partial' : '')),
    ...ordered.map(one => ({ key: `health-prompt-finding-${one.id}`, label: one.confidence, cell: `${one.file}:${one.line} ${one.pattern}`, hint: '' })),
  ]
}

/** One finding's detail: the pattern, the quoted evidence, why it is obsolete, the action (and its
 *  replacement), the confidence; a plugin file is reported on, never given an edit. */
export function findingDetail(f: PromptFinding): Detail {
  const body = [
    f.pattern,
    `"${f.evidence}"`,
    `Why: ${f.why}`,
    `Action: ${f.action}`,
    ...(f.replacement === undefined ? [] : [`Replacement: ${f.replacement}`]),
    `Confidence: ${f.confidence}`,
    ...(f.plugin ? ['report only: plugin file'] : []),
  ].join('\n')
  return { key: `prompt-${f.id}`, title: `${f.file}:${f.line}`, body, actions: [] }
}
