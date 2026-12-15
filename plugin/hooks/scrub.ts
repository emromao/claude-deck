// The secret scrub the report exports run before they write: a value under a secret-looking key goes
// whole, MCP server and hook entries keep their names and types only, and every string loses the
// known token shapes.
import { isObject } from './config'

export const REDACTED = '<redacted>'
// No bare `key`: deck rows such as select.textKeys keep their values. No count `tokens` (max_tokens, input_tokens,
// the economy report's savings_tokens) and no `author` (includeCoAuthoredBy); `authorization` and `authorise` still match.
export const SECRET_KEY = /api[_-]?key|private[_-]?key|session[_-]?key|access[_-]?key|token(?!s)|(?<!(max|min|input|output|read|creation|cache|savings)[_-]?)tokens|secret|passw(or)?d|auth(?!or(?!i[sz]))|credential|cookie|bearer/i

// Each shape and what it becomes; a group the replacement names stays.
const SHAPES: readonly [RegExp, string][] = [
  // A block cut before its END line goes to the text's end.
  [/-----BEGIN [^-\n]*-----(?:[\s\S]*?-----END [^-\n]*-----|[\s\S]*$)/g, REDACTED],
  // The user:pass part of a URL, up to its last @ before the path.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#:@]*:[^\s/?#]*@/gi, `$1${REDACTED}@`],
  // No \b: an env name such as GITHUB_TOKEN= or OPENAI_API_KEY= has a word char before the key.
  [/(?<![a-z0-9])((?:access_)?token=|api[_-]?key=)[^\s&#"']+/gi, `$1${REDACTED}`],
  [/\b(bearer\s+)[^\s"',;]+/gi, `$1${REDACTED}`],
  // A header value; its scheme word (Basic, Bearer) stays.
  [/\b((?:x-api-key|authorization):[ \t]*(?:(?:basic|bearer|digest|token)[ \t]+)?)[^\s"',;]+/gi, `$1${REDACTED}`],
  [/\beyJ[\w-]*\.[\w-]+\.[\w-]*/g, REDACTED],
  // sk-ant- keys too.
  [/\bsk-[\w-]+/g, REDACTED],
  [/\b(?:gh[pousr]_|github_pat_)\w+/g, REDACTED],
  [/\bglpat-[\w-]+/g, REDACTED],
  [/\bxox[abposr]-[\w-]+/g, REDACTED],
  [/\bAIza[\w-]{35}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
]

const MCP_KEYS: readonly string[] = ['mcpServers', 'managedMcpServers']

const objectOf = (value: unknown): Record<string, unknown> => (isObject(value) ? value : {})
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** `text` with every known token shape replaced by REDACTED. */
export function scrubText(text: string): string {
  return SHAPES.reduce((out, [shape, by]) => out.replace(shape, by), text)
}

/** One key's value: a secret key's whole (a number or a boolean aside), MCP servers and hooks as names and types, else walked on. */
function scrubUnder(key: string, value: unknown): unknown {
  if (SECRET_KEY.test(key) && typeof value !== 'number' && typeof value !== 'boolean') return REDACTED
  if (MCP_KEYS.includes(key)) return Object.fromEntries(Object.entries(objectOf(value)).map(([name, server]) => [name, { type: scrub(objectOf(server).type) }]))
  if (key === 'hooks') {
    return Object.fromEntries(Object.entries(objectOf(value)).map(([event, groups]) => [
      event,
      listOf(groups).map(group => ({ matcher: scrub(objectOf(group).matcher), types: listOf(objectOf(group).hooks).map(one => scrub(objectOf(one).type)) })),
    ]))
  }
  return scrub(value)
}

/** `value` walked through its objects and arrays, scrubbed as the header says; numbers, booleans and null stay. */
export function scrub(value: unknown): unknown {
  if (typeof value === 'string') return scrubText(value)
  if (Array.isArray(value)) return value.map(scrub)
  if (!isObject(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, scrubUnder(key, one)]))
}
