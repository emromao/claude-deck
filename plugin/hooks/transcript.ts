// Reads of the session's transcript (Claude Code's JSON lines) through grep: the probe for a grep
// that reads -P, and a line-local grep answered from only the bytes added since the last read.

import type { ProcessRunResult } from 'claude-code'

/**
 * The binary that runs the -P greps: 'grep' when this one reads -P, else 'ggrep' (Homebrew's GNU
 * grep), else null. A probe that fails to start (ENOENT: a missing binary) counts as not working; an
 * exit of 0 or 1 (a match, no match) means the binary reads -P, 2 (an unknown option) does not.
 * Rejects when a probe did not finish (a timeout, an abort): that says nothing about grep.
 */
export async function grepWithP(run: (argv: readonly string[]) => Promise<{ exitCode: number; stderr?: string }>): Promise<string | null> {
  for (const bin of ['grep', 'ggrep']) {
    const probe = await run([bin, '-P', '-e', 'x', '/dev/null']).catch((err: unknown) => {
      if (String((err as { code?: unknown } | undefined)?.code ?? err).includes('ENOENT')) return undefined
      throw err
    })
    // Empty stderr too: a grep may exit 1, not 2, on an unknown option.
    if (probe !== undefined && probe.exitCode <= 1 && (probe.stderr ?? '').trim() === '') return bin
  }
  return null
}

/**
 * sh args that run the command after `<file> <from> <count>` on bytes from..from+count-1 (1-based) of
 * the file, then print a last line: the command's exit, the rows read, and 1 when those bytes end a row.
 */
export const CHUNK_SH: readonly string[] = ['-c', 'f=$1; from=$2; n=$3; shift 3; chunk() { tail -c "+$from" -- "$f" | head -c "$n"; }; chunk | "$@"; s=$?; printf "\\n%s %s %s\\n" "$s" "$(chunk | wc -l)" "$(tail -c "+$((from + n - 1))" -- "$f" | head -c 1 | wc -l)"', 'sh']

/** A line-local grep's output over the first `size` bytes of `path`: `lines` rows, `bytes` of output; `cut` once it passed the output cap. */
export type GrepTail = { path: string; size: number; lines: number; out: string; bytes: number; cut?: true }

// The cap (bytes) a whole run's output is cut at. An output only grows with its file, so once past it the
// read answers cut, with no run, until the file shrinks or the path changes.
const OUTPUT_CAP = 4 * 1024 * 1024
const ENCODER = new TextEncoder()

/**
 * A line-local grep of `path` (`argv`, no file) answered as one whole run answers it, reading only the
 * bytes past `held`: the new rows' output joins the kept one, its row numbers (-n) after the rows before.
 * Anything odd (no size, a shrunk file, a half-written last row, a failed run) runs it whole and keeps
 * nothing but a cut. Returns the answer and the state to keep.
 * shortcut: a file rewritten to more bytes than the kept size reads as grown, check the inode if a writer ever rewrites a transcript.
 */
export async function grepTail(run: (argv: readonly string[]) => Promise<ProcessRunResult>, size: number | undefined, held: GrepTail | undefined, path: string, argv: readonly string[]): Promise<{ read: ProcessRunResult; held?: GrepTail }> {
  const answer = (kept: GrepTail) => ({ read: { exitCode: kept.cut || kept.out !== '' ? 0 : 1, stdout: kept.out, stderr: '', isStdoutTruncated: kept.cut === true, isStderrTruncated: false }, held: kept })
  const cutAt = (at: number) => answer({ path, size: at, lines: 0, out: '', bytes: 0, cut: true })
  const whole = async (): Promise<{ read: ProcessRunResult; held?: GrepTail }> => {
    const read = await run([...argv, path])
    return read.isStdoutTruncated && size !== undefined ? { read, held: cutAt(size).held } : { read }
  }
  if (size === undefined) return whole()
  const grown = held !== undefined && held.path === path && held.size <= size ? held : undefined
  if (grown?.cut) return answer(grown)
  const from = grown ?? { path, size: 0, lines: 0, out: '', bytes: 0 }
  if (from.size === size) return answer(from)
  const read = await run(['sh', ...CHUNK_SH, path, String(from.size + 1), String(size - from.size), ...argv])
  if (read.exitCode === 0 && read.isStdoutTruncated) return cutAt(size)
  const end = read.stdout.lastIndexOf('\n', read.stdout.length - 2)
  const [code, rows, ends] = read.stdout.slice(end + 1).trim().split(/\s+/).map(Number)
  if (read.exitCode !== 0 || end < 0 || code === undefined || code > 1 || ends !== 1 || rows === undefined || !Number.isInteger(rows)) return whole()
  const body = read.stdout.slice(0, end)
  const added = argv.includes('-n') ? body.replace(/^\d+(?=:)/gm, n => String(Number(n) + from.lines)) : body
  const bytes = from.bytes + ENCODER.encode(added).length
  return bytes > OUTPUT_CAP ? cutAt(size) : answer({ path, size, lines: from.lines + rows, out: from.out + added, bytes })
}
