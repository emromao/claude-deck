// The health checks that read settings-side files: deck's install, its config file,
// the key sets and the forced rows. Each is a pure function over the inputs readInputs reads once.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { DeckAgentRule, DeckConfigValues } from '../types'
import { agentFiles, conflictLine, modelConflicts, readInstructions } from './agents'
import { claudeDir, DEFAULT_CONFIG, isObject, parseStored } from './config'
import { MODEL_IDS } from './claude'
import { readManaged, sessionWarnings } from './forced'
import { keySetOf, keysOn } from './keybindings'
import { parseObject, readSettings } from './settings-file'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

export type HealthStatus = 'pass' | 'problem' | 'info'
// `ignoreKey`: the stable part of a fact that holds moving numbers; an Ignore matches it in place of the fact.
export type HealthCheck = { id: string; status: HealthStatus; fact: string; cause: string; fix: string; ignoreKey?: string }
export type HealthInputs = {
  values: DeckConfigValues; dir: string; root: string; now: number
  manifest?: string; installed?: string; settings?: string; keybindings?: string; config?: string; drift?: string
  env: Readonly<Record<string, string | undefined>>
  managed?: Record<string, unknown>; deckFiles: { name: string; mtimeMs: number }[]
}

const INSTALL_FIX = 'run the install, then restart'
const BAD_COPY = /^config\.json\.bad-\d+$/
const CODE_MODE_FLAG = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'

/** The files the checks read, each once; a missing or unreadable file is undefined, never a throw. */
export async function readInputs($: EngineInterface): Promise<HealthInputs> {
  const dir = await claudeDir($)
  const root = $.plugin.root
  const text = (path: string): Promise<string | undefined> => $.fs.read(path).catch(() => undefined)
  const [config, now, manifest, installed, settings, keybindings, stored, drift, managed, deckFiles, env] = await Promise.all([
    read($, CONFIG),
    $.clock.now(),
    text(`${root}/.claude-plugin/plugin.json`),
    text(`${dir}/plugins/installed_plugins.json`),
    readSettings($).then(one => one.text, () => undefined),
    text(`${dir}/keybindings.json`),
    text(`${dir}/claude-deck/config.json`),
    text(`${dir}/claude-deck/spend-drift.txt`),
    readManaged($).catch(() => undefined),
    $.fs.list(`${dir}/claude-deck`).catch(() => []),
    // The engine lists each env name a module reads, so every $.env.get takes a literal.
    Promise.all([
      $.env.get('ANTHROPIC_BASE_URL').catch(() => undefined),
      $.env.get('ANTHROPIC_AUTH_TOKEN').catch(() => undefined),
      $.env.get('ANTHROPIC_CUSTOM_HEADERS').catch(() => undefined),
      $.env.get('CLAUDE_CODE_EXPERIMENTAL_CODE_MODE').catch(() => undefined),
    ]).then(([ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_CUSTOM_HEADERS, CLAUDE_CODE_EXPERIMENTAL_CODE_MODE]) =>
      ({ ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_CUSTOM_HEADERS, CLAUDE_CODE_EXPERIMENTAL_CODE_MODE })),
  ])
  return { values: config.values, dir, root, now, manifest, installed, settings, keybindings, config: stored, drift, managed, deckFiles, env }
}

/** install.version: the marketplace copy deck runs from is the installed one, at its manifest's version, the only deck copy enabled. */
export function installCheck(inp: HealthInputs): HealthCheck {
  const id = 'install.version'
  if (!inp.root.startsWith(`${inp.dir}/plugins/cache/`)) return { id, status: 'info', fact: `dev load: ${inp.root}`, cause: 'deck runs from a folder outside the plugin cache', fix: 'none' }
  const version = parseObject(inp.manifest)?.version
  const plugins = parseObject(inp.installed)?.plugins
  const entries = Object.entries(isObject(plugins) ? plugins : {})
    .filter(([key]) => key.startsWith('deck@'))
    .flatMap(([, list]) => (Array.isArray(list) ? list : []))
  const entry = entries.find(one => isObject(one) && one.installPath === inp.root) as Record<string, unknown> | undefined
  const on = parseObject(inp.settings)?.enabledPlugins
  const enabled = Object.entries(isObject(on) ? on : {})
    .filter(([key, value]) => key.startsWith('deck@') && value === true)
    .map(([key]) => key)
  const facts = [
    entry === undefined ? `installed_plugins.json has no deck entry for ${inp.root}` : '',
    entry !== undefined && entry.version !== version ? `running ${String(version)}, installed_plugins.json says ${String(entry.version)}` : '',
    enabled.length !== 1 ? `${enabled.length} deck copies enabled${enabled.length > 0 ? `: ${enabled.join(', ')}` : ''}` : '',
  ].filter(one => one !== '')
  if (facts.length === 0) return { id, status: 'pass', fact: `deck ${String(version)} from the marketplace`, cause: '', fix: '' }
  return { id, status: 'problem', fact: facts.join('; '), cause: 'an update or a second install left the copies apart', fix: INSTALL_FIX }
}

