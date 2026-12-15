// The hint hook for made scripts (skills/claude-audit/script_suggest.py, `decide <id> made --path`): a
// Bash call that runs a made script appends one use to script-suggest/uses.jsonl (the daily scan folds
// it into decisions.json); a call that copies one (the scan's code-only, normalize and Jaccard test)
// runs as written and its result gets one context note naming the script, once per session, agent
// and script. The ports below give the Python functions' results on every tests/script-vectors.ts vector.
import type { EngineInterface, On } from 'claude-code'

import { claudeDir, isObject } from './config'
import { appendLine, logError } from './health-log'

export const MIN_CHARS = 300
export const SIMILAR = 0.5

// Python's str regexes read \w, \d, \s and \b as Unicode and JS's as ASCII, so the classes are
// spelled out (checked against Python 3.14's re over every code point): \w = W, \d = \p{Nd}, \s = S.
const W = String.raw`\p{L}\p{N}_`
const S = String.raw`\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`
// str.splitlines' breaks.
const LINES = /\r\n|[\n\x0b\x0c\r\x1c-\x1e\x85\u2028\u2029]/u
const SPACES = new RegExp(`[${S}]+`, 'u')

// script_suggest.py HEREDOC and CODE_HEREDOC; \b before a word is (?<![W]), after one (?![W]).
const HEREDOC = new RegExp(String.raw`(?<!<)<<(-?)[${S}]*(['"]?)([A-Za-z_][${W}]*)\2`, 'u')
const INTERP = String.raw`(?<![${W}])(?:python3?|bash|sh|zsh|node|perl|ruby)(?:[${S}]+-[A-Za-z]+)*`
const CODE_HEREDOC = new RegExp(
  INTERP + String.raw`(?:[${S}]+-(?:[${S}][^\n<]*)?|[${S}]*)<<` +
    String.raw`|(?<![${W}])(?:cat|tee)(?![${W}])(?=[^\n]*<<)[^\n]*\.(?:py|sh|bash|js|mjs|ts|pl|rb)(?![${W}])`,
  'u',
)
const VOLATILE: readonly [RegExp, string][] = [
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<uuid>'],
  [new RegExp(String.raw`(?<![${W}.])/(?:[${W}.@+\-]+/)*[${W}.@+\-]+/?`, 'gu'), '<path>'],
  [new RegExp(String.raw`(?<![${W}])[0-9a-f]{7,}(?![${W}])`, 'gu'), '<hex>'],
  [new RegExp(String.raw`(?<![${W}])\p{Nd}+(?![${W}])`, 'gu'), '<n>'],
]

/** script_suggest.py code_only: the command without the bodies of its data heredocs. */
export function codeOnly(command: string): string {
  const out: string[] = []
  let end: { word: string; tabs: boolean } | undefined
  let keep = true
  for (const line of command.split('\n')) {
    if (end !== undefined) {
      if ((end.tabs ? line.replace(/^\t+/, '') : line) === end.word) {
        end = undefined
        out.push(line)
      } else if (keep) out.push(line)
      continue
    }
    out.push(line)
    const m = HEREDOC.exec(line)
    if (m) {
      end = { word: m[3]!, tabs: m[1] === '-' }
      keep = CODE_HEREDOC.test(line)
    }
  }
  return out.join('\n')
}

/** script_suggest.py normalize: the set of lines, volatile tokens replaced and whitespace collapsed. */
export function normalize(command: string): Set<string> {
  for (const [pattern, token] of VOLATILE) command = command.replace(pattern, token)
  return new Set(command.split(LINES).map(line => line.split(SPACES).filter(Boolean).join(' ')).filter(Boolean))
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  let both = 0
  for (const line of a) if (b.has(line)) both++
  const union = a.size + b.size - both
  return union ? both / union : 0
}

/** A decisions.json entry with status made and a path. */
export type Made = { id: string; path: string; lines: Set<string> }

/** The made entry the command copies best at SIMILAR or more; none under MIN_CHARS of code. */
export function matchMade(command: string, made: Made[]): Made | undefined {
  const code = codeOnly(command)
  // Python's len counts code points.
  if (code.length < MIN_CHARS || [...code].length < MIN_CHARS) return undefined
  const lines = normalize(code)
  let best: Made | undefined
  let score = 0
  for (const m of made) {
    const j = jaccard(lines, m.lines)
    if (j >= SIMILAR && j > score) [best, score] = [m, j]
  }
  return best
}

