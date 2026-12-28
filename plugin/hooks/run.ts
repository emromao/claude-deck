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

/** sh args that print the stat line of the process that started sh ($PPID): the session's own, which `$.fs.read` refuses under /proc/self and under its pid. */
export const OWN_STAT: readonly string[] = ["-c", "cat \"/proc/$PPID/stat\"", "sh"]

/**
 * sh args that print, from the start env of the process that started sh, the NAME=value entries of the names given as arguments alone, a NUL after
 * each: no other variable leaves the child. Run as `sh <OWN_ENV> <name>...`. awk reads lines, so tr turns each NUL into a newline and back, and a
 * value's own newline into the byte \377 and back: UTF-8 text never holds that byte (a value that does gets a newline there).
 */
// One line, as tests/deck_shell_test.sh reads it.
export const OWN_ENV: readonly string[] = ["-c", "exec <\"/proc/$PPID/environ\" || exit 1; out=$(LC_ALL=C tr '\\000\\n' '\\n\\377' | LC_ALL=C awk 'BEGIN { for (i = 1; i < ARGC; i++) want[ARGV[i]]; ARGC = 1 } { cut = index($0, \"=\") } cut && substr($0, 1, cut - 1) in want' \"$@\") || exit 1; printf '%s\\n' \"$out\" | LC_ALL=C tr '\\n\\377' '\\000\\n'", "sh"]

// A failed read of the own process was logged: once per process, as the callers' watches read again every few seconds.
let ownFailSaid = false

/** What one own-process command prints; undefined when it fails (logged once) or where there is no /proc (macOS: quiet, nothing runs). */
async function readOwn($: EngineInterface, what: string, args: readonly string[]): Promise<string | undefined> {
  if (!(await $.fs.exists('/proc/uptime').catch(() => false))) return undefined
  const ran = await runAtRoot($, ['sh', ...args], TIMED).catch((err: unknown) => String(err))
  if (typeof ran !== 'string' && ran.exitCode === 0) return ran.stdout
  if (!ownFailSaid) {
    ownFailSaid = true
    logError($, `deck: own process: its ${what} could not be read: ${typeof ran === 'string' ? ran : `exit ${ran.exitCode}`}`)
  }
  return undefined
}

/** This session's own /proc stat line; '' on any failure. */
export async function ownStat($: EngineInterface): Promise<string> {
  return (await readOwn($, 'stat line', OWN_STAT)) ?? ''
}

/** The env this session started with, only the names given; undefined on any failure. */
export async function ownStartEnv($: EngineInterface, names: readonly string[]): Promise<Record<string, string> | undefined> {
  const text = await readOwn($, 'start env', [...OWN_ENV, ...names])
  return text === undefined ? undefined : parseEnviron(text)
}

/** A process environ's text (NUL-separated NAME=value) as a record, split on the first `=`; a segment with no name is skipped. */
export function parseEnviron(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const one of text.split('\0')) {
    const at = one.indexOf('=')
    if (at > 0) env[one.slice(0, at)] = one.slice(at + 1)
  }
  return env
}

/**
 * Writes `text` to `path` whole or not at all: a temp file in the same folder, then a rename over it.
 * A symlink (a dotfiles setup) stays one: the temp file and the rename go where it lands. An
 * existing file keeps its mode (a 0600 config.toml): the temp file, made 0600, takes it after the text, before the rename.
 * `check` runs right before the rename: its throw leaves `path` as it was (withFileLock's `mine`).
 */
