// The prompt selection, ported from the plugin prompt-select: Shift+arrows,
// Ctrl+Shift+arrows (borrowed engine actions behind Global keybindings), Shift+Home/End,
// Ctrl+A, replace, delete and Ctrl+C copy, with the highlight in the colors tab's palette.
// deck's register wires it (registerSelect) and its band draws the buttons (selectBand);
// with the select.enabled switch Off every hook passes the event on (taking a showing highlight
// off) and no band draws.
import { atom, read } from 'claude-code'
import type { EngineInterface, On, PromptEditInput, RenderInput, RenderNode } from 'claude-code'

import { DEFAULT_CONFIG } from './config'
import { logError } from './health-log'
import { DEFAULT_SELECTION, bounds, decorate, extend, moveFocus, realCursor, replaceSel, selectAll } from './selection'
import type { Move, Sel } from './selection'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

// Borrowed engine actions with no handler at the prompt: their Global keybinding
// (~/.claude/keybindings.json) presses the band Button that carries the action. The
// table is prompt-select's, byte for byte: keybindings.json and the operator's
// wezterm.lua are built on these pairs.
export const ACTIONS = {
  all: 'theme:editCustom',
  'word-left': 'help:dismiss',
  'word-right': 'attachments:next',
  copy: 'footer:close',
  cut: 'diff:dismiss',
  'collapse-left': 'transcript:toggleShowAll',
  'collapse-right': 'diff:previousSource',
  deselect: 'diff:nextSource',
  'line-up': 'diff:previousFile',
  'line-down': 'diff:nextFile',
  'text-start': 'attachments:previous',
  'text-end': 'attachments:exit',
  'after-move': 'diff:back',
}

// The switch and the highlight color as the last select hook or band draw read them: each one
// refreshes them first (the atom read runs in every screen, where register's readLayout fills
// `layout` only for fullscreen drawings), so a change saved in the panel takes effect at the
// next hook call.
let selectionOn = true
let selectionColor = DEFAULT_SELECTION

async function refresh($: EngineInterface): Promise<void> {
  const values = (await read($, CONFIG)).values
  selectionOn = values['select.enabled'] !== false
  const color = values['select.color']
  selectionColor = typeof color === 'string' ? color : DEFAULT_SELECTION
}

// The selection, and the draft the mod last answered with it on; a reload drops both.
let sel: Sel | null = null
let shown = ''

const runs = () => (sel ? [decorate(sel, selectionColor)] : [])

// The launch wrapper's key filter (bin/key-filter.py) turns some keys while a selection shows: it
// reads the flag file CLAUDE_DECK_KEYFLAG names ("off", "0" no selection, "1" one shows). Read once.
let flagPath: Promise<string | undefined> | undefined
// The value queued last, and the chain the writes run on one after another, so the last state wins.
let flagQueued = ''
let flagWrites: Promise<void> = Promise.resolve()

/** Queues the flag file's value for the switch and `sel` now, only when it differs from the value
 *  queued last, and waits for the writes queued so far; nothing without CLAUDE_DECK_KEYFLAG. A
 *  failed write is logged, never thrown. */
async function syncFlag($: EngineInterface): Promise<void> {
  flagPath ??= $.env.get('CLAUDE_DECK_KEYFLAG').then(
    value => value || undefined,
    () => undefined,
  )
  const path = await flagPath
  const value = !selectionOn ? 'off' : sel ? '1' : '0'
  if (path === undefined || value === flagQueued) return
  flagQueued = value
  flagWrites = flagWrites.then(() =>
    $.fs.write(path, value).then(
      () => undefined,
      (err: unknown) => {
        // The next sync writes it again, unless a newer value is queued already.
        if (flagQueued === value) flagQueued = ''
        logError($, `deck: the key filter flag ${path}: ${err instanceof Error ? err.message : String(err)}`)
      },
    ),
  )
  await flagWrites
}

// Runs a hook or press body, then syncs the flag with the selection it left.
async function synced<T>($: EngineInterface, body: () => Promise<T>): Promise<T> {
  try {
    return await body()
  } finally {
    await syncFlag($)
  }
}

// The draft and selection before the mod's last replace or cut. Claude's undo has no step for
// an edit the mod answers (it keeps its own splice of the key instead) nor for a fill, so the
// first Ctrl+Z after one lands on a draft the person never had, or on an older one when Claude
// grouped it with the typing before. That Ctrl+Z puts this back, whatever Claude landed on.
type Undo = { text: string; sel: Sel }
let undo: Undo | null = null

