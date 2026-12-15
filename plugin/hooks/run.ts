import type { EngineInterface } from 'claude-code'

import { logError } from './health-log'

type Run = EngineInterface['process']['run']
// A local file command gives up after 5 s, not the engine's 30 s: a hung disk or mount must not hold a write or a lock wait.
const TIMED = { timeoutMs: 5000 }

/**
 * `$.process.run` started in `/`: by default a command starts in the session's folder, and once that
 * folder is gone (a removed worktree) every start fails with ENOENT. Use it for commands that take
 * absolute paths.
 */
export function runAtRoot($: EngineInterface, argv: Parameters<Run>[0], init?: Parameters<Run>[1]): ReturnType<Run> {
  return $.process.run(argv, { cwd: '/', ...init })
}

/** sh args that make the empty file $1 under umask 077: no other user can read it. Run as `sh <PRIVATE_FILE> <temp>`. */
export const PRIVATE_FILE: readonly string[] = ["-c", "umask 077 && : >\"$1\"", "sh"]

/**
 * sh args that give file $2 the mode of file $1 (-L: a link's target, never the link's 777): GNU and BusyBox stat take -c %a, BSD and macOS stat
 * -f %Lp. Run as `sh <KEEP_MODE> <target> <temp>`.
 */
export const KEEP_MODE: readonly string[] = ["-c", "m=$(stat -L -c %a -- \"$1\" 2>/dev/null || stat -L -f %Lp -- \"$1\") && chmod \"$m\" \"$2\"", "sh"]

/**
 * Writes `text` to `path` whole or not at all: a temp file in the same folder, then a rename over it.
 * A symlink (a dotfiles setup) stays one: the temp file and the rename go where it lands. An
 * existing file keeps its mode (a 0600 config.toml): the temp file, made 0600, takes it after the text, before the rename.
 */
export async function writeWhole($: EngineInterface, path: string, text: string): Promise<void> {
  // Rejects for a missing file: written new, with the default mode.
  const there = await $.fs.stat(path, { resolve: true }).catch(() => undefined)
  const target = there?.realPath ?? path
  const cut = target.lastIndexOf('/')
  // Not *.md: Claude never loads a temp file left behind.
  const temp = `${target.slice(0, cut)}/.${target.slice(cut + 1)}.${crypto.randomUUID()}.tmp`
  const drop = () => runAtRoot($, ['rm', '-f', '--', temp], TIMED).catch(() => undefined)
  // A failed or half-done write, or a mode copy that cannot start (run() throws), leaves no temp file.
  const moved = await (async () => {
    // The text goes into a 0600 file: a settings file's env secrets never sit in a file others can read.
    // The mode comes after the text: a 0444 target's mode would refuse the write.
    const made = there === undefined ? undefined : await runAtRoot($, ['sh', ...PRIVATE_FILE, temp], TIMED)
    if (made !== undefined && made.exitCode !== 0) return made
    await $.fs.write(temp, text)
    const kept = there === undefined ? undefined : await runAtRoot($, ['sh', ...KEEP_MODE, target, temp], TIMED)
    if (kept !== undefined && kept.exitCode !== 0) return kept
    // No -T: BSD mv (macOS) lacks it; the target is a file path, so a plain mv renames over it.
    return runAtRoot($, ['mv', '-f', '--', temp, target], TIMED)
  })().catch(async (err: unknown) => {
    await drop()
    throw err
  })
  if (moved.exitCode !== 0) {
    await drop()
    throw new Error(moved.stderr.trim() || `could not write ${path}`)
  }
}

/**
 * Copies `path` to `<path>.deck-fix-<epoch ms>` (cp -p: mode and times kept) before a Fix writes it; the
 * copy's path, undefined when there is no file. Throws on a failed copy: the write must not go on without it.
 */
export async function backupFile($: EngineInterface, path: string): Promise<string | undefined> {
  if (!(await $.fs.exists(path))) return undefined
  const copy = `${path}.deck-fix-${Date.now()}`
  const ran = await runAtRoot($, ['cp', '-p', '--', path, copy], TIMED)
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `could not back up ${path}`)
  return copy
}

