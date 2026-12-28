// The tools tab's behaviours: the Make and Remove of a script fill the prompt with the skill command;
// the Run rows go through run-visible.ts (a new Herdr tab, else this same fill).
// prompt.submit is not used: a plugin's "/name" text never ran the skill and left no transcript row. Each
// row shows its last run: Full scan the newest run dir of ~/.claude/claude-deck/hygiene with a
// summary.json (collect.py's), Audit only the newest with a proposals.json, Changelog check the newest of
// ~/.claude/claude-deck/changelog (the changelog skill's): its Run runs the skill, which itself proposes
// each change and waits for the operator's OK; its hint names the last discussed version, the one in the
// seen.json the release ships.
import type { EngineInterface } from 'claude-code'

import { claudeDirOf } from './config'
import { logError } from './health-log'
import { runAtRoot } from './run'
import { parseObject } from './settings-file'

// The command names, without the slash: the skills deck ships (deck/skills/claude-scout, deck/skills/claude-audit).
export const SCOUT_COMMAND = 'deck:claude-scout'
export const AUDIT_COMMAND = 'deck:claude-audit'
export const CHANGELOG_COMMAND = 'deck:claude-changelog'
export const STYLE_REPORT_COMMAND = 'deck:style-report'

// A run dir's name, with -<n> for a later run in the same second; backup-<ts> dirs sit in the same parent and never count.
const RUN_DIR = /^\d{8}-\d{6}(?:-\d+)?$/

/** Closes the panel, then runs the skill's slash command, a bare `plugin:skill` name with its operands in `args`; a refused run goes to the log and a toast (the panel is gone). */
export async function runSkill($: EngineInterface, paneId: string, command: string, args = ''): Promise<void> {
  void $.ui.close({ id: paneId }).catch(err => logError($, `deck: the panel did not close: ${err}`))
  // args '' is command.run's own default for a bare `/command`.
  await $.command.run({ command, args }).catch((err: unknown) => {
    logError($, `deck: /${command} did not run: ${err}`)
    $.ui.toast(`deck: /${command} did not run: ${err instanceof Error ? err.message : String(err)}`)
  })
}

/** One finished scan: its run dir's name and the summary.json proposals count. */
export type LastScan = { name: string; count: number }

/** The run-dir names, oldest first: the name sort is the time order. */
export function runDirs(names: readonly string[]): string[] {
  return names.filter(one => RUN_DIR.test(one)).sort()
}

/** A summary.json text's proposals length; undefined without a JSON object or an array there. */
export function proposalCount(text: string | undefined): number | undefined {
  const proposals = parseObject(text)?.proposals
  return Array.isArray(proposals) ? proposals.length : undefined
}

/** A run dir's name (`YYYYMMDD-HHMMSS`) or a report's stamp (`YYYYMMDD-HHMM`) as `YYYY-MM-DD HH:MM`. */
export function runTime(name: string): string {
  return `${name.slice(0, 4)}-${name.slice(4, 6)}-${name.slice(6, 8)} ${name.slice(9, 11)}:${name.slice(11, 13)}`
}

/** A tools row's last run: its time and its short result. */
export type RunCell = { time: string; short: string }

/** A tools row's hint: `<time> · <short result>` once it ran, else what the row does. */
export function runHint(run: RunCell | null | undefined, describe: string): string {
  return run ? `${run.time} · ${run.short}` : describe
}

/** A scan's or an audit's last run: its time and `N proposals`; null before any. */
export function scanRun(scan: LastScan | null | undefined): RunCell | null {
  if (!scan) return null
  return { time: runTime(scan.name), short: `${scan.count} ${scan.count === 1 ? 'proposal' : 'proposals'}` }
}

/** The newest run whose `file` counts (a missing or bad one falls to the next older); null when none is valid. */
async function newestRun($: EngineInterface, file: string, count: (text: string | undefined) => number | undefined): Promise<LastScan | null> {
  const [dir, home] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR'), $.env.get('HOME')])
  const root = `${claudeDirOf({ CLAUDE_CONFIG_DIR: dir, HOME: home })}/claude-deck/hygiene`
  // A missing dir makes the listing reject: no run, never an error.
  const names = await $.fs.list(root).catch(() => [])
  for (const name of [...runDirs(names.map(one => one.name))].reverse()) {
    const found = count(await $.fs.read(`${root}/${name}/${file}`).catch(() => undefined))
    if (found !== undefined) return { name, count: found }
  }
  return null
}

/** A proposals.json text's array length; undefined for anything but a JSON array. */
function arrayCount(text: string | undefined): number | undefined {
  try {
    const value: unknown = JSON.parse(text ?? '')
    return Array.isArray(value) ? value.length : undefined
  } catch {
    return undefined
  }
}

/** The newest scan: a run with a readable summary.json. */
export function lastScan($: EngineInterface): Promise<LastScan | null> {
  return newestRun($, 'summary.json', proposalCount)
}

/** The newest audit: a run with a proposals.json array (the scan's or the audit's collect.py propose). */
export function lastAudit($: EngineInterface): Promise<LastScan | null> {
  return newestRun($, 'proposals.json', arrayCount)
}