/**
 * config.parse: config.json parses, and no config.json.bad-<ms> is newer than the baseline: the last
 * pass, else the previous result's time, else one interval ago (so an old copy does not warn forever).
 */
export function configCheck(inp: HealthInputs, lastPass?: number, previous?: number): HealthCheck {
  const id = 'config.parse'
  const minutes = Number(inp.values['health.intervalMin'])
  // A non-number interval counts as 60 minutes: NaN would pass every copy.
  const since = lastPass ?? previous ?? inp.now - (Number.isFinite(minutes) ? minutes : 60) * 60_000
  const copies = inp.deckFiles.filter(one => BAD_COPY.test(one.name)).sort((a, b) => b.mtimeMs - a.mtimeMs)
  const newer = copies.filter(one => one.mtimeMs > since)
  const warning = parseStored(inp.config).warning
  if (warning === '' && newer.length === 0) return { id, status: 'pass', fact: 'config.json parses', cause: '', fix: '' }
  const fact = [warning, newer.length > 0 ? `${newer.length} new bad copies of config.json` : ''].filter(one => one !== '').join('; ')
  const fix = copies.length > 0
    ? `compare ${inp.dir}/claude-deck/${copies[0]!.name} with config.json, then delete the copy`
    : 'fix config.json, or change a row: deck keeps it as config.json.bad-<ms>'
  return { id, status: 'problem', fact, cause: 'config.json was written by hand or cut short', fix }
}

/** codemode.gate: the user flag turns Code Mode on, but auth and base URL settings can block it. */
export function codeModeCheck(inp: HealthInputs): HealthCheck {
  const id = 'codemode.gate'
  const user = parseObject(inp.settings)
  const userEnv = isObject(user?.env) ? user.env : undefined
  const managedEnv = isObject(inp.managed?.env) ? inp.managed.env : undefined
  const flagOn = (value: unknown) => value === '1' || value === 'true'  // as envFlagsOn reads it
  if (!flagOn(userEnv?.[CODE_MODE_FLAG])) {
    if (flagOn(managedEnv?.[CODE_MODE_FLAG]) || flagOn(inp.env[CODE_MODE_FLAG])) {
      return {
        id, status: 'problem', fact: `${CODE_MODE_FLAG} set outside settings.json`,
        cause: 'Claude Code reads it only from the user settings.json env', fix: 'turn the Code Mode row On',
      }
    }
    return { id, status: 'pass', fact: 'Code Mode Off', cause: '', fix: '' }
  }

  const env = (name: string) => [managedEnv?.[name], userEnv?.[name], inp.env[name]]
    .find((value): value is string => typeof value === 'string' && value !== '')
  const blocks: string[] = []
  const url = env('ANTHROPIC_BASE_URL')
  if (url) {
    let host = ''
    try { host = new URL(url).hostname } catch { /* An invalid URL has no host. */ }
    if (!host) blocks.push(`ANTHROPIC_BASE_URL is no URL: ${url.slice(0, 60)}`)
    else if (host !== 'api.anthropic.com') blocks.push(`ANTHROPIC_BASE_URL points to ${host}`)
  }
  if (inp.managed?.apiKeyHelper || user?.apiKeyHelper) blocks.push('apiKeyHelper is set')
  if (env('ANTHROPIC_AUTH_TOKEN')) blocks.push('ANTHROPIC_AUTH_TOKEN is set')
  if (/^\s*(authorization|x-api-key)\s*:/im.test(env('ANTHROPIC_CUSTOM_HEADERS') ?? '')) blocks.push('ANTHROPIC_CUSTOM_HEADERS sends an auth header')
  if (blocks.length) {
    return {
      id, status: 'problem', fact: `Code Mode On, but Claude Code turns it off: ${blocks.join('; ')}`,
      cause: "Code Mode needs requests that go straight to the Anthropic API with the account's own sign-in",
      fix: 'remove the listed setting, or turn the Code Mode row Off', ignoreKey: 'codemode.blocked',
    }
  }
  return { id, status: 'pass', fact: 'Code Mode On: no setting blocks it; the policy read shows at start', cause: '', fix: '' }
}