/** A file's text, undefined when it is missing; a file that is there but cannot be read throws. */
export async function readOrNone($: EngineInterface, path: string): Promise<string | undefined> {
  return (await $.fs.exists(path)) ? $.fs.read(path) : undefined
}

/** Sets `key` in a per-agent map; a new key past `cap` entries drops the oldest, never 'main', so a long session's subagents cannot grow it without end. */
export function setAgent<V>(map: Map<string, V>, key: string, value: V, cap = 500): void {
  const added = !map.has(key)
  map.set(key, value)
  if (!added) return
  for (const old of map.keys()) {
    if (map.size <= cap) break
    if (old !== 'main') map.delete(old)
  }
}

/** Makes `dir` and its parents (`mkdir -p`); throws with mkdir's error when it fails. */
export async function ensureDir($: EngineInterface, dir: string): Promise<void> {
  const made = await runAtRoot($, ['mkdir', '-p', dir], TIMED)
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || `mkdir: exit code ${made.exitCode}`)
}

/** Whether the work `stamp` guards is due: no stamp, a bad one, or one `everyMs` old; the caller sets it (stampNow). */
export async function stampDue($: EngineInterface, stamp: string, everyMs: number): Promise<boolean> {
  const last = (await $.fs.exists(stamp)) ? Number(await $.fs.read(stamp).catch(() => '')) : NaN
  // A missing or bad stamp is NaN, which no comparison passes: due.
  return !(Date.now() - last < everyMs)
}

/** Sets `stamp` to now: the work it guards is done, or started. */
export async function stampNow($: EngineInterface, stamp: string): Promise<void> {
  await $.fs.write(stamp, String(Date.now()))
}

const LOCK_RETRY_MS = 25
const LOCK_STALE_MS = 5000
// Past the steal age: a dead holder's lock is always stolen first, so one still there is a live holder's.
const LOCK_WAIT_MS = 6000

/**
 * Runs `step` holding `lockDir`, the lock between processes for a read-merge-write of a shared file:
 * `mkdir` makes it in one process only. A held lock is tried again every 25 ms; one older than 5 s
 * (its holder died) is removed. After 6 s the call throws and `step` does not run (another write
 * would be lost); when the lock's folder cannot be made, `step` runs without it and the log says so.
 * A lock this call took goes once `step` ends, also when it throws.
 * shortcut: two processes that see the same stale lock at once may both take it; a lock lives ms.
 */
export async function withFileLock<T>($: EngineInterface, lockDir: string, step: () => Promise<T>): Promise<T> {
  let took = false
  let start: number | undefined
  for (;;) {
    // A timed-out mkdir counts as a failed one: the 6 s wait, then the throw.
    if ((await runAtRoot($, ['mkdir', lockDir], TIMED).catch(() => ({ exitCode: -1 }))).exitCode === 0) {
      took = true
      break
    }
    const now = await $.clock.now()
    start ??= now
    if (now - start >= LOCK_WAIT_MS) throw new Error(`${lockDir} busy for 6 s; nothing written`)
    const held = await $.fs.stat(lockDir).then(
      stat => now - stat.mtimeMs,
      () => undefined,
    )
    if (held === undefined) {
      // No lock there, yet mkdir failed: its folder is missing (a first write), made here.
      const failed = await ensureDir($, lockDir.slice(0, lockDir.lastIndexOf('/'))).then(() => '', (err: unknown) => String(err))
      if (failed !== '') {
        logError($, `deck: ${lockDir} could not be made (${failed}), writing without the lock`)
        break
      }
    } else if (held > LOCK_STALE_MS && (await runAtRoot($, ['rmdir', lockDir], TIMED).catch(() => ({ exitCode: -1 }))).exitCode === 0) continue
    await $.clock.sleep(LOCK_RETRY_MS)
  }
  try {
    return await step()
  } finally {
    if (took) await runAtRoot($, ['rmdir', lockDir], TIMED).catch(() => undefined)
  }
}
