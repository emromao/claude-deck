// The session's transcript (Claude Code's JSON lines), read through grep: -n -o prints only the
// pieces of each row the deck needs, after the row's number, so a row that holds images or a long
// tool result costs a few bytes. Inside a JSON string every quote is escaped, so a piece, which
// holds bare quotes, is always a real key of the row. A key is told from a nested one by where it
// stands: the row's own "type" comes right before "uuid", "message" or "subtype"; a block's type
// opens an object after "[" or "," (an image's source type follows ":"). A text is cut at 2000
// characters in the pattern and printed only from a prompt (or a queued prompt with pasted
// images), so a tool result's text blocks print nothing: a first text by a lookahead to the row's
// promptSource; a later text block (after a ",") by a lookahead over its own text and the text or
// image blocks after it to its array's end and the flat keys up to promptSource (or imagePasteIds),
// which reads each block a bounded number of times however many blocks a row holds. A row whose
// line does not end in "}" (still being written) is left out.
// grep -P (GNU grep): the patterns use lookarounds and stay in the syntax JavaScript reads too.

import type { ProcessRunResult } from 'claude-code'

import type { ApiBlock, ApiMessage } from './group'

/** A prompt row as promptTimes reads it: its text (its text blocks joined), first 2000 characters. */
export type DeckPromptRow = { promptSource: string; timestamp: string; message: { content: string } }
/**
 * A row as imageTargets reads it, from a prompt with images down to the first assistant row
 * under it: its own type (user, assistant, attachment or system; undefined for any other), whether
 * it or its attachment is meta, 'queued_command' for a queued prompt (the one attachment type
 * read), its block types, a queued prompt's pasted image count, a prompt's text (trimmed, 500
 * characters) and the call id of a first tool_use block.
 */
export type DeckImageRow = {
  uuid: string
  type: string | undefined
  isMeta: boolean
  attachment: string | undefined
  prompt: boolean
  queued: boolean
  blocks: string[]
  pasted: number
  text: string
  tool: string | null
}

// Each prompt row's text blocks (or text) and its time and promptSource, with the keys between.
// shortcut: a later text block with over 16 blocks after it in its prompt is not read (Claude
// Code 2.1.316 writes a prompt's text first); raise both {0,16} if prompts start with images.
export const PROMPT_GREP: readonly string[] = ["-n", "-o", "-a", "-P", "-e", "(?:\"type\":\"user\",\"message\":\\{\"role\":\"user\",\"content\":(?:\"|\\[\\{\"type\":\"text\",\"text\":\")(?=.*\"promptSource\":\")|(?<=,)\\{\"type\":\"text\",\"text\":\"(?=(?:[^\"\\\\]|\\\\.)*\"\\}(?:,\\{\"type\":\"(?:text\",\"text\":\"(?:[^\"\\\\]|\\\\.)*\"|image\",\"source\":\\{[^{}]*\\})\\}){0,16}\\]\\}(?:,\"\\w+\":(?:\"[^\"\\\\]*\"|[\\w.-]+|\\[[^\\[\\]{}]*\\]|\\{[^{}]*\\}))*,\"promptSource\":\"))(?:(?!\")\\\\?.){0,2000}|\"timestamp\":\"[^\"]*\"(?:,\"\\w+\":(?:\"[^\"\\\\]*\"|[\\w.-]+|\\[[^\\[\\]{}]*\\]|\\{[^{}]*\\}))*,\"promptSource\":\"[^\"]*\"(?=.*\\}$)"]
// Each row's uuid, own type, isSidechain and isMeta; a prompt's (or queued prompt's) blocks,
// texts and pasted ids; a call's id.
// shortcut: grep output grows about 105 B per transcript row, so IMAGE_FILTER_SH keeps only the rows imageRowsFromGrep reads.
export const IMAGE_GREP: readonly string[] = ["-n", "-o", "-a", "-P", "-e", "(?:\"type\":\"user\",\"message\":\\{\"role\":\"user\",\"content\":(?:\"|\\[\\{\"type\":\"text\",\"text\":\")(?=.*\"promptSource\":\")|\"attachment\":\\{\"type\":\"queued_command\",\"prompt\":(?:\"|\\[\\{\"type\":\"text\",\"text\":\")|(?<=,)\\{\"type\":\"text\",\"text\":\"(?=(?:[^\"\\\\]|\\\\.)*\"\\}(?:,\\{\"type\":\"(?:text\",\"text\":\"(?:[^\"\\\\]|\\\\.)*\"|image\",\"source\":\\{[^{}]*\\})\\}){0,16}\\]\\}?(?:,\"\\w+\":(?:\"[^\"\\\\]*\"|[\\w.-]+|\\[[^\\[\\]{}]*\\]|\\{[^{}]*\\}))*,\"(?:promptSource|imagePasteIds)\":))(?:(?!\")\\\\?.){0,2000}|\"isSidechain\":true|\"isMeta\":true|\"promptSource\":\"|\"type\":\"(?:user|assistant|attachment|system)\"(?=,\"(?:uuid|message|subtype)\":)|\"attachment\":\\{\"type\":\"queued_command\"|\"imagePasteIds\":\\[[^\\]]*\\]|(?<=[\\[,])\\{\"type\":\"(?:tool_use\",\"id\":\"[^\"]*\"|[a-z_]+\")|\"uuid\":\"[^\"]*\"(?=.*\\}$)"]

