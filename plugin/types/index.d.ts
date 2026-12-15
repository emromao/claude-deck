/** One entry of the settings list (settings/list.json): the panel draws one control per entry. */
export type DeckSetting = {
  key: string
  label: string
  section: 'layout' | 'metrics' | 'status' | 'selection' | 'colors' | 'claude' | 'agents' | 'plugins' | 'hooks' | 'economy' | 'models'
  type: 'bool' | 'choice' | 'text' | 'number' | 'itemList' | 'color' | 'highlight' | 'agentRules' | 'keepalive'
  /** A `choice`'s values, in the order the panel steps through them. */
  choices?: string[]
  choicesFrom?: 'mcpServers'
  default: unknown
  /** An `itemList`'s items; its value is a DeckItem per item, in the order shown. */
  items?: { key: string; label: string }[]
  /**
   * Where the value applies besides deck's config file (absent: only there): a theme key, a `/config`
   * row, a settings key, an `env` name or a `permissions.deny` rule of ~/.claude/settings.json, one
   * model's `modelSettings` entry, a group of `env` names, `permissions.defaultMode` or a cache TTL
   * key there, a key set of
   * ~/.claude/keybindings.json, a ponytail file, or deck's rule files in ~/.claude/rules.
   */
  applies?: 'theme' | 'config' | 'settings' | 'env' | 'deny' | 'modelEffort' | 'envFlags' | 'permissionMode' | 'cacheTtl' | 'keybindings' | 'ponytail' | 'rules'
  /** The theme key, `/config` row key, settings key, env name, deny rule, model id, cache TTL key, key set (`text`, `chat`), or ponytail row (`band`, `effort`) the entry applies to; needed with `applies` but a keybindings, envFlags or rules one. */
  target?: string
  /** A `deny` row's other spellings of its rule: any of them in the deny list shows the row On, Off removes them all, On writes only `target`. */
  aliases?: string[]
  /** A cache TTL row's env name its Off step writes "1" of (the main row): Off adds it to `env`, any other step removes it. */
  off?: string
  /** An `envFlags` row's env names: On writes "1" to each, Off removes each. */
  targets?: string[]
  /** An `envFlags` row read inverted: Off writes "1" (an absence is On), as the auto-updates row. */
  invert?: boolean
  /** The row changes token or cache use: the economy report's REGISTRY must cover it (the coverage test reads it). */
  economy?: boolean
  /** A `number` row's bounds (number rows only): the typed value must be a whole number within them. */
  min?: number
  max?: number
  /** A `number` row's word (number rows only): its field takes it as well, stored as that string (the code box's `prompt`). */
  word?: string
  /**
   * A settings `choice` row's values by choice name: a pick writes the name's value, a name with none
   * (Default, Not set) removes the key; shown is the name whose value equals the live one, else custom.
   * The press order stays the `choices` list's.
   */
  presets?: Record<string, unknown>
  /** A settings `text` row written as a JSON array: the text split on this separator, empty parts dropped; shown joined by it. */
  split?: string
  /** An env name, or several, whose presence (any value) leaves the row without effect, as DISABLE_TELEMETRY the prompt suggestions. */
  requiresEnvAbsent?: string | string[]
  /** A row whose effect needs feature flags: the saved-flags switch in the start env lifts its telemetry names from requiresEnvAbsent. */
  readsSavedFlags?: true
  /**
   * A held row's settings key path (`env.ENABLE_TOOL_SEARCH`): a press stores the value in deck's
   * stored file only, and the launch wrapper (bin/claude) passes it to the next session as `--settings`.
   */
  hold?: string
  /** What the row does, drawn dim after its control. */
  hint?: string
  /** The heading the row draws under, in a section drawn in parts. */
  part?: string
}

/** One item of an `itemList` value: shown or hidden, on the line's left or right side. */
export type DeckItem = { key: string; shown: boolean; side: 'left' | 'right' }

/**
 * One agent type's defaults (an `agentRules` value maps each type, `'*'` for all, to one): a model and
 * an effort, each filled (only when the call and the agent's file name none) or forced. Absent: not set.
 */
export type DeckAgentRule = { model?: string; effort?: string; forceModel?: boolean; forceEffort?: boolean }

/** Values by setting key: what the config file stores, or every key's effective value. */
export type DeckConfigValues = Record<string, unknown>

/** What the mod knows of a session and the status line script reads from its facts file. */
/** `pinModel` and `pinEffort`: the session's pin (pin.ts) where the status line shows it, '' or absent for none. */
export type DeckStatusFacts = { mode: string; ultracode: boolean; name: string; keepalive: number; pinModel?: string; pinEffort?: string }