export async function writeWhole($: EngineInterface, path: string, text: string, check: () => Promise<void> = async () => undefined): Promise<void> {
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
    await check()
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

/** A file's sign, `<mtimeMs>:<size>`, 'none' for no file: another sign means it was written since. */
export async function fileSign($: EngineInterface, path: string): Promise<string> {
  return $.fs.stat(path).then(
    stat => `${stat.mtimeMs}:${stat.size}`,
    (err: unknown) => {
      if (String((err as { code?: unknown } | undefined)?.code ?? err).includes('ENOENT')) return 'none'
      throw err
    },
  )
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
const seconds = (ms: number): string => `${(Math.max(0, ms) / 1000).toFixed(1)} s`

/**
 * Runs `step` holding `lockDir`, the lock between processes for a read-merge-write of a shared file:
 * `mkdir` makes it in one process only, and a file of this call's own in it marks the owner. A held
 * lock is tried again every 25 ms; one older than 5 s (its holder died, or stalls) is taken over.
 * `step` hands `mine` to each writeWhole: it throws once the lock was taken over, so a holder that
 * stalled never writes over the next one's change. After 6 s the call throws and `step` does not run
 * (another write would be lost); when the lock's folder cannot be made, `step` runs without it and the
 * log says so. A lock this call took goes once `step` ends, also when it throws; another's stays.
 * With `busy`, a live holder's lock is not waited for: its result is the call's, and `step` does not run.
 * shortcut: a waiter slow between its look at a dead lock and its rename may take a new holder's lock; that holder's `mine` throws.
 */
export async function withFileLock<T>($: EngineInterface, lockDir: string, step: (mine: () => Promise<void>) => Promise<T>, busy?: () => T): Promise<T> {
  const mark = `${lockDir}/${crypto.randomUUID()}`
  const run = (argv: string[]) => runAtRoot($, argv, { ...TIMED, env: { LC_ALL: 'C' } }).catch(() => ({ exitCode: -1, stderr: '' }))
  // A failed look counts as alone in it: `mine` still guards each write.
  const alone = async () => (await $.fs.list(lockDir)).every(one => mark.endsWith(`/${one.name}`))
  // No -f: without the own mark the lock is another's, and an rmdir could take it before its mark is in.
  const release = async () => {
    if ((await run(['rm', '--', mark])).exitCode === 0) await run(['rmdir', lockDir])
  }
  let took = false
  let refused = 0
  let start: number | undefined
  let tookAt = 0
  for (;;) {
    // A timed-out mkdir counts as a failed one: the 6 s wait, then the throw.
    const made = await run(['mkdir', lockDir])
    if (made.exitCode === 0) {
      try {
        await $.fs.write(mark, '')
        tookAt = Date.now()
        // Another's mark: this call stalled after its mkdir and the lock was taken over meanwhile.
        took = await alone().catch(() => true)
      } catch (err) {
        await run(['rm', '-f', '--', mark])
        await run(['rmdir', lockDir])
        throw err
      }
      if (took) break
      await release()
    }
    const now = await $.clock.now()
    start ??= now
    const held = await $.fs.stat(lockDir).then(
      stat => now - stat.mtimeMs,
      () => undefined,
    )
    if (busy !== undefined && held !== undefined && held <= LOCK_STALE_MS) return busy()
    if (now - start >= LOCK_WAIT_MS) throw new Error(`${lockDir} busy for 6 s${held === undefined ? '' : ` (the lock is ${seconds(held)} old)`}; nothing written`)
    if (held === undefined) {
      // No lock there, yet mkdir failed: its folder is missing (a first write), made here.
      const failed = await ensureDir($, lockDir.slice(0, lockDir.lastIndexOf('/'))).then(() => '', (err: unknown) => String(err))
      if (failed !== '') {
        logError($, `deck: ${lockDir} could not be made (${failed}), writing without the lock`)
        break
      }
      // A full or read-only disk; "File exists" is a lock let go since the mkdir, no text a timeout.
      if (made.stderr !== '' && !made.stderr.includes('File exists') && (refused += 1) === 2) throw new Error(made.stderr.trim())
    } else if (held > LOCK_STALE_MS) {
      // A rename, so one waiter alone wins it; a rmdir fails on a lock that holds a mark.
      const stale = `${lockDir}.stale-${crypto.randomUUID()}`
      if ((await run(['mv', '--', lockDir, stale])).exitCode === 0) {
        await run(['rm', '-rf', '--', stale])
        continue
      }
    }
    await $.clock.sleep(LOCK_RETRY_MS)
  }
  try {
    return await step(async () => {
      if (took && !(await $.fs.exists(mark))) throw new Error(`${lockDir} lost after ${seconds(Date.now() - tookAt)}, nothing written`)
    })
  } finally {
    if (took) await release()
  }
}