// sh args that run the grep after them (its exit kept) and pass on only the rows from a row with an
// image block through the next main-thread assistant row, and the rows before the input's first
// assistant row: a chunk read may start inside a prompt's window, and imageRowsFromGrep skips the extra rows.
export const IMAGE_FILTER_SH: readonly string[] = ["-c","(\"$@\"; echo \"$?\") | LC_ALL=C awk 'function flush(){if(n==\"\")return;if(img)open=1;if(open)printf \"%s\",buf;if(asst&&uid&&!side)open=0}BEGIN{open=1}{c=index($0,\":\");if(c<2){code=$0;next}k=substr($0,1,c-1);if(k!=n){flush();n=k;buf=\"\";img=asst=uid=side=0}buf=buf $0 \"\\n\";p=substr($0,c+1);if(p==\"{\\\"type\\\":\\\"image\\\"\"||substr(p,1,16)==\"\\\"imagePasteIds\\\":\")img=1;else if(p==\"\\\"type\\\":\\\"assistant\\\"\")asst=1;else if(p==\"\\\"isSidechain\\\":true\")side=1;else if(substr(p,1,8)==\"\\\"uuid\\\":\\\"\")uid=1}END{flush();exit code+0}'","sh"]

// Each row's own type (user or assistant; cut rows left out) and isSidechain; a tool result; a
// call's id and name, each result's id and error flag; an assistant row's first text, whole (compactTurns names a text by all
// its words). About 0.5 MB of output for a 30 MB transcript.
// shortcut: an assistant row's text is read from its first block only (Claude Code 2.1.319 writes one block per row); read later blocks too if rows start holding several.
export const TURN_GREP: readonly string[] = ["-n", "-o", "-a", "-P", "-e", "\"isSidechain\":true|\"type\":\"(?:user|assistant)\"(?=,\"(?:uuid|message)\":)(?=.*\\}$)|(?<=[\\[,])\\{(?:\"tool_use_id\":\"[^\"]*\",\"type\":\"tool_result\"|\"type\":\"tool_result\",\"tool_use_id\":\"[^\"]*\")|\"type\":\"tool_result\"|\"is_error\":true|(?<=[\\[,])\\{\"type\":\"tool_use\",\"id\":\"[^\"]*\"(?:,\"name\":\"[^\"]*\")?|\"role\":\"assistant\",\"content\":\\[\\{\"type\":\"text\",\"text\":\"(?:[^\"\\\\]|\\\\.)*(?=\")"]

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