/** The quote open at index `end` of `command`: '', ' or ". */
function quoteAt(command: string, end: number): string {
  let quote = ''
  for (let i = 0; i < end; i++) {
    const c = command[i]
    if (quote === "'") quote = c === "'" ? '' : quote
    else if (c === '\\') i++
    else if (quote === '"') quote = c === '"' ? '' : quote
    else if (c === "'" || c === '"') quote = c
  }
  return quote
}

/** The made entry whose path, or its `~/` form, the command contains as a whole shell word. */
export function runsMade(command: string, made: Made[], home: string): Made | undefined {
  // The path must start and end where a shell word does: /x/bin/foo and /bin/foo2.py are not /bin/foo,
  // nor is "/bin/foo bar" in quotes.
  const runs = (path: string) => {
    for (let at = command.indexOf(path); at !== -1; at = command.indexOf(path, at + 1)) {
      if (at > 0 && !/[\s'"`;|&()<>]/.test(command[at - 1]!)) continue
      let end = at + path.length
      let quote = quoteAt(command, end)
      // A closing quote right after the path ends its word.
      if (quote !== '' && command[end] === quote) [end, quote] = [end + 1, '']
      if (quote === '' && (end === command.length || /[\s;|&()<>]/.test(command[end]!))) return true
    }
    return false
  }
  return made.find(m => runs(m.path) || (m.path.startsWith(`${home}/`) && runs(`~/${m.path.slice(home.length + 1)}`)))
}

export function note(m: Made): string {
  return `deck: a saved script does this job: ${m.path}. Run \`${m.path} --help\` for its arguments and call it instead of an inline script.`
}

/** decisions.json's made entries with a path; none for no JSON list. An entry in another shape is skipped. */
export function parseMade(text: string): Made[] {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  return value.flatMap(d =>
    isObject(d) && d.status === 'made' && typeof d.id === 'string' && typeof d.path === 'string' && d.path !== '' && Array.isArray(d.lines)
      ? [{ id: d.id, path: d.path, lines: new Set(d.lines.filter((line): line is string => typeof line === 'string')) }]
      : [],
  )
}

let cache: { mtimeMs: number; made: Made[] } | undefined
// Session, agent and script ids of the notes given in this process.
const hinted = new Set<string>()

/** The made list, read again only when decisions.json's mtime changes; none without the file. */
async function loadMade($: EngineInterface, file: string): Promise<Made[]> {
  const stat = await $.fs.stat(file).catch(() => undefined)
  if (stat === undefined) return []
  if (cache?.mtimeMs !== stat.mtimeMs) cache = { mtimeMs: stat.mtimeMs, made: parseMade(await $.fs.read(file)) }
  return cache.made
}

/** The Bash tool.call hook; register.tsx calls it right after registerEconomy. */
export function registerScriptHint(on: On): void {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const dir = `${await claudeDir($)}/claude-deck/script-suggest`
    const made = await loadMade($, `${dir}/decisions.json`)
    if (made.length === 0) return next(e)
    const used = runsMade(e.command, made, (await $.env.get('HOME')) ?? '')
    if (used !== undefined) {
      await appendLine($, `${dir}/uses.jsonl`, `${JSON.stringify({ id: used.id, ts: new Date().toISOString() })}\n`)
      return next(e)
    }
    const m = matchMade(e.command, made)
    if (m === undefined) return next(e)
    const key = JSON.stringify([await $.session.id(), e.agentId ?? 'main', m.id])
    if (hinted.has(key)) return next(e)
    // Taken before the call runs, so a parallel copy in the same context gets no second note;
    // given back when no note goes out (a deny, a throw).
    hinted.add(key)
    let noted = false
    try {
      const ran = await next(e)
      if (ran.deny !== undefined) return ran
      noted = true
      return { ...ran, context: [...(ran.context ?? []), note(m)] }
    } finally {
      if (!noted) hinted.delete(key)
    }
  }).catch(($, e, next) => {
    logError($, `deck: the script hint hook: ${next.error.kind} ${next.error.message ?? ''}`)
    return next(e)
  })
}