/**
 * keys.text / keys.chat: the row's press stores its value (pressKeys), so a part of the set is
 * judged by it: stored On, the file was deck's and an edit took a pair out; never pressed, the
 * pairs there are the user's own. None of the set is Off, all is On.
 */
export function keysCheck(inp: HealthInputs, set: 'text' | 'chat'): HealthCheck {
  const id = set === 'text' ? 'keys.text' : 'keys.chat'
  const name = set === 'text' ? 'text editing keys' : 'chat keys'
  const label = set === 'text' ? 'Text editing keys' : 'Chat keys'
  const on = inp.values[set === 'text' ? 'select.textKeys' : 'select.chatKeys'] === true
  const { keys, context } = keySetOf(set)
  const pairs = Object.entries(keys)
  const there = ([key, action]: [string, string]) => keysOn(inp.keybindings, { [key]: action }, context)
  const named = (list: [string, string][]) => list.map(([key, action]) => `${key} ${action}`).join(', ')
  const missing = pairs.filter(one => !there(one))
  // All gone is Off only with the row never pressed; stored On, an edit took the set out.
  if (missing.length === pairs.length && !on) return { id, status: 'pass', fact: `${name} Off`, cause: '', fix: '' }
  if (missing.length === 0) return { id, status: 'pass', fact: `${name} in keybindings.json`, cause: '', fix: '' }
  if (on) return { id, status: 'problem', fact: `keybindings.json lacks ${missing.length} of deck's ${pairs.length} ${name}: ${named(missing)}`, cause: 'keybindings.json was edited or replaced', fix: `press the ${label} row in the layout tab: it writes the missing pairs back` }
  return { id, status: 'pass', fact: `${name} Off: keybindings.json holds ${pairs.length - missing.length} of deck's ${pairs.length} (${named(pairs.filter(there))}) from outside deck`, cause: '', fix: '' }
}

/** keys.leader: the leader chords in keybindings.json, On or Off; never a problem. */
export function leaderCheck(inp: HealthInputs): HealthCheck {
  const { keys, context } = keySetOf('leader')
  const on = keysOn(inp.keybindings, keys, context)
  return { id: 'keys.leader', status: 'pass', fact: `leader keys ${on ? 'On' : 'Off'} in keybindings.json`, cause: '', fix: '' }
}

/** A Claude id's family and version (major * 100 + minor); undefined for another id. */
function modelVersion(id: string): { family: string; version: number } | undefined {
  // A date after the version (claude-opus-4-20250514) is no minor.
  const [, family, major, minor] = /claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/.exec(id) ?? []
  return family === undefined ? undefined : { family, version: Number(major) * 100 + Number(minor ?? 0) }
}

/** model.table: the model that answered the checking session's last request (undefined: none yet) is no newer than deck's table names for its family. */
export function modelTableCheck(id: string | undefined): HealthCheck {
  const used = id === undefined ? undefined : modelVersion(id)
  const known = used === undefined || !Object.hasOwn(MODEL_IDS, used.family) ? undefined : modelVersion(MODEL_IDS[used.family]!)
  if (used === undefined || known === undefined || used.version <= known.version) return { id: 'model.table', status: 'pass', fact: id ?? 'no request yet', cause: '', fix: '' }
  return { id: 'model.table', status: 'problem', fact: `the model in use, ${id}, is newer than deck's model table (${MODEL_IDS[used.family]})`, cause: 'this deck release is older than the model, so its effort row sets another model', fix: 'update deck' }
}