const PROMPT_TEXT = /^"type":"user","message":\{"role":"user","content":(?:"|\[\{"type":"text","text":")/
const QUEUED_TEXT = /^"attachment":\{"type":"queued_command","prompt":(?:"|\[\{"type":"text","text":")/
const LATER_TEXT = '{"type":"text","text":"'
const QUEUED = '"attachment":{"type":"queued_command"'
const STAMP = /^"timestamp":"([^"]*)".*"promptSource":"([^"]*)"$/s

/** The rows of grep -n's output, each its pieces, in the transcript's order. */
function pieceRows(out: string): string[][] {
  const rows = new Map<string, string[]>()
  for (const line of out.split('\n')) {
    const colon = line.indexOf(':')
    if (colon < 1) continue
    const n = line.slice(0, colon)
    const piece = line.slice(colon + 1)
    const pieces = rows.get(n)
    if (pieces) pieces.push(piece)
    else rows.set(n, [piece])
  }
  return [...rows.values()]
}

/** A JSON string's body as text; cut inside a \uXXXX escape, the escape's start is dropped. */
function jsonText(body: string): string {
  for (let cut = 0; cut <= 5 && cut <= body.length; cut++) {
    try {
      return JSON.parse(`"${body.slice(0, body.length - cut)}"`) as string
    } catch {
      // cut inside an escape: one character less
    }
  }
  return ''
}

/** A text's first `n` characters (code points, as the Python filters cut them). */
function head(text: string, n: number): string {
  return text.length <= n ? text : Array.from(text).slice(0, n).join('')
}

/** The prompt rows of PROMPT_GREP's output. */
export function promptRowsFromGrep(out: string): DeckPromptRow[] {
  return pieceRows(out).flatMap(pieces => {
    const texts: string[] = []
    let stamp: RegExpExecArray | null = null
    for (const piece of pieces) {
      const first = PROMPT_TEXT.exec(piece)
      if (first) texts.push(jsonText(piece.slice(first[0].length)))
      else if (piece.startsWith(LATER_TEXT)) texts.push(jsonText(piece.slice(LATER_TEXT.length)))
      else stamp = STAMP.exec(piece) ?? stamp
    }
    return stamp ? [{ promptSource: stamp[2]!, timestamp: stamp[1]!, message: { content: head(texts.join('\n'), 2000) } }] : []
  })
}

const TURN_TEXT = '"role":"assistant","content":[{"type":"text","text":"'
const TURN_CALL = /^\{"type":"tool_use","id":"([^"]*)"(?:,"name":"([^"]*)")?$/
const TURN_RESULT = /^\{(?:"tool_use_id":"([^"]*)","type":"tool_result"|"type":"tool_result","tool_use_id":"([^"]*)")$/

/**
 * The messages of TURN_GREP's output as compactTurns reads them: an agent's row and any row that is
 * not user or assistant (system, attachment, summary) are left out, and rows of one role in a row
 * join into one message, as the api messages hold a reply Claude Code wrote one block per row.
 */
export function turnMessagesFromGrep(out: string): ApiMessage[] {
  const messages: { role: string; content: ApiBlock[] }[] = []
  for (const pieces of pieceRows(out)) {
    const role = pieces.includes('"type":"assistant"') ? 'assistant' : pieces.includes('"type":"user"') ? 'user' : undefined
    if (role === undefined || pieces.includes('"isSidechain":true')) continue
    const content: ApiBlock[] = []
    for (const piece of pieces) {
      const call = TURN_CALL.exec(piece)
      const result = TURN_RESULT.exec(piece)
      if (call) content.push({ type: 'tool_use', id: call[1], ...(call[2] === undefined ? {} : { name: call[2] }) })
      else if (result) content.push({ type: 'tool_result', tool_use_id: result[1] ?? result[2] })
      else if (piece === '"type":"tool_result"') content.push({ type: 'tool_result' })
      else if (piece === '"is_error":true' && content.at(-1)?.type === 'tool_result') content.at(-1)!.is_error = true
      else if (piece.startsWith(TURN_TEXT)) content.push({ type: 'text', text: jsonText(piece.slice(TURN_TEXT.length)) })
    }
    const last = messages.at(-1)
    if (last?.role === role) last.content.push(...content)
    else messages.push({ role, content })
  }
  return messages
}

/** One row from its IMAGE_GREP pieces; undefined for an agent's row or one with no uuid (or cut). */
function imageRow(pieces: string[]): DeckImageRow | undefined {
  let uuid: string | undefined
  let type: string | undefined
  let isMeta = false
  let promptSource = false
  let queuedCommand = false
  let pasted = 0
  let tool: string | null = null
  const blocks: string[] = []
  const texts: string[] = []
  const said = (body: string) => {
    blocks.push('text')
    texts.push(jsonText(body))
  }
  for (const piece of pieces) {
    let m: RegExpExecArray | null
    if ((m = PROMPT_TEXT.exec(piece))) {
      type = 'user'
      promptSource = true
      said(piece.slice(m[0].length))
    } else if ((m = QUEUED_TEXT.exec(piece))) {
      queuedCommand = true
      said(piece.slice(m[0].length))
    } else if (piece.startsWith(LATER_TEXT)) said(piece.slice(LATER_TEXT.length))
    else if (piece === QUEUED) queuedCommand = true
    else if (piece === '"isSidechain":true') return undefined
    else if (piece === '"isMeta":true') isMeta = true
    else if (piece === '"promptSource":"') promptSource = true
    else if ((m = /^"uuid":"([^"]*)"$/.exec(piece))) uuid = m[1]
    else if ((m = /^"type":"(\w+)"$/.exec(piece))) type = m[1]
    else if ((m = /^"imagePasteIds":\[([^\]]*)\]$/.exec(piece))) pasted = m[1] ? m[1].split(',').length : 0
    else if ((m = /^\{"type":"(\w+)"(?:,"id":"([^"]*)")?$/.exec(piece))) {
      if (blocks.length === 0 && m[1] === 'tool_use') tool = m[2] ?? null
      blocks.push(m[1]!)
    }
  }
  if (uuid === undefined) return undefined
  const queued = type === 'attachment' && queuedCommand
  const prompt = queued || (type === 'user' && promptSource)
  return {
    uuid,
    type,
    isMeta,
    attachment: queuedCommand ? 'queued_command' : undefined,
    prompt,
    queued,
    blocks,
    pasted: queuedCommand ? pasted : 0,
    text: prompt ? head(texts.join('\n').trim(), 500) : '',
    tool,
  }
}

/**
 * The rows of IMAGE_GREP's output that the deck's image rows need: from each prompt with an
 * image (or queued prompt) through the rows under it, to the first assistant row.
 */
export function imageRowsFromGrep(out: string): DeckImageRow[] {
  const found: DeckImageRow[] = []
  let open = false
  for (const pieces of pieceRows(out)) {
    const row = imageRow(pieces)
    if (row === undefined || (!open && !(row.prompt && row.blocks.includes('image')))) continue
    found.push(row)
    open = row.type !== 'assistant'
  }
  return found
}

/**
 * The image rows of an IMAGE_GREP run, or none (no image links drawn) when the read failed: an
 * error (a string: it timed out or did not start), grep's exit 2, or output cut at the 4 MiB cap.
 * `skipped` hears why.
 */
export function imageRowsFromRun(read: ProcessRunResult | string, skipped: (why: string) => void = () => undefined): DeckImageRow[] {
  // grep exits 1 when no row matched (a transcript with no rows yet), 2 on an error.
  if (typeof read !== 'string' && read.exitCode <= 1 && !read.isStdoutTruncated) return imageRowsFromGrep(read.stdout)
  skipped(typeof read === 'string' ? read : read.exitCode > 1 ? `grep exit ${read.exitCode}: ${read.stderr.trim()}` : 'grep output over the 4 MiB cap')
  return []
}

// Each turn_duration row's duration and time (Claude Code writes the duration before the time):
// a turn woken by a background task counts from an earlier turn's start there, so its row's key is
// told from deck's by when it was written.
export const TURN_DURATION_GREP: readonly string[] = ['-o', '-a', '-E', '"subtype":"turn_duration","durationMs":[0-9]+,.*"timestamp":"[^"]+"']
const TURN_DURATION = /"durationMs":(\d+),.*"timestamp":"([^"]+)"/

/** The turn_duration rows of TURN_DURATION_GREP's output: each duration and its row's time (ms); a piece with no valid time is left out. */
export function turnDurationsFromGrep(out: string): { durationMs: number; at: number }[] {
  return out.split('\n').flatMap(piece => {
    const found = TURN_DURATION.exec(piece)
    const at = found ? Date.parse(found[2]!) : NaN
    return found && !Number.isNaN(at) ? [{ durationMs: Number(found[1]), at }] : []
  })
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