/** The config atom: the effective values, and the config file's problem ('' when none). */
export type DeckConfigState = { values: DeckConfigValues; warning: string }

/** One line of a session's economy log (~/.claude/claude-deck/economy/<session>.jsonl): what one feature did to one tool call, in chars; an ask also logs the choice. */
export type DeckEconomyLog = {
  time: string
  agent: string
  feature: 'coldGuard' | 'cacheOffBlock' | 'coldPeerOut' | 'coldPeerIn' | 'cmdDiet' | 'rmRf' | 'pushForce' | 'resetHard' | 'clean' | 'findRoot' | 'pkillF' | 'pinModelEffort' | 'blockFast' | 'blockOpusplan' | 'confirmModelSwitch' | 'spendSoft' | 'spendHard' | 'promptAdvisor' | 'haikuCap' | 'widthNote'
  tool: string
  before_chars: number
  after_chars: number
  /** The cold guards' answer; the spend guard's: the person's continue or stop, or no answer before the cache expiry (auto-); the prompt advisor's: switch, keep, cancel, pass (no big mismatch) or error. */
  choice?: 'send' | 'cancel' | 'error' | 'block' | 'continue' | 'stop' | 'auto-continue' | 'auto-stop' | 'switch' | 'keep' | 'pass'
  /** The prompt advisor: its Haiku check's input and output tokens. */
  in_tokens?: number
  out_tokens?: number
  /** The spend guard: the turn's spend in USD at the question. */
  usd?: number
  /** The context tokens the guard judged (the cold blocks and the cache-off block); the economy report prices it, absent on old lines. */
  tokens?: number
  /** The TTL the guard called the cache cold over; `?` when none is readable. */
  ttl?: string
  /** The peer session the cold peer out block refused. */
  target?: string
  /** The feature drew the event into its holdout sample and skipped its action on purpose. */
  holdout?: true
  /** The command diet: the Bash call's tool_use_id, so the report finds the call's own result in either arm. */
  tool_use_id?: string
  /** The command diet: the rules (cmd-diet.ts Rule.name) that added flags, or would have in the holdout. */
  rules?: string[]
}

/** One image the draft names, as its thumbnail draws it (hooks/thumbnails.tsx). */
export type PastedImage = {
  n: number
  /** Absolute path of the PNG to draw (the cached paste or its converted copy); null when it can't be found. */
  path: string | null
  /** Pixel size; null when unknown, and the tile falls back to a default shape. */
  size: { width: number; height: number } | null
}

/**
 * A session's B keepalive ledger (hooks/keepalive-ledger.ts): the savings in input-token equivalents;
 * `expiresAt` with `ttl` is the cache state the last write saw, written `atMs` (a turn end or a ping),
 * which dates a cold return.
 */
export type DeckKeepaliveLedger = { ledger: number; expiresAt?: number; ttl?: '5m' | '1h'; atMs?: number }

/** One thing that can wake a session (hooks/wake-sources.ts); `at` is a timer's fire time in ms, absent when unknown. */
export type DeckWake = { kind: 'task' | 'timer' | 'loop'; id: string; at?: number }

/**
 * A session's keepalive stop (hooks/keepalive-stop.ts): `cutoff` (ms) is the planned end of the window in force at
 * the press, which no ping passes; `mode` is `after` while it waits for pending sources, `off` once the stop ran.
 */
export type DeckKeepaliveStop = { cutoff: number; mode: 'off' | 'after' }

declare module 'claude-code' {
  interface PluginState {
    // card: a redraw counter per transcript row (requestId), so the CPU and RAM card redraws that row alone.
    // images: the draft's pasted images, which the thumbnails above the prompt draw.
    // redraw: a redraw counter per topic (api, times, turns, images, panel, band), read while drawing, so a bump draws exactly its readers.
    // open: a fold's state, one member per group (requestId) or call (tool_use_id); it outlives a reload of the module.
    // ledger: a session's B keepalive ledger, one member per session id; it outlives a reload of the module.
    // wakes: what can wake a session (a background task, a timer, a loop), one member per session id; it outlives a reload of the module.
    // keepaliveStop: a session's cache warmer stop (alt+a c), one member per session id, null once cleared; it outlives a reload of the module.
    deck: { config: DeckConfigState; citeLit: { block: string; id: string } | null; card: StateFamily<number>; images: PastedImage[]; redraw: StateFamily<number>; open: StateFamily<boolean>; ledger: StateFamily<DeckKeepaliveLedger>; wakes: StateFamily<DeckWake[]>; keepaliveStop: StateFamily<DeckKeepaliveStop | null> }
  }
}