/** A changelog run's findings.json: the version range it read, the installed version, and the items with an action or a use. */
export type ChangelogFindings = {
  from: string | null
  to: string
  installed: string
  affects: { version: string; item: string; impact: string; action: string }[]
  leverage: { version: string; item: string; how: string }[]
}

/** One finished changelog check: its run dir's name, its findings.json path and its findings. */
export type LastChangelog = { name: string; path: string; findings: ChangelogFindings }

// The skill leaves an item with no action out, so none-needed (or any other word) makes the file bad.
const ACTIONS = ['remove', 'change', 'adapt']

const strings = (one: unknown, keys: readonly string[]): boolean =>
  typeof one === 'object' && one !== null && keys.every(key => typeof (one as Record<string, unknown>)[key] === 'string')

/** A findings.json text as findings; undefined when any field is missing or of the wrong type, or an action is not remove, change or adapt. */
export function parseFindings(text: string | undefined): ChangelogFindings | undefined {
  const raw = parseObject(text)
  if (raw === undefined || !(raw.from === null || typeof raw.from === 'string') || !strings(raw, ['to', 'installed'])) return undefined
  const { affects, leverage } = raw
  if (!Array.isArray(affects) || !affects.every(one => strings(one, ['version', 'item', 'impact', 'action']) && ACTIONS.includes(one.action))) return undefined
  if (!Array.isArray(leverage) || !leverage.every(one => strings(one, ['version', 'item', 'how']))) return undefined
  return raw as ChangelogFindings
}

const range = (f: ChangelogFindings): string => `${f.from ?? 'first run'}→${f.to}`

/** A changelog check's last run: its time and `<from>→<to>, N affect, M use`; null before any. */
export function changelogRun(last: LastChangelog | null | undefined): RunCell | null {
  if (!last) return null
  const f = last.findings
  return { time: runTime(last.name), short: `${range(f)}, ${f.affects.length} affect, ${f.leverage.length} use` }
}

/** The newest run with a valid findings.json (a missing or bad one falls to the next older); null when none is valid. */
export async function lastChangelog($: EngineInterface): Promise<LastChangelog | null> {
  const [dir, home] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR'), $.env.get('HOME')])
  const root = `${claudeDirOf({ CLAUDE_CONFIG_DIR: dir, HOME: home })}/claude-deck/changelog`
  const names = await $.fs.list(root).catch(() => [])
  for (const name of [...runDirs(names.map(one => one.name))].reverse()) {
    const path = `${root}/${name}/findings.json`
    const findings = parseFindings(await $.fs.read(path).catch(() => undefined))
    if (findings !== undefined) return { name, path, findings }
  }
  return null
}

/** The last discussed version: `version` of the seen.json deck ships (`<plugin root>/skills/claude-changelog/seen.json`,
 *  which the changelog skill writes in the deck repo, so a release carries it); undefined when the file is absent or malformed. */
export async function lastDiscussed($: EngineInterface): Promise<string | undefined> {
  const path = `${$.plugin.root}/skills/claude-changelog/seen.json`
  const version = parseObject(await $.fs.read(path).catch(() => undefined))?.version
  // A version that is no dotted number (a damaged file) counts as none.
  return typeof version === 'string' && /^\d+(\.\d+)*$/.test(version) ? version : undefined
}

/** The installed Claude Code version: the first `\d+\.\d+\.\d+` token of `claude --version`'s stdout
 *  (`2.1.321 (Claude Code)` → `2.1.321`); undefined on a failed or non-zero run, or no such token. */
export async function installedVersion($: EngineInterface): Promise<string | undefined> {
  const ran = await runAtRoot($, ['claude', '--version']).catch(() => undefined)
  if (ran === undefined || ran.exitCode !== 0) return undefined
  return ran.stdout.split(/\s+/).find(one => /^\d+\.\d+\.\d+$/.test(one))
}

/** The toast of a fill that met a draft: a slash command runs only from the start of an empty prompt. */
export const DRAFT_TOAST = 'deck: the prompt holds a draft: send or clear it, then press again'

/** Closes the panel, then puts `text` in an empty (or blank) prompt box; a draft is left untouched,
 *  with DRAFT_TOAST. It never submits. A failed or refused read or fill goes to the log and a toast. */
export async function fillPrompt($: EngineInterface, paneId: string, text: string): Promise<void> {
  void $.ui.close({ id: paneId }).catch(err => logError($, `deck: the panel did not close: ${err}`))
  const failed = (log: string, shown: string) => {
    logError($, `deck: the prompt was not filled: ${log}`)
    $.ui.toast(`deck: the prompt was not filled: ${shown}`)
  }
  await $.prompt
    .read()
    .then(async draft => {
      if (draft.text.trim() !== '') return $.ui.toast(DRAFT_TOAST)
      const r = await $.prompt.fill({ text, mode: 'replace' })
      if (!r.isFilled) failed('the prompt box refused the text', 'the prompt box refused the text')
    })
    .catch((err: unknown) => failed(String(err), err instanceof Error ? err.message : String(err)))
}