// Out of the prompt.change hook (not awaited there): the fill raises prompt.change again.
async function restore($: EngineInterface, u: Undo) {
  sel = u.sel
  shown = u.text
  const r = await $.prompt.fill({ text: u.text, cursor: realCursor(u.sel), decorations: runs(), mode: 'replace' })
  if (!r.isFilled || r.text !== u.text) await clear($)
  await syncFlag($)
}

// Ends the selection inside the prompt.change and prompt.submit hooks, where a fill could
// re-enter the hook. Live, paint([]) leaves a highlight drawn by a fill or an edit answer.
async function drop($: EngineInterface) {
  sel = null
  await $.prompt.paint({ decorations: [] })
}

// Ends the selection and takes its highlight off, so WezTerm stops sending the chords: live,
// only a replace fill with a cursor clears it. Never before a key that moves the cursor.
async function clear($: EngineInterface) {
  sel = null
  const box = await $.prompt.read()
  await $.prompt.fill({ text: box.text, cursor: box.cursor, decorations: [], mode: 'replace' })
}

// Shift+these keys reach prompt.edit from the keyboard; the mod moves its own focus.
const SHIFT_MOVES: Record<string, Move> = { left: 'char-left', right: 'char-right', home: 'line-start', end: 'line-end' }

// After an image paste the engine puts a space before the next typed key, also after a
// Shift+Enter newline, which keeps its flag. One key types 1 character, so the space goes.
function withoutPasteSpace(e: PromptEditInput): PromptEditInput {
  const k = e.key
  return k && !k.ctrl && !k.meta && /^ \S$/u.test(e.inputText) ? { ...e, inputText: e.inputText.slice(1) } : e
}

/** The selection's work at a prompt submit: the undo note goes, the selection and its
 * highlight go. deck's own prompt.submit hook runs it first (the engine takes one
 * prompt.submit registration without a matcher, and deck already holds it). */
export async function submitSelect($: EngineInterface): Promise<void> {
  await synced($, async () => {
    await refresh($)
    if (!selectionOn) {
      sel = null
      return
    }
    undo = null
    if (sel) await drop($)
  })
}

/** Registers the selection's prompt hooks. Each hook call and band draw refreshes the stored
 * switch and color first, so they hold in every screen. With the switch Off a hook call drops
 * the selection, takes its highlight off and passes the event on unchanged; every decoration
 * takes the configured color. */
export function registerSelect(on: On): void {
  on('prompt.edit', ($, edit, next) => synced($, async () => {
    const e = withoutPasteSpace(edit)
    await refresh($)
    const pass = async () => {
      sel = null
      const r = await next(e)
      return { ...r, decorations: r.decorations ?? [] }
    }
    if (!selectionOn) {
      const had = sel !== null
      sel = null
      // A selection is on screen: the pass-through answer carries the engine's own decorations,
      // none, so the highlight goes with it. Nothing showing: the answer stays untouched.
      return had ? pass() : next(e)
    }
    const k = e.key
    const bare = k !== undefined && !k.ctrl && !k.meta
    const move = bare && k.shift ? SHIFT_MOVES[k.key] : undefined
    undo = null
    // Fail closed: a selection made on another draft than this one is stale.
    if (sel && e.text !== shown) return pass()
    if (move) {
      const focus = moveFocus(e.text, sel ? sel.focus : e.cursor, move)
      sel = extend(e.text, sel, e.cursor, move)
      shown = e.text
      return { text: e.text, cursor: sel ? realCursor(sel) : focus, decorations: runs() }
    }
    if (!sel) return next(e)
    const was = sel
    const [start, end] = bounds(was)
    sel = null
    // Typed or pasted text, or a deletion, replaces the selection.
    if (e.inputText !== '' || e.end > e.start) {
      undo = { text: shown, sel: was }
      return { ...replaceSel(shown, was, e.inputText), decorations: [] }
    }
    if (bare && !k.shift && (k.key === 'left' || k.key === 'right')) {
      return { text: e.text, cursor: k.key === 'left' ? start : end, decorations: [] }
    }
    return pass()
  }))

  on('prompt.change', ($, e, next) => synced($, async () => {
    await refresh($)
    if (!selectionOn) {
      const had = sel !== null
      sel = null
      // As in the enabled path: a fill here could re-enter this hook, so a paint takes the
      // highlight off.
      if (had) await drop($)
      return next(e)
    }
    const kind = e.origin.kind
    const u = kind === 'undo' ? undo : null
    if (!(e.origin.kind === 'plugin' && e.origin.name === 'deck')) undo = null
    // History, undo and clear always end it; any other change keeps it only on its own draft.
    if (sel && (kind === 'history' || kind === 'undo' || kind === 'clear' || e.text !== shown)) await drop($)
    const r = await next(e)
    if (u) void restore($, u).catch(() => undefined)
    return r
  }))
}