/**
 * model.prices: the price table has a row of its own for each model used this month, from spend-drift.txt
 * (economy/spend-scan.py: `none <id>`, `older <id>`). A Claude model is a problem; another provider's with
 * no price is info: deck cannot know each of them.
 */
export function modelPricesCheck(drift: string | undefined): HealthCheck {
  const id = 'model.prices'
  const found = [...(drift ?? '').matchAll(/^(none|older) ([A-Za-z0-9._:/@[\]-]{1,80})$/gm)].map(([, kind, model]) => ({ kind, model: model! }))
  if (found.length === 0) return { id, status: 'pass', fact: 'no model this month lacks its price', cause: '', fix: '' }
  const claude = found.some(one => one.model.includes('claude-'))
  const named = (kind: string): string => {
    const models = found.filter(one => one.kind === kind).map(one => one.model)
    return models.slice(0, 3).join(', ') + (models.length > 3 ? ` +${models.length - 3}` : '')
  }
  const facts = [
    named('none') === '' ? '' : `no price, counted as $0: ${named('none')}`,
    named('older') === '' ? '' : `priced as an older model: ${named('older')}`,
  ].filter(one => one !== '')
  return {
    id, status: claude ? 'problem' : 'info', fact: facts.join('; '),
    cause: "deck's price table has no row for these models, so the spend line and the economy report are wrong for them",
    fix: claude ? 'update deck' : 'none',
  }
}

/** forced.rows: this session's forced and inert claude rows, as info; never a problem. */
export async function forcedCheck($: EngineInterface): Promise<HealthCheck> {
  const line = await sessionWarnings($)
  if (line === undefined) return { id: 'forced.rows', status: 'pass', fact: 'none', cause: '', fix: '' }
  return { id: 'forced.rows', status: 'info', fact: line, cause: 'a settings layer above the user file sets these rows', fix: 'none' }
}

/**
 * engine.patch: with Frame hold On, whether the launch wrapper started the checking session with the key
 * filter's output hold (CLAUDE_DECK_HOLD=1), from its CLAUDE_DECK_FRAMEHOLD (on, off). A session the
 * wrapper did not start has none.
 */
export async function frameHoldCheck($: EngineInterface, values: DeckConfigValues): Promise<HealthCheck> {
  const id = 'engine.patch'
  if (values['layout.frameHold'] !== true) return { id, status: 'pass', fact: 'Frame hold Off', cause: '', fix: '' }
  const state = (await $.env.get('CLAUDE_DECK_FRAMEHOLD')) ?? ''
  if (state === '') return { id, status: 'info', fact: "the checking session started without this deck's launch wrapper (or with an older one)", cause: 'Frame hold needs the launch wrapper', fix: "start claude through deck's bin/claude" }
  if (state === 'off') return { id, status: 'info', fact: 'Frame hold was Off when the checking session started', cause: 'the switch changed after the start', fix: 'none: the next session holds the output' }
  if ((await $.env.get('CLAUDE_DECK_HOLD')) === '1') return { id, status: 'pass', fact: 'the output hold stops the blink', cause: '', fix: '' }
  return { id, status: 'problem', fact: 'the checking session started without the output hold', cause: 'the output hold needs python3 on PATH and a terminal on stdin', fix: 'install python3, then start a new session' }
}

/** agents.models: md lines and agent files naming another model than an agents-tab row; a problem when an if-unset row is defeated, else info. */
export async function agentsModelCheck($: EngineInterface, values: DeckConfigValues): Promise<HealthCheck> {
  const found = modelConflicts(values['agents.rules'] as Record<string, DeckAgentRule>, agentFiles(), await readInstructions($))
  if (found.length === 0) return { id: 'agents.models', status: 'pass', fact: 'none', cause: '', fix: '' }
  return {
    id: 'agents.models',
    status: found.some(one => !one.force) ? 'problem' : 'info',
    fact: `${found.length}: ${conflictLine(found[0]!)}`,
    cause: 'an instruction or agent file names its own model, so an if-unset agents row never applies',
    fix: 'remove the md line, or set the row to always',
  }
}
