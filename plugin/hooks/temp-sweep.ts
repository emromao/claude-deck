// The claude tab's Cleanup temp files days row at work: at most once a day, at session start, deck deletes
// the files older than that many days in a fixed list of Claude Code temp dirs under the config dir.
// Transcripts (projects/), memory, /usage data (stats-cache.json), backups, settings and plugins stay.
// First, at every start, the launch wrapper's per-session settings files whose session is gone. The
// pin's per-session files (<cache dir>/claude-deck/pin) go by the same age.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { cacheHome, claudeDir, DEFAULT_CONFIG } from './config'
import { pinDir } from './pin'
import { runAtRoot, stampDue, stampNow } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
const DAY_MS = 86_400_000
const RESUME_KEEP_MS = 7 * DAY_MS

/** The swept dirs, relative to the config dir; one line, as tests/deck_shell_test.sh reads it. */
// Not plans/, dev-mods/ or feedback/drafts/: they hold what the user wrote (plan mode's plans, mods in the works, unsent feedback).
export const TEMP_DIRS: readonly string[] = ["file-history", "debug", "paste-cache", "image-cache", "uploads", "session-env", "tasks", "shell-snapshots", "usage-data", "skills/.trash", "todos", "statsig", "logs"]

/** find's arguments after the dir, one line each as TEMP_DIRS: the files older than MINUTES (oldFiles sets it), the empty folders older than an hour. */
// -mmin: -mtime +N rounds the age down to whole days, so it keeps a file a day past the setting.
export const OLD_FILES: readonly string[] = ["-mindepth", "1", "-type", "f", "-mmin", "MINUTES", "-delete"]
export const EMPTY_DIRS: readonly string[] = ["-mindepth", "1", "-type", "d", "-empty", "-mmin", "+60", "-delete"]
const oldFiles = (dir: string, days: number) => ['find', dir, ...OLD_FILES.map(one => (one === 'MINUTES' ? `+${days * 1440}` : one))]

/**
 * Deletes the launch wrapper's files (bin/claude), <cache dir>/claude-deck/session-settings/<pid>.json (cacheHome),
 * whose pid is gone and that are older than RESUME_KEEP_MS; a pid that cannot be checked counts as alive. A live
 * pid's file always stays: its session's --settings layer reads it. A gone pid's file stays a week, because Claude
 * Code's exit line prints a resume command that names it. The key filter's links (<child pid>.json) go the same way.
 * Nothing without the folder, or without /proc (macOS).
 */
export async function dropSessionSettings($: EngineInterface): Promise<void> {
  if (!(await $.fs.exists('/proc/self').catch(() => false))) return
  const cache = await cacheHome($)
  if (!cache?.startsWith('/')) return
  const dir = `${cache}/claude-deck/session-settings`
  const files = (await $.fs.list(dir).catch(() => [])).filter(one => (one.kind === 'file' || one.isLink) && /^\d+\.json$/.test(one.name))
  const gone: string[] = []
  for (const one of files) {
    // The list gives a link no time; stat gives a dangling link's own, and a failed look keeps it.
    const mtimeMs = one.isLink ? await $.fs.stat(`${dir}/${one.name}`).then(stat => stat.mtimeMs, () => Date.now()) : one.mtimeMs
    if (Date.now() - (mtimeMs ?? 0) < RESUME_KEEP_MS) continue
    const alive = await $.fs.exists(`/proc/${one.name.slice(0, -'.json'.length)}`).catch(() => true)
    if (!alive) gone.push(`${dir}/${one.name}`)
  }
  if (gone.length === 0) return
  const run = await runAtRoot($, ['rm', '-f', '--', ...gone])
  if (run.exitCode !== 0) throw new Error(`rm in ${dir}: exit ${run.exitCode}: ${run.stderr.trim()}`)
}

/**
 * The wrapper's files first (dropSessionSettings), then, in each listed dir that exists, the files
 * older than `cleanup.tempDays` days, then the empty folders older than an hour (a live session's
 * fresh ones stay). The dirs are skipped when the key is unset or the stamp file says they were swept
 * in the last 24 h. A failed step does not stop the others; one error names them all at the end.
 */
export async function dropOldTemp($: EngineInterface): Promise<void> {
  const failed: string[] = []
  await dropSessionSettings($).catch((err: unknown) => failed.push(String(err)))
  await dropOldDirs($, failed)
  if (failed.length > 0) throw new Error(failed.join('; '))
}

async function dropOldDirs($: EngineInterface, failed: string[]): Promise<void> {
  const days = (await read($, CONFIG)).values['cleanup.tempDays']
  // The config's own check keeps a value under the row's min 7 out; a non-integer is no find argument.
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 7) return
  const root = await claudeDir($)
  // A relative dir would put a leading "-" or the session folder in reach of find.
  if (!root.startsWith('/')) throw new Error(`the config dir ${root} is not absolute`)
  const stamp = `${root}/claude-deck/temp-sweep.stamp`
  if (!(await stampDue($, stamp, DAY_MS))) return
  await stampNow($, stamp)
  for (const name of TEMP_DIRS) {
    const dir = `${root}/${name}`
    if (!(await $.fs.exists(dir))) continue
    for (const argv of [oldFiles(dir, days), ['find', dir, ...EMPTY_DIRS]]) {
      const run = await runAtRoot($, argv).catch((err: unknown) => ({ exitCode: -1, stderr: String(err) }))
      if (run.exitCode !== 0) failed.push(`${dir}: find exit ${run.exitCode}: ${run.stderr.trim()}`)
    }
  }
  // The pin's per-session files (pin.ts): one a resume within the age still finds, as its use saves it again.
  const pins = await pinDir($)
  if (pins === undefined || !pins.startsWith('/') || !(await $.fs.exists(pins))) return
  const run = await runAtRoot($, oldFiles(pins, days)).catch((err: unknown) => ({ exitCode: -1, stderr: String(err) }))
  if (run.exitCode !== 0) failed.push(`${pins}: find exit ${run.exitCode}: ${run.stderr.trim()}`)
}