/** The hidden band of the 13 action Buttons, drawn by deck's AbovePrompt hook beside its
 * deck menu label; `undefined` with the switch Off. The buttons only carry the borrowed key actions:
 * mounted but not drawn, so no dot shows or takes a click. */
export async function selectBand($: EngineInterface, e: RenderInput<'AbovePrompt'>): Promise<RenderNode | undefined> {
  await refresh($)
  await syncFlag($)
  if (!selectionOn) return undefined

  const fill = async (text: string, cursor: number) => {
    shown = text
    const r = await $.prompt.fill({ text, cursor, decorations: runs(), mode: 'replace' })
    // Refused, or the box dropped characters: the offsets no longer fit the draft.
    const landed = r.isFilled && r.text === text
    if (sel && !landed) await clear($)
    return landed
  }
  const all = async () => {
    const box = await $.prompt.read()
    sel = selectAll(box.text)
    await fill(box.text, sel ? realCursor(sel) : box.cursor)
  }
  const step = (move: Move) => async () => {
    const box = await $.prompt.read()
    const from = sel && box.text === shown ? sel : null
    const focus = moveFocus(box.text, from ? from.focus : box.cursor, move)
    sel = extend(box.text, from, box.cursor, move)
    await fill(box.text, sel ? realCursor(sel) : focus)
  }
  // True once the clipboard holds the selection; no selection, or a stale one, is dropped.
  const copy = async (surface: typeof e.surface) => {
    const box = await $.prompt.read()
    if (!sel || box.text !== shown) {
      await clear($)
      return false
    }
    const [start, end] = bounds(sel)
    const r = await $.ui.copy({ text: box.text.slice(start, end), surface })
    if (!r.isCopied) $.ui.toast(`deck: copy failed (${r.reason})`)
    return r.isCopied
  }
  // Fail closed: a failed copy, or an edit that moved the selection while the copy ran, deletes nothing.
  const cut = async (surface: typeof e.surface) => {
    const was = sel
    if (!(await copy(surface)) || !was || sel !== was) return
    sel = null
    const before = shown
    const r = replaceSel(shown, was, '')
    if (await fill(r.text, r.cursor)) undo = { text: before, sel: was }
  }
  const collapse = (edge: 0 | 1) => async () => {
    const box = await $.prompt.read()
    if (!sel || box.text !== shown) return clear($)
    const cursor = bounds(sel)[edge]
    sel = null
    await fill(box.text, cursor)
  }
  // Escape: no key follows this chord, so the fill cannot undo a move.
  const deselect = () => clear($)
  // WezTerm sends this chord after Home/End/Up/Down, so the box already holds the key's move.
  // A key that raised prompt.edit ended the selection there, and its answer took the highlight off.
  // Up on the first line raises none: it recalls history, and a recall that loads the history file
  // lands after this chord. Its prompt.change ends the selection, so wait for it first: a fill read
  // before it lands writes the old draft back over the entry.
  // shortcut: a recall slower than the 100 ms wait still loses its move; a fill that holds only
  // while the box still reads the given text would end that, if the engine gains one.
  const afterMove = async () => {
    const was = sel
    if (!was) return
    await $.clock.sleep(100)
    if (sel === was) await clear($)
  }

  const press: Record<keyof typeof ACTIONS, (p: { surface: typeof e.surface }) => Promise<unknown>> = {
    all,
    'word-left': step('word-left'),
    'word-right': step('word-right'),
    copy: p => copy(p.surface),
    cut: p => cut(p.surface),
    'collapse-left': collapse(0),
    'collapse-right': collapse(1),
    deselect,
    'line-up': step('line-up'),
    'line-down': step('line-down'),
    'text-start': step('text-start'),
    'text-end': step('text-end'),
    'after-move': afterMove,
  }

  const { Box, Button } = $.ui.resolve(e)
  return (
    <Box flexDirection="row" display="none">
      {Object.entries(ACTIONS).map(([id, action]) => (
        <Button key={id} action={action} plain dimColor label="·" onPress={p => synced($, () => press[id as keyof typeof ACTIONS](p))} />
      ))}
    </Box>
  )
}
