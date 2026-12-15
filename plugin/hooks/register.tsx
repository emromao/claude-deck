// A VS Code-like chat for the fullscreen terminal: a timeline down the left column with the
// tool results hanging off it, folded tool calls and groups that open with an arrow, a blank
// row around Claude's text and none between tool rows. The in-chat scrollbar tracks the
// viewport.
// The main screen (no fullscreen) and every other surface keep the engine's drawing.
import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, Register, RenderChildren, RenderElement, RenderNode, UiPressArgument } from 'claude-code'

import type { DeckConfigValues, DeckItem } from '../types'
import { advisorSessionEnd, advisorTurnDone, promptAdvisor, switchContext } from './advisor'
import { registerAgents } from './agents'
import { endConfigWatch } from './applied'
import { registerBashGuard } from './bash-guard-hook'
import { cacheOffGuard, noteTurnStart } from './cache-guard'
import { registerCard, startCard } from './card'
import { blockKey, CiteMap, citeLines, itemLines, listItems } from './cite'
import type { CiteTarget, CiteTest } from './cite'
import { citeLine, jumpToCite } from './cite-row'
import { noteSource, startCleanCopy } from './clean-copy'
import { compactTurns, foldId, keepTurns, liftIndexes, lineText, NO_TURNS, turnCount, turnIndexes, turnsById, WAKE_ID } from './compact'
import type { CompactTurn, TurnIndex } from './compact'
import { claudeDir, DEFAULT_CONFIG, freshConfig, loadConfig, staleConfig, transcriptPath } from './config'
import { fileId, LOG_LINES, logAction, registerEconomy, TRIM_SH } from './economy'
import { chatColors, HOVER, toolItem } from './chat-colors'
import type { ChatColors } from './chat-colors'
import { dividerOf, fadeOf, fadeRef, opensRef, promptTurn, tone } from './fade'
import type { Fade } from './fade'
import { askedText, asciiGlyphs, callRows, failedNote, failedRows, followsPrompt, groupItems, groupRows, ownResult, resultRows, startsTurn, stripControl } from './group'
import type { ApiMessage, Row } from './group'
import { appendLine, logError } from './health-log'
import { registerHooksTab, turnToast } from './hooks-tab'
import { registerHaikuCap } from './haiku-cap'
import { registerIdleCompact } from './idle-compact'
import { registerKeepalive } from './keepalive'
import { registerStepUsage } from './step-usage'
import { imageGlyphs, imageTargets, rowKey } from './images'
import type { ImageTargets } from './images'
import { findTurn, itemTexts, metricsLine, peerPromptFromGrep, PEER_PROMPT_GREP, sessionName, STOP_COUNT_AWK, stopCountsFromAwk, wokenTurn } from './metrics'
import type { DeckMetricsFacts } from './metrics'
import { registerPanel } from './panel'
import { registerScrollbar } from './scrollbar'
import { coldPeerIn, coldPeerOut, readSessions } from './peer-guard'
import { blockFastAtStart, registerModelBlock } from './model-block'
import { PIN_ROW, registerPin } from './pin'
import { registerSpendGuard, startTurn } from './spend-guard'
import { bump, persist } from './redraw'
import { registerSelect, submitSelect } from './select'
import { codeParts, fenceParts, signalParts, streamStyle } from './signal'
import type { CodePart, SignalPart, SignalRow, SignalRun, StreamState } from './signal'
import { bubbleInsets, Sites, Transcript } from './scroll'
import type { Key, Message, OnScreen } from './scroll'
import { dropFacts, STATUS_GREP, setFacts, statusFromGrep } from './statusline'
import { startupJobs } from './startup'
import { clockText, durationText, idPrefix, promptKey, promptTimes, rowTimes } from './stop'
import { liveSettings } from './stored'
import { registerThumbnails, startThumbnails } from './thumbnails'
import { type GrepTail, grepTail, grepWithP, IMAGE_FILTER_SH, IMAGE_GREP, imageRowsFromRun, PROMPT_GREP, promptRowsFromGrep, TURN_DURATION_GREP, TURN_GREP, turnDurationsFromGrep, turnMessagesFromGrep } from './transcript'
import type { DeckImageRow } from './transcript'
import { runAtRoot } from './run'
import { dropCatalog, publishCatalog, startCatalog } from './catalog'
import { registerScriptHint } from './script-hint'
import { durationReads, keepTurn, resetTurns, setTurn, topTurnNo, turnFacts } from './turns'
import { gatedOff, readVersionGate } from './version-gate'
import { registerStoppedHolder } from './stopped-holder'
import { registerWakeSources } from './wake-sources'

type Table = ElementTable<'terminal'>
type ToolCall = { tool: string }

const LINE = '#6e6e6e'
const DOT = '#9a9a9a'
// Signal colour: bold signal words in the theme's warning colour, ↗ links in cyan; code spans in
// the theme colour the engine's Markdown draws them in.
const SIGNAL = 'warning'
const LINK = 'cyan'
const CODE = 'permission'
// Choice IDs (A1, B2): the letter and digit of an ID list's item, in the theme's Claude colour.
const CHOICE = 'claude'
// A Button's hover: under the pointer the engine draws it inverse, and this hover's inverse:
// false undoes that, so the row lights grey as a reply does. The scope names the hover group (a
// call's rows light together, `tool-<id>`) and lets a Button outside a keyed Box have a hover. The
// types do not promise that inverse: false wins (seen from Claude Code 2.1.316 on; older ones turn
// Hover off, version-gate.ts): a green or inverse block under the pointer means it stopped.
// The Hover switch Off: no hover of the mod's, the engine's inverse Button stays.
// A chat item's mouseover cells (chat-colors.ts) replace the grey and light the label's text.
const lit = (scope: string, c: ChatColors = {}) =>
  hovers() ? { scope, backgroundColor: c.backgroundHover ?? HOVER, inverse: false, ...(c.textHover === undefined ? {} : { color: c.textHover }) } : undefined
// A row's hover in a call's or a thinking block's group, and its text's: the item's mouseover cells.
const rowLit = (scope: string, c: ChatColors) => (hovers() ? { scope, backgroundColor: c.backgroundHover ?? HOVER } : undefined)
// With no Text mouseover cell, a row the recency fade dims lights in its undimmed colour (`normal`).
const textLit = (scope: string | undefined, c: ChatColors, fade: Fade = 0, normal?: string) => {
  const color = c.textHover ?? (fade === 0 ? undefined : normal)
  return hovers() && color !== undefined ? { scope, color } : undefined
}
// Grey text, or the item's Text cell. With no Text cell the theme's dim colour ('inactive', what
// dimColor draws) goes as a colour: while the pointer is over a group's site the engine draws
// dimColor text at full strength (the terminal's default colour, seen on Claude Code 2.1.321,
// with or without a hover or a Button there); a colour stays. Mono draws no colour of deck's, so
// it keeps dimColor.
const grey = (c: ChatColors) => (c.text === undefined ? (layout['chat.mono'] === true ? { dimColor: true } : { color: 'inactive' }) : { color: c.text })
// The recency fade's token colour ('inactive' | 'subtle') as ink draws it; undefined keeps today's
// drawing (level 0, or Mono, which drops deck's colours). An item's Text faded wins at either dim level.
const dimToken = (fade: Fade, c: ChatColors = {}): string | undefined => {
  if (fade !== 0 && c.textFaded !== undefined) return c.textFaded
  const token = tone(undefined, fade)
  return token === undefined ? undefined : ink(token)
}
// Grey text dimmed to `fade`: level 0 as `grey` draws it.
const greyDim = (c: ChatColors, fade: Fade) => {
  const dim = dimToken(fade, c)
  return dim === undefined ? grey(c) : { color: dim }
}
// A header colour dimmed to `fade`: level 0 as headerColor draws it.
const headDim = (c: ChatColors, fade: Fade): string => dimToken(fade, c) ?? headerColor(c)
// A faded row's fill: both dim levels use the same cell, empty keeps its normal background.
const fadedBackground = (c: ChatColors, fade: Fade) => (fade === 0 ? undefined : c.backgroundFaded) ?? c.background
// A call's header rows, the first and those it wraps to, all in one explicit colour: never the
// terminal's own beside them (it was green on the operator's, next to grey wrapped rows). A call's
// header stays the theme's text, never grey: only its result, the thinking and the labels are grey.
const headerColor = (c: ChatColors) => c.text ?? 'text'
// A tree of our own spans the row (an engine node may not sit under a width; it stretches anyway).
const FULL = { width: '100%' }
// The columns left of a reply's text: the timeline's ● and a space.
const REPLY_INDENT = 2
// Code block space's and Code block width's word (the settings' `word`): the code box's ends as the prompt box's.
const SAME_AS_PROMPT = 'prompt'
// The columns left of an open group's text: its indent, the second line and a spare one.
const GROUP_INSET = 5
// The columns a row under an open compact line sits in from the line: the timeline and a space.
const NEST = 2
// The row of a command's output site that holds the engine's ⎿.
const OUTPUT_ROW = 0
const GUTTER = '│\n'.repeat(500).trimEnd()
// The timeline beside text sent to another agent: not this session's work.
const DOTTED = '┆\n'.repeat(500).trimEnd()
// How long one read of the transcript serves scroll tracking.
const REFRESH_MS = 2000
// Rows under the transcript: the band, the prompt's frame and line, the footer.
// shortcut: a taller prompt or band makes the viewport shorter than this says.
const CHROME_ROWS = 8
const VERBS: Record<string, [string, string, string]> = {
  Read: ['read', 'file', 'files'],
  Grep: ['searched for', 'pattern', 'patterns'],
  Glob: ['searched for', 'pattern', 'patterns'],
  Bash: ['ran', 'shell command', 'shell commands'],
  LS: ['listed', 'directory', 'directories'],
  WebFetch: ['fetched', 'page', 'pages'],
  WebSearch: ['ran', 'web search', 'web searches'],
}

// The settings as the running drawing read them (readLayout); each layout feature draws only while
// its switch (layout.<feature>) is On, and else leaves Claude Code's own drawing.
let layout: DeckConfigValues = {}
// The chat views that fold a turn's steps into its line: compact folds its texts too, texts shows them.
const folds = (): boolean => layout['layout.chatView'] === 'compact' || layout['layout.chatView'] === 'texts'

/** The row that draws the turn's line: in the texts view no text folds, so its first call does. */
function lineHolder(turn: CompactTurn | undefined): string | undefined {
  const holder = turn?.holder
  if (layout['layout.chatView'] !== 'texts' || !holder?.startsWith('text:')) return holder
  return [...turn!.folded].find(id => id.startsWith('tool:'))
}
// The fence state of each reply that streams now, by its message id.
const streams = new Map<string, StreamState>()
const citeMap = new CiteMap()
const citeSequence = new Map<string, number>()
const CITE_LIT = atom({ plugin: 'deck', key: 'citeLit' } as const, null as { block: string; id: string } | null)

// shortcut: Transcript.index maps a repeated text to its newest copy, so a prompt repeated after an ID's
// redefinition can point at the later item; IDs are unique in a conversation, so upgrade only if seen.
function citeOrder(requestId: string, text: string): number {
  const at = cache?.settled?.index({ text, part: 0 })
  if (at !== undefined) return at
  // By block: a reply's blocks share its request id, and a later block must cite an earlier one.
  const key = blockKey(requestId, text)
  if (!citeSequence.has(key)) citeSequence.set(key, citeSequence.size)
  return 1e9 + citeSequence.get(key)!
}

function citeContext($: EngineInterface, requestId: string, text: string, reply: boolean) {
  const block = blockKey(requestId, text)
  const order = citeOrder(requestId, text)
  const test = citeMap.test(order, block, reply)
  // A bump, not an invalidate: an invalidate remounts every row, and a scroll then jumps.
  if (reply && citeMap.note(block, requestId, order, listItems(text).filter(item => !test(item.id, item.head)))) for (const topic of ['api', 'times']) bump($, topic)
  return { block, test, version: citeMap.version, target: (id: string) => citeMap.target(id, order, block),
    onPress: (id: string, target: CiteTarget) => jumpToCite($, id, target, async () => { await update($, CITE_LIT, () => ({ block: target.block, id })) }, line => $.ui.log(line, { to: 'debug' })),
    // In the person's prompt the cite keeps the prompt's own colour: cyan on the prompt fill reads badly.
    color: reply ? ink(LINK) : undefined, fill: citeColor('chat.cite.card') }
}

function citeColor(key: 'chat.cite.card' | 'chat.cite.highlight'): string | undefined {
  const value = layout[key]
  return typeof value === 'string' && value ? ink(value) : undefined
}

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

/** Reads the switches for a drawing: read while drawing, so a change in the panel draws it again. */
async function readLayout($: EngineInterface): Promise<void> {
  layout = (await read($, CONFIG)).values
}

function isOn(key: string): boolean {
  return layout[key] !== false && !gatedOff(key)
}

/** Mono (chat.mono): deck draws no colour of its own, so `color` is none; else `color`. */
function ink<T>(color: T): T | undefined {
  return layout['chat.mono'] === true ? undefined : color
}

// deck's hover lights a grey: Mono turns it off as the Hover switch does, the engine's inverse Button stays.
const hovers = (): boolean => isOn('layout.hover') && layout['chat.mono'] !== true

/** A reply that streams now: the patched engine's preview, drawn through the AssistantMessage hook. */
const streaming = (e: { component: string; props: unknown }): boolean => e.component === 'AssistantMessage' && (e.props as { isStreaming?: unknown }).isStreaming === true

/**
 * A reply's text: the engine's Markdown, or with Signal colour On its signal blocks as coloured Text
 * runs. The engine's Markdown takes no colour, so with the reply's Text cell set every block deck
 * can draw (signalParts) is deck's Text in that colour; the rest stays the engine's Markdown.
 * With Code box On each fence is its own Markdown in a Box of the Code box row's background, so
 * the engine's syntax colours stay; the Box starts Code block space columns in, is Code block
 * width wide (to the end of the screen when unset) and the code wraps in it. `columns` are the
 * reply's, `nest` columns right of the transcript's left edge; `copy` answers the code's 📋.
 * `prose` (Claude's Prose width) caps the prose parts' width at it; the code box keeps its own columns.
 */
function replyText(t: Table, id: string, raw: string, columns: number, c: ChatColors = {}, fade: Fade = 0, nest = 0, copy?: (text: string, press: UiPressArgument) => void, prose?: number, cite?: ReturnType<typeof citeContext> & { lit?: string }): RenderNode {
  const { Box, Text, Markdown, Link, Button } = t
  const signal = layout['layout.signalColour'] === true
  const ids = isOn('layout.choiceIds')
  const { text, parts } = replyParts(id, raw, fade !== 0 || c.text !== undefined || c.textHover !== undefined, [...(signal ? ['signal', 'link'] : []), ...(ids || cite ? ['id'] : []), ...(cite ? ['cite'] : [])], isOn('layout.codeBox'), cite)
  // The Box has no maxWidth: the width is the text's columns, the narrower of the reply's room and the setting.
  // `columns` holds the dot column too: a Prose width that fills the text's room clamps nothing.
  const clamp = prose === undefined || prose >= columns - REPLY_INDENT ? undefined : prose
  if (parts.every(part => typeof part === 'string')) {
    return clamp === undefined ? <Markdown text={text} /> : (
      <Box width={clamp}>
        <Markdown text={text} />
      </Box>
    )
  }
  const box = chatColors(layout, 'code').background
  // The copy icon's column of 2, left of the box: Copy icon on hover On.
  const icon = isOn('layout.copyIcon') ? 2 : 0
  const { left: boxLeft, right: boxRight } = codeColumns(columns, nest, icon)
  // A fence in its box. The copy icon's column sits outside it, the 📋 on its first row while the
  // pointer is over the box; a press copies the code alone. With the select set the margins and the
  // columns beside the code are Boxes no selection takes, a press on the box's padding columns starts
  // at the code (selectGrab), one on the icon's column drags nothing (selectBlock; the 📋 still
  // clicks), and each code line is a row of its text in the box's colour (unseen) that ends in a
  // filler no selection takes, so a drag lights each line to its end, as an editor does. Over those rows the engine's Markdown draws the fence once, so its colours stay, a string
  // or a comment over several lines included: the same text wraps the same way in the same width.
  // A zero-width line at each end keeps the Markdown from trimming blank code lines away; bottom -1
  // puts the last one under the box and the box clips it, the first one and the row of a language
  // name the engine does not know.
  const fenced = (code: string, i: number) => {
    const { open, lines, close } = fenceParts(code)
    const iconColumn = icon > 0 && (
      <Box width={2} flexShrink={0} {...(selectBoxes ? { ...NO_SELECT, ...SELECT_BLOCK } : {})}>
        {copy !== undefined && (
          <Box position="absolute" top={0} left={0} width={2} display="none" hover={{ display: 'flex' }}>
            <Button key={`copy-${id}-${i}`} plain onPress={press => copy(lines.join('\n'), press)}>
              <Text dimColor>{glyph('📋')}</Text>
            </Button>
          </Box>
        )}
      </Box>
    )
    if (!selectBoxes && icon === 0) {
      return (
        <Box flexDirection="column" backgroundColor={box} paddingLeft={1} marginLeft={boxLeft} marginRight={boxRight}>
          <Markdown text={code} />
        </Box>
      )
    }
    if (!selectBoxes) {
      return (
        <Box key={`code-${id}-${i}`} flexDirection="row" marginLeft={boxLeft} marginRight={boxRight}>
          {iconColumn}
          <Box flexDirection="column" flexGrow={1} flexShrink={1} backgroundColor={box} paddingLeft={2}>
            <Markdown text={code} />
          </Box>
        </Box>
      )
    }
    return (
      <Box flexDirection="row">
        {boxLeft > 0 && <Box width={boxLeft} flexShrink={0} {...NO_SELECT} />}
        <Box key={`code-${id}-${i}`} flexDirection="row" flexGrow={1} flexShrink={1}>
          {iconColumn}
          <Box width={2} flexShrink={0} backgroundColor={box} {...NO_SELECT} />
          <Box flexDirection="column" flexGrow={1} flexShrink={1} backgroundColor={box} overflow="hidden" {...SELECT_CLAMP} {...SELECT_GRAB}>
            {(lines.length > 0 ? lines : ['']).map((line, n) => (
              <Box key={`line-${n}`} flexDirection="row">
                <Text color={box}>{line === '' ? ' ' : line}</Text>
                <Box flexGrow={1} {...NO_SELECT} />
              </Box>
            ))}
            <Box position="absolute" bottom={-1} left={0} width="100%">
              <Markdown text={[open, ZERO_WIDTH, ...lines, ZERO_WIDTH, ...(close === undefined ? [] : [close])].join('\n')} />
            </Box>
          </Box>
        </Box>
        {boxRight > 0 && <Box width={boxRight} flexShrink={0} {...NO_SELECT} />}
      </Box>
    )
  }
  const run = (r: SignalRun) => {
    // Signal colour Off: a bold word is bold in the text's colour, a ↗ link a plain one.
    const kind = r.kind === 'code' || (r.kind === 'id' ? ids : signal) ? r.kind : undefined
    const own = kind === 'signal' ? SIGNAL : kind === 'link' ? LINK : kind === 'code' ? CODE : kind === 'id' ? CHOICE : undefined
    const color = own === undefined ? undefined : ink(tone(own, fade))
    // A faded coloured run lights in its own colour under the pointer, as the row's text does.
    const shown = color === undefined && r.kind !== 'signal' ? r.text : <Text color={color} bold={r.kind === 'signal' || undefined} hover={own === undefined ? undefined : textLit(`reply-${id}`, {}, fade, own)}>{r.text}</Text>
    return r.href === undefined ? shown : <Link href={r.href}>{shown}</Link>
  }
  // A row's lines as one Text: a soft break stays a line break, as the engine's Markdown draws it.
  // Its mouseover lights the reply's whole text: the reply Box carries the same scope.
  const rowTone = { color: dimToken(fade, c) ?? ink(c.text) ?? c.text, hover: textLit(`reply-${id}`, c, fade, c.text ?? 'text') }
  const plain = (lines: SignalRow['lines']) => <Text {...rowTone}>{lines.flatMap((line, n) => [...(n === 0 ? [] : ['\n']), ...line.map(run)])}</Text>
  const drawRows = (rows: SignalRow[], part: number) => {
    const lit = cite?.lit ? itemLines(rows, cite.lit) : []
    const fill = citeColor('chat.cite.highlight')
    return rows.map((row, r) => {
      const quoted = row.lead?.kind === 'cite'
      const marker = quoted ? undefined : row.marker
      const lines = row.lines.map((runs, n) => {
        if (quoted && n === 0) runs = [row.lead!, { text: row.marker!.slice(row.lead!.text.length) }, ...runs]
        if (!fill && lit[0]?.[0] === r && lit[0][1] === n) return [...runs, { text: ' ◀' }]
        return runs
      })
      const group = (from: number, to: number) => {
        const nodes: RenderNode[] = []
        let start = from
        for (let n = from; cite && n < to; n++) {
          const runs = lines[n]!
          if (!runs.some(run => run.kind === 'cite')) continue
          if (start < n) nodes.push(plain(lines.slice(start, n)))
          nodes.push(citeLine(t, { ...cite, runs, drawRun: run, tone: rowTone, scope: `cite-${id}-${part}-${r}-${n}`,
            lineWidth: (clamp ?? columns - REPLY_INDENT) - (marker?.length ?? 0) - (row.indent ?? 0) }))
          start = n + 1
        }
        if (start === from) return plain(lines.slice(from, to))
        if (start < to) nodes.push(plain(lines.slice(start, to)))
        return <Box flexDirection="column">{nodes}</Box>
      }
      const groups: RenderNode[] = []
      let start = 0
      let key: string | undefined
      const finish = (end: number) => {
        const content = group(start, end)
        const backgroundColor = lit.some(([i, n]) => i === r && n === start) ? fill : undefined
        if (marker !== undefined && start === 0) return <Box key={key} flexDirection="row" paddingLeft={row.indent ?? 0} backgroundColor={backgroundColor}>
          <Box width={marker.length} flexShrink={0}><Text>{row.lead && run(row.lead)}{marker.slice(row.lead?.text.length ?? 0)}</Text></Box>
          <Box flexGrow={1} flexShrink={1}>{content}</Box>
        </Box>
        return key || backgroundColor || row.indent !== undefined ? <Box key={key} flexDirection="column" paddingLeft={row.indent} backgroundColor={backgroundColor}>{content}</Box> : content
      }
      if (cite) for (const [n, line] of lines.entries()) {
        const first = n === 0 && row.lead ? row.lead : line[0]
        if (first?.kind !== 'id') continue
        if (start < n) groups.push(finish(n))
        start = n
        // shortcut: only a block deck draws gets the item key; an item with markup deck leaves to Markdown (italic, strike) scrolls to its block, unlit. Upgrade if such items show up.
        key = `cite-item-${cite.block}-${first.text}`
      }
      groups.push(finish(lines.length))
      return groups
    })
  }
  // One blank row between parts: the engine trims each Markdown and draws one between blocks.
  return (
    <Box flexDirection="column">
      {parts.map((part, i) => (
        // The width clamps the prose parts only: a fenced part draws in its own columns.
        <Box key={`sig-${id}-${i}`} flexDirection="column" marginTop={i === 0 ? 0 : 1} width={typeof part === 'string' || !('code' in part) ? clamp : undefined}>
          {typeof part === 'string' ? (
            <Markdown text={part} />
          ) : 'code' in part ? (
            fenced(part.code, i)
          ) : (
            drawRows(part.rows, i)
          )}
        </Box>
      ))}
    </Box>
  )
}

/**
 * The columns left and right of a reply's code box, in a reply `columns` wide whose text starts
 * REPLY_INDENT columns in, `nest` columns right of the transcript's edge, with `icon` columns for the
 * copy icon between the left ones and the box. Code block space columns in, or (`prompt`) where the
 * prompt box starts; Code block width wide, (`prompt`) to where the prompt box ends, or (unset) to
 * the end of the screen.
 */
function codeColumns(columns: number, nest: number, icon: number): { left: number; right: number } {
  const indent = layout['layout.codeIndent']
  const width = layout['layout.codeWidth']
  const bubble = bubbleInsets(columns + nest)
  const left = indent === SAME_AS_PROMPT ? Math.max(0, bubble.left - nest - REPLY_INDENT - icon) : Number(indent ?? 0)
  const right = width === SAME_AS_PROMPT ? bubble.right : typeof width === 'number' ? Math.max(0, columns - REPLY_INDENT - left - icon - width) : 0
  return { left, right }
}

// The last top-level reply's room (its columns less the grab column), for the width note.
let replyColumns: number | undefined
// The column budget the last width note this session sent, so an unchanged budget sends none.
let widthNoted: number | undefined

/** The columns a line of a reply's drawing holds: the prose width when it is the narrower, else the code box's text room. */
function noteWidth(prose: number | undefined): number | undefined {
  if (replyColumns === undefined) return undefined
  let code = replyColumns - REPLY_INDENT
  if (isOn('layout.codeBox')) {
    const icon = isOn('layout.copyIcon') ? 2 : 0
    const { left, right } = codeColumns(replyColumns, 0, icon)
    // The box's paddingLeft takes 1 more.
    code = replyColumns - REPLY_INDENT - icon - left - right - 1
  }
  return prose !== undefined && prose >= 40 && prose < code ? prose : code
}

/** The width note for prompt.submit: the line when Width note is On and the budget changed, logged once. */
async function widthNote($: EngineInterface): Promise<string | undefined> {
  if (!isOn('layout.widthNote')) return undefined
  const width = (await liveSettings($).catch(() => undefined))?.maxProseWidth
  const n = noteWidth(typeof width === 'number' ? width : undefined)
  if (n === undefined || n === widthNoted) return undefined
  widthNoted = n
  const line = `deck: in this pane a line of a diagram, chart or table in a reply holds at most ${n} columns; a longer line wraps and breaks the drawing.`
  void logAction($, { agent: 'main', feature: 'widthNote', tool: '', before_chars: 0, after_chars: line.length }).catch((err: unknown) => logError($, `deck: the width note log: ${err}`))
  return line
}

// replyParts' parses by reply id, length and settings: every drawing of every reply row re-parsed its whole text.
const parsedReplies = new Map<string, { raw: string; text: string; parts: (SignalPart | CodePart)[] }>()

/** A reply's text without control bytes and its parts (signalParts, then codeParts with Code box On), parsed once per text and settings. */
export function replyParts(id: string, raw: string, tinted: boolean, kinds: readonly string[], codeBox: boolean, cite?: { test: CiteTest; version: number }): { text: string; parts: (SignalPart | CodePart)[] } {
  const key = `${id}\n${raw.length}\n${tinted}\n${kinds.join()}\n${codeBox}\n${cite?.version ?? ''}`
  const memo = parsedReplies.get(key)
  // Two text blocks of one reply can share its id and length: the raw text decides.
  if (memo?.raw === raw) return memo
  const text = stripControl(raw)
  const parts = (signalParts(text, tinted, kinds, cite?.test) ?? [text]).flatMap((part): (SignalPart | CodePart)[] => (codeBox && typeof part === 'string' ? codeParts(part) : [part]))
  const parsed = { raw, text, parts }
  keep(parsedReplies, key, parsed, MEMO_CAP, one => one.raw.length)
  return parsed
}

/** A timeline or fold glyph as drawn: its ASCII character when ASCII lines is On (Off by default), else as given. */
function glyph(text: string): string {
  return layout['layout.ascii'] === true ? asciiGlyphs(text) : text
}

/** The copy icon's press: the block's source text to the surface's clipboard, one toast says the outcome. */
async function copyBlock($: EngineInterface, text: string, press: UiPressArgument): Promise<void> {
  const out = await $.ui.copy({ text, surface: press.surface })
  $.ui.toast(out.isCopied ? 'Copied' : out.reason)
}

const sites = new Sites()
// The loader takes these literals from this file: a `redraw` member per topic, a fold per id.
const REDRAW = { plugin: 'deck', key: 'redraw' } as const
const OPEN = { plugin: 'deck', key: 'open' } as const
// A SendMessage's message by its call's id, which its opened result shows (ToolResult has no input).
const sentMessages = new Map<string, string>()
// SendMessage's `to` as shown: an agent id becomes "<type> (<description>)", anything else stays.
const agentLabels = new Map<string, string>()
// `read` and `settled` once the read landed; `stale` when a turn ended while it ran; `ticks` the
// time reader's ticks while it runs.
let cache:
  | { at: number; ticks: number; columns: number; messages: Promise<Message[]>; transcript: Promise<Transcript>; read?: Message[]; settled?: Transcript; stale: boolean }
  | undefined
// endsTurn's sites: each one's key and last answer (none yet: it was a guess).
const ends = new Map<string, { key: Key; last?: boolean }>()
// A landed read changed an answer: the time reader's tick bumps `api`. The read starts in a
// drawing and can land while that drawing is dispatched, where a state write is refused.
let endsChanged = false
// The PromptHint saw a turn start or end: the tick bumps `api`, as for endsChanged.
let apiChanged = false
const MEMO_CAP = 500
const autoChartedCalls = new Set<string>()

export function autoCharted(context?: string | readonly string[]): boolean {
  const marker = 'easel made an auto chart'
  return typeof context === 'string' ? context.includes(marker) : context?.some(part => part.includes(marker)) === true
}
// Characters of message text a memo holds in all: an entry keeps its row's text, which a streamed
// reply grows, so 500 long replies would otherwise pin megabytes.
export const MEMO_CHARS = 1_000_000
// When each running call's row was first drawn (`shown` once its timer fired), dropped when its
// output arrives; its row draws after RUN_MS.
const runSeen = new Map<string, { at: number; shown: boolean }>()
const RUN_MS = 1000
// The messages with their blocks (thinking included) as the last good read gave them, which open
// groups and results are drawn from. A drawing only reads this and asks the timer for a read
// (wantApi): a call made while drawing ends when a newer drawing replaces it.
let apiLast: ApiMessage[] = []
let apiWanted = true
// When the api messages were last read; turn.complete clears it, lifting the floor.
let apiAt = 0
// When the person last sent a prompt.
let submittedAt = 0
// The turns the newest read held at that send: a later read with no more lacks the new prompt.
let submittedTurns = -1
let apiReadingAt = 0
// What a read must change to draw again: the messages, their blocks, their results.
let apiSign = ''
// When the read in apiLast started.
let apiLastAt = 0
// The turns of the read in apiLast, and of the newest read that shows the state before the current
// turn (-1: none yet): a read holds the newest turn only when its count differs, since the prompt
// enters the messages only once its submit hooks end, seconds after the turn's start.
// shortcut: a compaction in the turn that leaves the count it had before keeps `holds` false for that turn, compare the newest prompt's id if one is given.
// shortcut: with no read landed before the first turn (a session started with a prompt), or a turn no read landed in and a send before the next read, the stale read holds the new turn until the next read, read the prompt's words if the engine gives them.
let apiLastTurns = 0
let settledTurns = -1
// The compact chat view (layout.chatView): when the newest main turn began and ended (turnEnd
// below turnStart while it runs), from the PromptHint's isWorking and turn.complete; the row that
// drew the line of a running turn the read does not hold yet; the ctrl+o view, as a composer
// prompt's isExpanded says; the rows drawn under an open line's ▼ row; the turns of the last read.
let turnStart = 0
let turnEnd = 0
// When a running tool row last drew, and when the Stop hooks last began: with no tool row since,
// the model's work in the turn has ended, though the PromptHint works on till the hooks end.
let toolAt = 0
let lastTool: string | undefined
// The thinking-only groups seen, and when a new one last drew: a row above the reply in its turn, as a tool row is.
const thoughts = new Set<string>()
let thoughtAt = 0
let stopAt = 0
// When each text row the read lacked first drew (by its `text:` id), and the newest of them drawn in a running turn.
const textAt = new Map<string, number>()
export function firstTextAt(id: string | undefined, now = Date.now): number {
  if (!id) return now()
  const seen = textAt.get(id)
  if (seen !== undefined) return seen
  const at = now()
  keep(textAt, id, at, MEMO_CAP)
  return at
}
// The id of a turn's item that the read holds, for each call the read lacks (a REPL script's call) drawn in a running turn.
// shortcut: one entry per such call for the session's life; cap it if a session's calls count in the 10 000s.
const boundTo = new Map<string, string>()
const SAME_MESSAGE_MS = 300
let lastTextAt = 0
let claim: { start: number; id: string } | undefined
let expandedView = false
const underHead = new Set<string>()
// The rows drawn under an open compact line now (nestKey): their hooks wrap NEST columns narrower,
// as e.viewport, which a rewrite passed to next(e) cannot change, says the full width.
const underLine = new Set<string>()
// A message's rows share a requestId, so a call's and its result's carry the call's id.
const nestKey = (component: string, requestId: string, toolId = '') => `${component}:${requestId}:${toolId}`
// `byId` keeps every turn seen in this process, `turns` the last read's alone, `index` each row's turns in the session's count.
let turnsMemo: { api: ApiMessage[]; live: boolean; keep: KeepMode; turns: CompactTurn[]; byId: Map<string, CompactTurn>; shapes: Shapes; index: TurnIndex } | undefined
// The compact view's fold shapes, one per switch pair: failures kept (layout.compactKeep) / questions kept (layout.keepQuestions).
const KEEP_MODES = ['false/false', 'true/false', 'false/true', 'true/true'] as const
type KeepMode = (typeof KEEP_MODES)[number]
type Shapes = Record<KeepMode, Map<string, CompactTurn>>
const noShapes = (): Shapes => Object.fromEntries(KEEP_MODES.map(mode => [mode, new Map()])) as Shapes
const shapeOf = (api: readonly ApiMessage[], live: boolean, mode: KeepMode) => compactTurns(api, live, mode.startsWith('true'), mode.endsWith('true'))

/** The newest read holds the newest turn: it started since that turn began and counts other turns than the settled read. */
const readHoldsTurn = (): boolean => turnStart > 0 && apiLastAt >= turnStart && apiLastTurns !== settledTurns

/**
 * The turns of the newest read, built once per read (or per keep flip): the compact view's lines
 * fold by them, and the recency fade reads a row's turns in `index`. A row the fresh read lacks
 * keeps its old compact turn through keepTurns, and its old turn index through liftIndexes.
 */
function turnsNow(): NonNullable<typeof turnsMemo> {
  const keep: KeepMode = `${isOn('layout.compactKeep')}/${isOn('layout.keepQuestions')}`
  const ended = stopAt > Math.max(turnStart, toolAt) ? stopAt : turnEnd
  const running = turnStart > ended
  const holds = readHoldsTurn()
  const stale = turnStart > 0 && apiLastAt < Math.max(turnStart, ended)
  const live = holds && (running || stale)
  if (turnsMemo?.api !== apiLast || turnsMemo.live !== live || turnsMemo.keep !== keep) {
    // Keep every shape through compaction, so flipping a switch also updates old rows.
    const fresh = new Map(KEEP_MODES.map(mode => [mode, shapeOf(apiLast, live, mode)]))
    const shapes = Object.fromEntries(KEEP_MODES.map(mode => [mode, keepTurns(turnsMemo?.shapes[mode] ?? seededShapes[mode], turnsById(fresh.get(mode)!))])) as Shapes
    const fullTurns = fresh.get('false/false')!
    const turns = fresh.get(keep)!
    const byId = shapes[keep]
    const index = turnsMemo?.api === apiLast ? turnsMemo.index : liftIndexes(turnsMemo?.index ?? NO_TURNS, turnIndexes(apiLast), fullTurns.length)
    turnsMemo = { api: apiLast, live, keep, turns, byId, shapes, index }
  }
  return turnsMemo
}

// When each row (by requestId) first drew, and whether it drew live (noteSeen); the rows drawn with
// each text id in that order: the n-th takes the id's n-th turn, as repeated words ("continue") bind by position.
// shortcut: rows bind in first-drawn order, so a resumed compacted session whose older prompt repeats a
// newer one's words, drawn oldest first, binds it to the newer turn; upgrade when the api read gives a message id.
// shortcut: entries live for the session, cap them (keep, MEMO_CAP) if a session's rows count in the 10 000s.
const firstSeen = new Map<string, { at: number; live: boolean }>()
const rowsByWords = new Map<string, string[]>()
// The person's prompts sent since the session start (prompt.submit from the composer), oldest
// first, each with its words and the requestId of the row that drew it.
let sends: { at: number; text: string; row?: string }[] = []
// A row first drawn this soon after a turn's end (the PromptHint's) still drew in that turn.
const TURN_TAIL_MS = 1000
// When the newest main turn.complete came: with the PromptHint's end, it ends a send's hold (sendHeld).
let turnDoneAt = 0
// The turn the fade rows last drew against (fadeRefTurn): a read bumps `fade` when it moves.
let fadeTurn = -1
// A turn began or ended (the turn the rows fade against, a live row's level move): the tick bumps `fade`.
let fadeChanged = false
// The newest session start (/clear, a resume): a turn before it is no current turn.
let sessionAt = 0

/**
 * Whether the row drawn after the text `id` is a text of its turn, in a view that folds: no call
 * between them draws (the line's holder, a kept failure, any call under an open line).
 */
async function textFollows($: EngineInterface, id: string): Promise<boolean> {
  const turn = turnsNow().byId.get(id)
  const at = turn?.items.indexOf(id) ?? -1
  if (turn === undefined || at < 0) return false
  const holder = lineHolder(turn)
  const open = holder !== undefined && (await read($, { ...OPEN, id: foldId(holder) })) === true
  const keep = keepsAny()
  for (const next of turn.items.slice(at + 1)) {
    if (next.startsWith('text:')) return true
    if (open || next === holder || (keep && turn.kept.has(next))) return false
  }
  return false
}

/** The newest read's newest turn in the session's count; -1 with none. */
function currentTurn(): number {
  const { base, count } = turnsNow().index
  return base + count - 1
}

/** The turns Claude Code opened on its own, in the session's count (WAKE_ID). */
const wakes = (): readonly number[] => turnsNow().index.no.get(WAKE_ID) ?? []

/**
 * The turn the fade rows draw against: while a turn runs (the PromptHint works), the newest
 * completed one; a woken turn counts as its prompt's, so the divider stays over the person's prompt.
 */
function fadeRefTurn(): number {
  return promptTurn(fadeRef(currentTurn(), turnStart > turnEnd && readHoldsTurn()), wakes())
}

/** When the current turn began: its prompt's send, else its work's start; never with no turn since the session start. */
function turnFrom(): number {
  const since = [submittedAt, turnStart].filter(at => at > Math.max(turnEnd, sessionAt))
  return since.length > 0 ? Math.min(...since) : turnStart > sessionAt ? turnStart : Infinity
}

/**
 * Notes a row's first drawing (`prompt`: a person's prompt row, its words). A row draws live when
 * it draws as it happens, after a send of this process: a prompt as the row of its own send (it
 * takes the send's time), any other row while a main turn runs. A live row sits under every send
 * before it and above every send after it, whatever the api read binds (sendFade).
 */
function noteSeen(requestId: string, prompt?: string): void {
  if (requestId === 'placeholder' || firstSeen.has(requestId)) return
  const now = Date.now()
  if (prompt !== undefined) {
    // By its words, else the newest send's (pasted text and images can draw other words than were sent).
    const newest = sends.at(-1)
    const send = sends.findLast(one => one.row === undefined && one.text === prompt) ?? (newest?.row === undefined ? newest : undefined)
    if (send !== undefined) send.row = requestId
    firstSeen.set(requestId, { at: send?.at ?? now, live: send !== undefined })
    return
  }
  // No tail after a send: rows first drawn with no turn running (a /resume's, an opened fold's) place by their turn.
  firstSeen.set(requestId, { at: now, live: sends.length > 0 && (turnStart > turnEnd || now - turnEnd < TURN_TAIL_MS) })
}

/** 1 from the newest send till its turn ends (the PromptHint's or turn.complete): the turn before it stays bright till then, as fadeRef holds it. */
const sendHeld = (): number => ((sends.at(-1)?.at ?? 0) > Math.max(turnEnd, turnDoneAt) ? 1 : 0)

export function sendsAfter(history: readonly { at: number }[], at: number): number {
  let lo = 0, hi = history.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (history[mid]!.at <= at) lo = mid + 1
    else hi = mid
  }
  return history.length - lo
}

/** The fade of a row first drawn at `at` by the person's sends since: 1 a send, but the held one. */
function sendFade(at: number): Fade {
  return Math.min(2, Math.max(0, sendsAfter(sends, at) - sendHeld())) as Fade
}

/** A row's turn: the first of `ids` a read binds; undefined while none does. */
function rowTurn(requestId: string, ids: readonly string[]): number | undefined {
  // The engine's first row of a just-sent prompt: it binds nothing, else it takes the real row's place among rows of the same words.
  if (requestId === 'placeholder') return undefined
  const { no } = turnsNow().index
  noteSeen(requestId)
  const turnOf = (id: string) => {
    if (id.startsWith('tool:')) return no.get(id)?.[0]
    let rows = rowsByWords.get(id)
    if (rows === undefined) rowsByWords.set(id, (rows = []))
    if (!rows.includes(requestId)) rows.push(requestId)
    return no.get(id)?.[rows.indexOf(requestId)]
  }
  return ids.map(turnOf).find(one => one !== undefined)
}

/**
 * A row's fade level (layout.recencyFade); Off is 0. A live row's comes from the sends since it
 * drew (sendFade): under the person's newest prompt it is bright, whatever a compaction did to the
 * api read. Any other row's (drawn before this process's first send, or first drawn later with no
 * turn running) comes from its turn (rowTurn) against fadeRefTurn, never brighter than its sends say.
 */
function rowFade(requestId: string, ids: readonly string[], enabled: boolean): Fade {
  // The engine's placeholder row is the prompt just sent: the newest, never dimmed.
  if (!enabled || requestId === 'placeholder') return 0
  const turn = rowTurn(requestId, ids)
  const seen = firstSeen.get(requestId)!
  const sent = sendFade(seen.at)
  if (seen.live) return sent
  return Math.max(sent, fadeOf(turn === undefined ? undefined : promptTurn(turn, wakes()), fadeRefTurn(), true, seen.at >= turnFrom())) as Fade
}

/**
 * Whether a prompt row is the oldest bright one with an older row above it, where the fade divider
 * draws: a live one by its sends, any other by its turn (opensRef).
 */
function oldestBright(requestId: string, ids: readonly string[]): boolean {
  if (requestId === 'placeholder') return false
  const turn = rowTurn(requestId, ids)
  const seen = firstSeen.get(requestId)!
  if (!seen.live) return opensRef(turn, fadeRefTurn())
  return sendsAfter(sends, seen.at) === sendHeld() && [...firstSeen.values()].some(one => one.at < seen.at)
}
// The turns of this session's transcript, read once a session start when a finished row's ids
// miss in the lookup (a resume of a compacted session: no api read of this process held them).
let seededShapes = noShapes()
let turnsSeeding = false
// Each session start's number: a read that started before the newest start drops its answer.
let seedGeneration = 0
// Where the viewport stood when the top-most site last drew.
let stopLineStarted = false
// The first fullscreen drawing asks for the Stop line; the time reader's tick takes it.
let stopLineWanted = false
let fullscreen = false
// The launch wrapper started the patched engine (CLAUDE_DECK_ENGINE=2): it gives deck the streaming reply as a row.
let patchedEngine = false
// The stock engine's streaming reply (layout.liveReply): its text so far and its message id. deck
// draws it above the spinner line, because the engine's own preview takes no formatting.
let liveText = ''
let liveId = ''
// The finished row drew with the whole text: the copy goes on the next timer turn, and the liveId it drew for.
let liveLeaving = false
let leavingId = ''
// The key filter's output hold (bin/key-filter.py, Frame hold on an engine that takes no patch): "1" in <flag file>.hold keeps the
// screen as it is while the finished row takes the copy's place, "0" lets it go. Nothing without CLAUDE_DECK_HOLD=1.
let holdPath: Promise<string | undefined> | undefined
function setHold($: any, value: '0' | '1'): void {
  holdPath ??= Promise.all([$.env.get('CLAUDE_DECK_HOLD'), $.env.get('CLAUDE_DECK_KEYFLAG')]).then(
    ([hold, flag]: string[]) => (hold === '1' && flag ? flag + '.hold' : undefined),
    () => undefined,
  )
  void holdPath!.then(p => (p === undefined ? undefined : $.fs.write(p, value))).catch(() => undefined)
}
/** Ends a pending leave: the copy goes when the reply it drew is still the live one. The draw's clock.after(0) calls it, and the time reader's tick, since a timer started while drawing can stop with that drawing. */
function endLeave($: EngineInterface): void {
  if (!liveLeaving) return
  liveLeaving = false
  if (liveId !== leavingId) return
  liveText = ''
  liveId = ''
  bump($, 'stream')
  setHold($, '0')
}
// The launch wrapper's engine has the select set (CLAUDE_DECK_SELECT=1): its mod Box takes the
// props below, which the stock engine refuses, so they are spread and drawn only then.
let selectBoxes = false
// The engine's select set also has its trim set (CLAUDE_DECK_TRIM=1): its mod Box takes selectTrim too.
let trimBoxes = false
// A Box no mouse selection takes a cell of.
const NO_SELECT = { noSelect: true }
// A Box that keeps a drag started in it inside its rect: its columns and, the select set's clamp, its rows.
const SELECT_CLAMP = { selectionScope: true, selectClamp: true }
// A Box a press on the column left of which starts in it (the select set's grab): a block's text.
const SELECT_GRAB = { selectGrab: true }
// A Box a press in which drags no selection (the select set's block): a copy icon column.
const SELECT_BLOCK = { selectBlock: true }
// A Box whose rows a selection lights only up to their last drawn character (the trim set): the reply's
// text, whose rows the engine's Markdown wraps where deck cannot see (the prompt and the code box draw a row per line).
const SELECT_TRIM = { selectTrim: true }
// A code line the engine's Markdown draws as an empty row and never trims as blank (no trim takes it).
const ZERO_WIDTH = '\u200b'
// The Stop hook's folder (metrics-stop-direct.sh v17+): while the mod's <session id>.on there says
// the mod draws the session, the hook writes its line to <session id>.jsonl beside it, not to the
// chat; the mod never reads that file. session.end removes the marker.
// shortcut: a session that dies with no session.end keeps its marker, so a later resume outside
// the mod loses its Stop lines; no .jsonl is ever deleted (about 200 bytes a turn).
let stopDir: string | undefined
// The /config time format: "24h" draws 13:05, else 1:05 PM.
let hour24 = false
// The /config "turn duration" row: off, the engine draws nothing in a duration row's slot, and the
// mod draws the Stop line there alone.
let durationShown = true
// Each row's time by its uuid, and each prompt's by its text; one read a turn, or when a new row shows.
// A drawing only looks times up here: a call made while drawing ends when a newer drawing replaces
// it ("$.process.run(grep) aborted"), so a timer reads them (readTimesLater).
let timeMap = new Map<string, number>()
// A drawing missed a time: the timer reads again, at most TIME_READS times a turn.
let timeWanted = false
let timeReading = false
let timeReads = 0
let timeTimer = false
const TIME_READS = 10
// A read still running after this long is given up (its late answer is dropped): one read that
// never settled once kept every later read waiting.
let timeReadingAt = 0
let timeGeneration = 0
const READ_TIMEOUT_MS = 5000
// When each missing id was first asked for: once a read that started after that still lacks it
// (a row that never comes), it is not asked for again this turn.
const timeAsked = new Map<string, number>()
let timeReadStartedAt = 0
let timeReadDoneAt = 0
const STUCK_READ_MS = 10000
// How long after each prompt the status facts are read again: the transcript's
// entries are written after the prompt.submit hook returns, so the once-a-second
// reader picks them up.
const STATUS_MS = 5000
// The debug metrics log's size that trims it.
const METRICS_LOG_BYTES = 4 * 1024 * 1024
// Until when the status facts are due.
let statusUntil = 0
// The newest status read: an older read that ends later drops its answer, so a stale mode or
// ultracode never overwrites a newer one.
let statusGeneration = 0
// The Tool and End counts /deck-debug shows for one session id, read from its transcript as the hook
// counts them: at the session's start or first prompt (`found` false: no transcript yet, so the next
// prompt reads again), and again at each main-loop turn's end, which is what its row draws.
let counts: { id: string; tools: number; ends: number; found: boolean } | undefined
// The turns whose facts recordTurn reads now: the duration row holds its 2 rows meanwhile, so the
// chat under the gone spinner does not move up and back.
const recording = new Set<number>()
// In tier append the engine draws the duration row after the Stop event and before turn.complete:
// a row first drawn in between (`early`) is held the same way until the turn's end.
let ending = false
const early = new Set<number>()
// The first row drawn under each prompt with images (the read's rows, as JSON, in `imageText`), read
// apart from the times: once at the start, after each turn, and every second while `imageWatched`
// (how many image prompts a read must show) waits for a sent prompt's first drawn row.
let images: ImageTargets = { rows: new Map(), pending: false, prompts: 0 }
let imageText = ''
let imageWanted = true
let imageWatched = 0
let imageWatchUntil = 0
let imageReadingAt = 0
// A failed image read was logged this turn (turn.complete clears it).
let imageSkipSaid = false
// The transcript reads already said cut in the debug log (sayCut): once each.
const cutSaid = new Set<string>()
// shortcut: a sent prompt whose first row is not written in this long (dropped by a hook, a first
// thinking block longer than this) gets its connectors from the read after its turn.
const IMAGE_WATCH_MS = 600000
// Each image prompt row's drawing (`<requestId>\n<promptKey>`) and whether it is on screen: with the
// row under its images, the prompt's own row on screen proves the image rows between are too.
const promptSites = new Map<string, boolean>()
// The /config "timestamps" row (behind a feature flag): on, a stamp row with a blank row above it
// sits over a prompt, so no connector is drawn from a prompt row, and a queued prompt's first image
// row loses its ⎿ when it has no text.
let stamped = false

/** Flips a fold's member in `$.state`; the write draws exactly the rows that read it. */
async function toggle($: EngineInterface, id: string, byDefault = false): Promise<void> {
  sites.forget(id)
  // update() writes with ifVersion and retries on a miss, so two quick presses both land.
  await persist($, () => update($, { ...OPEN, id }, open => !isOpen(open, byDefault))).catch((err: unknown) => $.ui.log(`deck: the fold: ${err}`, { to: 'debug' }))
}

/** A fold state read from $.state: never pressed reads as `byDefault`. */
function isOpen(value: unknown, byDefault: boolean): boolean {
  return value === undefined || value === null ? byDefault : value === true
}

/** Whether a call's row starts open: an asked question with Questions visible On (layout.keepQuestions), so its answer shows. */
function opensFirst(tool: string): boolean {
  return tool === 'AskUserQuestion' && isOn('layout.keepQuestions')
}

/** Whether the compact view keeps any call out of its fold: failures (layout.compactKeep) or questions (layout.keepQuestions). */
function keepsAny(): boolean {
  return isOn('layout.compactKeep') || isOn('layout.keepQuestions')
}

/** Asks the time reader's tick for a read of the api messages. */
function wantApi(): void {
  apiWanted = true
}

/**
 * Reads the api messages when a drawing asked, from the time reader's tick, at most once per
 * REFRESH_MS; draws again only when the read changed what the drawings show.
 */
function readApiWhenWanted($: EngineInterface): void {
  // A read that never settled is given up (its late answer dropped), as the time reader does.
  if (apiReadingAt !== 0 && Date.now() - apiReadingAt > STUCK_READ_MS) {
    apiReadingAt = 0
    apiWanted = true
  }
  if (!apiWanted || apiReadingAt !== 0 || Date.now() - apiAt < REFRESH_MS) return
  apiWanted = false
  const at = (apiReadingAt = apiAt = Date.now())
  void ($.session.messages({ as: 'api' }) as unknown as Promise<ApiMessage[]>)
    .then(messages => {
      if (at !== apiReadingAt || !Array.isArray(messages)) return
      const was = apiLastAt
      apiLast = messages
      apiLastAt = at
      apiLastTurns = turnCount(messages)
      if (turnStart <= turnEnd ? at >= turnEnd : at < turnStart) settledTurns = apiLastTurns
      const blocks = messages.flatMap(message => message.content)
      const sign = `${messages.length}:${blocks.length}:${blocks.filter(block => block.type === 'tool_result').length}`
      // The fade's rows draw again only when the turn they fade against moved, not at every read's change.
      if (isOn('layout.recencyFade') && fadeRefTurn() !== fadeTurn) {
        fadeTurn = fadeRefTurn()
        bump($, 'fade')
      }
      // The compact view also draws again at the first read since a turn began or ended: it holds the turn.
      const since = Math.max(turnStart, turnEnd)
      const first = folds() && was < since && at >= since
      if (sign === apiSign && !first) return
      apiSign = sign
      bump($, 'api')
    })
    .catch(err => {
      if (at !== apiReadingAt) return
      apiWanted = true
      logError($, `deck: the messages: ${err}`)
    })
    .finally(() => {
      if (at === apiReadingAt) apiReadingAt = 0
    })
}

/**
 * The one transcript read, shared: a caller that finds a read running joins it, and nothing drops
 * the entry while it runs (two drawings that missed at once each started their own), unless it ran
 * past STUCK_READ_MS: then it is given up and its late answer dropped. Once settled,
 * `settled` holds the Transcript for drawings that may not wait.
 */
function transcriptFor($: EngineInterface, columns: number, key?: Key): Promise<Transcript> {
  if (cache !== undefined && cache.columns !== columns) {
    // A width change rebuilds the Transcript from the messages already read: no new fetch.
    const read = cache.read
    cache = { ...cache, columns, transcript: cache.messages.then(messages => new Transcript(messages, columns)), settled: read && new Transcript(read, columns) }
  }
  // A read that never settled is given up, as readApiWhenWanted does: by the wall clock, or by the
  // time reader's ticks (a test's mock clock moves only those).
  if (cache !== undefined && cache.settled === undefined && (Date.now() - cache.at > STUCK_READ_MS || cache.ticks * 1000 > STUCK_READ_MS)) cache = undefined
  // A settled read that a turn's end made stale, or with no message for the key (a site of
  // something newer than the read), is read again; a key that never matches, a summary row's,
  // may refetch at most once a read.
  if (
    cache?.settled !== undefined &&
    (cache.stale ||
      (key !== undefined &&
        Date.now() - cache.at > REFRESH_MS &&
        (key.tool !== undefined || (key.text !== undefined && key.text.trim() !== '')) &&
        cache.settled.index(key) === undefined))
  ) {
    cache = undefined
  }
  if (cache === undefined) {
    const messages = $.session.messages()
    cache = { at: Date.now(), ticks: 0, columns, messages, transcript: messages.then(messages => new Transcript(messages, columns)), stale: false }
    // A failed read is not kept (a width change copies the entry, so match the read itself);
    // this caller still gets the rejection, the next one reads again.
    messages.then(
      read => {
        if (cache?.messages !== messages) return
        cache.read = read
        cache.settled = new Transcript(read, cache.columns)
        settleEnds(cache.settled)
      },
      () => {
        if (cache?.messages === messages) cache = undefined
      },
    )
  }
  return cache.transcript
}

/**
 * Records the site; the top-most site on screen sets where the viewport stands. The first
 * fullscreen drawing asks for the Stop line on the next tick.
 * `id` is `<component>:<requestId>`: a tool call's row and its result share a requestId.
 * Scroll tracking does not shape the tree, so the transcript read runs beside the drawing: a cache
 * miss is a full messages fetch, and a drawing that waited on it left a new row blank.
 */
function track(
  $: EngineInterface,
  id: string,
  viewport: { columns: number; rows: number },
  key: Key,
  onScreen: OnScreen | null | undefined,
): void {
  fullscreen = true
  // The time reader's tick takes the Stop line: a call made while drawing ends with that drawing.
  if (!stopLineStarted) stopLineWanted = true
  sites.see(id, key, onScreen)
  if (onScreen == null) return
  void transcriptFor($, viewport.columns, key)
    .then(transcript => {
      const bar = sites.bar(id, transcript, Math.max(3, viewport.rows - CHROME_ROWS))
      if (bar !== null) {
      }
    })
    .catch(err => $.ui.log(`deck: scroll tracking: ${err}`, { to: 'debug' }))
}

/** Whether the key's message ends its turn in this transcript. */
function endsIn(transcript: Transcript, key: Key): boolean {
  const i = transcript.index(key)
  return i !== undefined && transcript.endsTurn(i) && (key.tool === undefined || transcript.toolIds[i]!.at(-1) === key.tool)
}

// keep's running total of `size` per map: re-summing every entry on each insert cost a pass per drawn row.
// shortcut: a sized map must change only through keep, clearKept (or a set that keeps an entry's size), else the total drifts; recount on a size mismatch if one ever needs delete.
const keptChars = new WeakMap<Map<string, unknown>, number>()

export function clearKept(map: Map<string, unknown>): void {
  map.clear()
  keptChars.delete(map)
}

/**
 * Keeps `value` under `id`, newest last; past `cap` entries, or past MEMO_CHARS characters of
 * `size` in all, the oldest go. The newest stays, alone over the bound too.
 */
export function keep<V>(map: Map<string, V>, id: string, value: V, cap: number, size?: (value: V) => number): void {
  let chars = size ? (keptChars.get(map) ?? 0) - (map.has(id) ? size(map.get(id) as V) : 0) + size(value) : 0
  map.delete(id)
  map.set(id, value)
  for (const [old, one] of map) {
    if ((map.size <= cap && chars <= MEMO_CHARS) || old === id) break
    if (size) chars -= size(one)
    map.delete(old)
  }
  if (size) keptChars.set(map, chars)
}

/**
 * Whether the site `id` (its message `key`) ends its turn, answered at once: from a settled read
 * that has the key, else from the site's last answer, else true (a new row is usually the turn's
 * newest), and a read starts beside the drawing. When it lands, the tick redraws the api topic if an answer changed.
 */
function endsTurn($: EngineInterface, id: string, columns: number, key: Key): boolean {
  void transcriptFor($, columns, key).catch(() => undefined)
  const transcript = cache?.settled
  const last = transcript !== undefined && transcript.index(key) !== undefined ? endsIn(transcript, key) : ends.get(id)?.last
  keep(ends, id, { key, last }, MEMO_CAP, site => site.key.text?.length ?? 0)
  return last ?? true
}

/** A read landed: every site kept gets its answer again; any change draws the api readers once, from the tick. */
function settleEnds(transcript: Transcript): void {
  let changed = false
  for (const [id, site] of ends) {
    if (transcript.index(site.key) === undefined) continue
    const last = endsIn(transcript, site.key)
    if (last !== (site.last ?? true)) changed = true
    // set, not keep: an existing key keeps its place, so the loop never meets it again.
    ends.set(id, { key: site.key, last })
  }
  if (changed) endsChanged = true
}

/**
 * Whether a running call has run RUN_MS since its row was first drawn. The time reader's tick
 * (a timer started while drawing stops with that drawing) bumps `run` once a call is due.
 */
async function runShown($: EngineInterface, id: string): Promise<boolean> {
  await read($, { ...REDRAW, id: 'run' })
  // $.clock, not Date.now: the tick compares on the same clock (a test's mock clock moves only it).
  const now = await $.clock.now()
  let seen = runSeen.get(id)
  if (seen === undefined) keep(runSeen, id, (seen = { at: now, shown: false }), MEMO_CAP)
  return seen.shown || now - seen.at >= RUN_MS
}

/** Marks the running calls whose first second has passed and draws them again, once. */
async function showDueCalls($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  let due = false
  for (const seen of runSeen.values()) if (!seen.shown && now - seen.at >= RUN_MS) due = seen.shown = true
  if (due) bump($, 'run')
}

/** This session's file under the Stop folder: `.on` the mod's marker, `.jsonl` the hook's lines. */
function stopFile(sessionId: string, suffix: '.on' | '.jsonl'): string {
  return `${stopDir}/${fileId(sessionId)}${suffix}`
}

/**
 * Creates this session's marker, which asks the Stop hook to write its line beside it, for the
 * duration row. A file, not a variable: a hook from managed settings gets no variable a mod sets.
 */
async function takeStopLine($: EngineInterface): Promise<void> {
  stopDir ??= `${await $.env.get('HOME')}/.cache/chat-layout/stop`
  const marker = stopFile(await $.session.id(), '.on')
  const rows = await $.config.list()
  hour24 = rows.find(row => row.key === 'timeFormat')?.value === '24h'
  // The duration row off (/config): the engine draws nothing in its slot; the mod draws the line there.
  durationShown = rows.find(row => row.key === 'turnDuration')?.value !== false
  stamped = rows.find(row => row.key === 'timestamps')?.value === true
  if (!(await $.fs.exists(marker))) await $.fs.write(marker, '')
}

// The -P greps (PROMPT_GREP, IMAGE_GREP) are GNU-only: a BSD or busybox grep fails them (exit 2),
// which once made prompt times and image links vanish silently. The binary is probed once per
// process; the -P reads stay skipped until it answers. A probe that did not finish (a timeout, an
// abort) is dropped and runs again on the next read: it once logged "no -P grep" on a host with one.
let grepBin: Promise<string | null> | undefined
let noGrepPSaid = false
let promptGrepSaid = false

/** The grep that reads -P; undefined when none does (said once) or the probe did not finish. */
async function grepBinary($: EngineInterface): Promise<string | undefined> {
  // The promise, not its value: two reads that start together share one probe.
  const probe = (grepBin ??= grepWithP(argv => runAtRoot($, argv, { timeoutMs: READ_TIMEOUT_MS })))
  const bin = await probe.catch(() => {
    if (grepBin === probe) grepBin = undefined
    return undefined
  })
  if (bin === null) sayNoGrepP($)
  return bin ?? undefined
}

// Each line-local transcript grep's output so far, by its name: a read greps only the rows since (grepTail).
const tails = new Map<string, GrepTail>()

/** `argv` (a line-local grep, no file) over `path`, as a whole run answers it, reading only the bytes the last read of `name` did not. */
async function grepNew($: EngineInterface, name: string, path: string, argv: readonly string[], init: Parameters<typeof runAtRoot>[2]) {
  const size = await $.fs.stat(path).then(
    one => one.size,
    () => undefined,
  )
  const { read, held } = await grepTail(args => runAtRoot($, args, init), size, tails.get(name), path, argv)
  if (held === undefined) tails.delete(name)
  else tails.set(name, held)
  return read
}

/** Says once that this machine has no grep that reads -P. */
function sayNoGrepP($: EngineInterface): void {
  if (noGrepPSaid) return
  noGrepPSaid = true
  // The area ('grep -P') ends at the first ': ', so the rest of the text holds no ': '.
  logError($, 'deck: grep -P: prompt times and image links need GNU grep (on macOS, brew install grep)')
}

/** PROMPT_GREP's run; '' and exit 0 when no -P grep exists (said once); a failed read (exit 2) is said once. */
async function readPromptRows($: EngineInterface, path: string): Promise<{ stdout: string; isStdoutTruncated: boolean; exitCode: number }> {
  const bin = await grepBinary($)
  if (bin === undefined) return { stdout: '', isStdoutTruncated: false, exitCode: 0 }
  const read = await grepNew($, 'prompts', path, [bin, ...PROMPT_GREP], { timeoutMs: READ_TIMEOUT_MS })
  if (read.exitCode > 1 && !promptGrepSaid) {
    promptGrepSaid = true
    logError($, `deck: prompt times not read: grep exit ${read.exitCode}: ${read.stderr.trim()}`)
  }
  return read
}

/** Says once in the debug log that a transcript read was cut at the output cap and not used. */
function sayCut($: EngineInterface, what: string): void {
  if (cutSaid.has(what)) return
  cutSaid.add(what)
  $.ui.log(`deck: the ${what}: the transcript read passed the output cap; the last values stay`, { to: 'debug' })
}

async function readTimes($: EngineInterface): Promise<Map<string, number>> {
  const path = await transcriptPath($)
  if (path === undefined) return new Map()
  // The prompt rows through a grep that prints only each one's time and text: whole rows carry
  // their images (a 29 MB transcript gave 4.3 MB, over the 4 MiB output cap, cutting the newest).
  const [rows, prompts] = await Promise.all([
    grepNew($, 'rows', path, ['grep', '-o', '-E', '"uuid":"[^"]+","timestamp":"[^"]+"'], { timeoutMs: READ_TIMEOUT_MS }),
    readPromptRows($, path),
  ])
  // A failed read (grep's 2) has no rows: the times already known stay.
  if (rows.exitCode > 1 || prompts.exitCode > 1) return timeMap
  // A cut read lacks the newest rows: the times already known stay.
  if (rows.isStdoutTruncated || prompts.isStdoutTruncated) {
    sayCut($, 'message times')
    return timeMap
  }
  return new Map([...rowTimes(rows.stdout), ...promptTimes(promptRowsFromGrep(prompts.stdout))])
}

/**
 * The image rows from the transcript (imageRowsFromRun), or undefined when it is not found; a
 * failed, timed-out or cut grep gives none, said in the log once a turn.
 */
async function readImageLines($: EngineInterface): Promise<DeckImageRow[] | undefined> {
  const path = await transcriptPath($)
  if (path === undefined) return undefined
  const bin = await grepBinary($)
  if (bin === undefined) return undefined
  const read = await grepNew($, 'images', path, ['sh', ...IMAGE_FILTER_SH, bin, ...IMAGE_GREP], { timeoutMs: READ_TIMEOUT_MS }).catch((err: unknown) => `${err}`)
  return imageRowsFromRun(read, why => {
    if (imageSkipSaid) return
    imageSkipSaid = true
    logError($, `deck: image links not drawn: ${why}`)
  })
}

/**
 * Reads the image rows when wanted, one read at a time from the time reader's tick (once a second),
 * outside its budget: watching a sent prompt with images, until a read shows it with its first
 * drawn row; a read after a turn ends the watch.
 */
function readImagesWhenWanted($: EngineInterface): void {
  // Image links Off: no read and no watch; imageWanted stays, so the first tick after On reads.
  if (!isOn('layout.imageLinks') || !imageWanted || (imageReadingAt !== 0 && Date.now() - imageReadingAt < STUCK_READ_MS)) return
  imageWanted = false
  const at = (imageReadingAt = Date.now())
  void readImageLines($)
    .then(found => {
      if (at !== imageReadingAt || found === undefined) return
      const text = JSON.stringify(found)
      const moved = text !== imageText
      imageText = text
      images = imageTargets(found)
      if (moved) bump($, 'images')
    })
    .catch(err => logError($, `deck: the image rows: ${err}`))
    .finally(() => {
      if (at !== imageReadingAt) return
      imageReadingAt = 0
      if ((images.prompts >= imageWatched && !images.pending) || Date.now() > imageWatchUntil) imageWatched = 0
      if (imageWatched > 0) imageWanted = true
    })
}

/** Asks the time reader for a read. */
function readTimesLater(): void {
  timeWanted = true
}

/**
 * Reads the times when a drawing asked, once a second, at most TIME_READS times a turn, and the
 * images and api messages when wanted. Started from session.start: a timer started while drawing
 * stopped with that drawing.
 */
function startTimeReader($: EngineInterface): void {
  if (timeTimer) return
  timeTimer = true
  $.clock.every(1000, () => {
    endLeave($)
    if (stopLineWanted && !stopLineStarted) {
      stopLineStarted = true
      void takeStopLine($).catch(err => logError($, `deck: the Stop line: ${err}`))
    }
    if ([...runSeen.values()].some(seen => !seen.shown)) void showDueCalls($).catch(() => undefined)
    if (cache !== undefined && cache.settled === undefined) cache.ticks++
    if (endsChanged || apiChanged) {
      endsChanged = apiChanged = false
      bump($, 'api')
    }
    if (fadeChanged) {
      fadeChanged = false
      bump($, 'fade')
    }
    readImagesWhenWanted($)
    readApiWhenWanted($)
    if (Date.now() < statusUntil) readStatusWhenDue($)
    if (timeReading && Date.now() - timeReadingAt > STUCK_READ_MS) {
      timeReading = false
      timeWanted = true
      timeGeneration++
    }
    if (!timeWanted || timeReading || timeReads >= TIME_READS) return
    const generation = ++timeGeneration
    timeWanted = false
    timeReading = true
    timeReadingAt = Date.now()
    timeReadStartedAt = timeReadingAt
    timeReads++
    void readTimes($)
      .then(found => {
        if (generation !== timeGeneration) return
        timeReadDoneAt = Date.now()
        const grew = found.size !== timeMap.size
        timeMap = found
        if (grew) bump($, 'times')
      })
      .catch(err => {
        if (generation !== timeGeneration) return
        timeWanted = true
        logError($, `deck: the message times: ${err}`)
      })
      .finally(() => {
        if (generation === timeGeneration) timeReading = false
      })
  })
}

/**
 * The time of the message with this requestId (its row's uuid), or for a prompt drawn under the
 * id `placeholder`, of the prompt with this text; a miss asks the timer for a read.
 */
function messageTime($: EngineInterface, id: string, text?: string): number | undefined {
  const at =
    timeMap.get(id) ??
    (id.length === 36 ? timeMap.get(idPrefix(id)) : undefined) ??
    (text === undefined ? undefined : timeMap.get(promptKey(text)))
  if (at !== undefined) return at
  const key = text === undefined ? id : `${id}\n${text}`
  const asked = timeAsked.get(key)
  if (asked === undefined) timeAsked.set(key, Date.now())
  // Given up: a read started after the first ask finished and still lacked it. A reply block drawn
  // while it streams can be given up before its row is written; turn.complete clears timeAsked.
  if (asked !== undefined && timeReadStartedAt > asked && timeReadDoneAt >= timeReadStartedAt) return undefined
  readTimesLater()
  return undefined
}

/**
 * The Tool and End counts of this session's whole transcript, as the hook counts them (one per
 * response); undefined with no transcript yet, a failed awk or an output that is not two numbers.
 */
async function transcriptCounts($: EngineInterface, opts?: { fresh?: boolean }): Promise<{ tools: number; ends: number } | undefined> {
  const path = await transcriptPath($, opts)
  if (path === undefined) return undefined
  // shortcut: the one whole-transcript read of each turn end (its seen requestIds span rows, so a byte offset cannot carry it), carry the seen ids if it shows in a profile.
  const read = await runAtRoot($, ['awk', ...STOP_COUNT_AWK, path], { timeoutMs: READ_TIMEOUT_MS, env: { LC_ALL: 'C' } })
  return read.exitCode === 0 && !read.isStdoutTruncated ? stopCountsFromAwk(read.stdout) : undefined
}

/**
 * Whether the turn just ended began at a peer's message (the transcript's last user prompt row is
 * one, a string row carrying `Another Claude session sent a message:`); undefined when it cannot
 * be read (no transcript, a failed grep or a cut output): the turn keeps its line then, as before.
 */
async function turnFromPeer($: EngineInterface): Promise<boolean | undefined> {
  const path = await transcriptPath($)
  if (path === undefined) return undefined
  const read = await grepNew($, 'peer', path, ['grep', ...PEER_PROMPT_GREP], { timeoutMs: READ_TIMEOUT_MS, env: { LC_ALL: 'C' } })
  if (read.exitCode > 1 || read.isStdoutTruncated) return undefined
  return peerPromptFromGrep(read.stdout)
}

/**
 * Reads /deck-debug's counts when they count another session (a /clear or a resume goes on under a
 * new id) or no transcript was found yet.
 */
async function seedCounts($: EngineInterface): Promise<void> {
  const id = await $.session.id()
  if (counts?.id === id && counts.found) return
  const seed = await transcriptCounts($)
  counts = { id, ...(seed ?? { tools: 0, ends: 0 }), found: seed !== undefined }
}

/** This session's name in <claude dir>/sessions/<pid>.json, Claude Code's process registry. */
async function agentName($: EngineInterface, id: string): Promise<string> {
  const files = await readSessions($, await claudeDir($).catch(() => ''))
  return sessionName(files as { sessionId?: string; name?: string; updatedAt?: number }[], id)
}

/**
 * The permission mode and the ultracode keyword, read from the transcript: each
 * human prompt's entry carries its permissionMode, and a workflow keyword request
 * (alt+w) is written right after the prompt it applies to — the classic hooks that
 * carried the mode before never run beneath cc-plugin-sec-default (a user-tier
 * plugin bypasses them, and each skip queued a task notification). A grep exit 1
 * (no match yet) is not an error. Errors go to the debug log, never to the
 * transcript: these reads run every second.
 */
async function readStatusFacts($: EngineInterface): Promise<void> {
  const generation = ++statusGeneration
  const path = await transcriptPath($)
  if (path === undefined) return
  const read = await grepNew($, 'status', path, ['grep', ...STATUS_GREP], { timeoutMs: READ_TIMEOUT_MS })
  if (generation !== statusGeneration) return
  // grep's 1 is no match.
  if (read.exitCode > 1) throw new Error(`grep exit ${read.exitCode}: ${read.stderr.trim()}`)
  // A cut read lacks the newest prompts: the facts already set stay.
  if (read.isStdoutTruncated) return sayCut($, 'status facts')
  const found = statusFromGrep(read.stdout)
  await setFacts($, { ultracode: found.ultracode, ...(found.mode === undefined ? {} : { mode: found.mode }) })
}

/** Reads the status facts when they are due, said in the debug log when it fails. */
function readStatusWhenDue($: EngineInterface): void {
  void readStatusFacts($).catch(err => $.ui.log(`deck: the status facts: ${err}`, { to: 'debug' }))
}

/** The transcript's turn_duration rows; none when it is not found or the read was cut. */
async function readDurationRows($: EngineInterface): Promise<{ durationMs: number; at: number }[]> {
  const path = await transcriptPath($)
  if (path === undefined) return []
  const read = await grepNew($, 'durations', path, ['grep', ...TURN_DURATION_GREP], { timeoutMs: READ_TIMEOUT_MS, env: { LC_ALL: 'C' } })
  // grep's 1 is no match.
  if (read.exitCode > 1) throw new Error(`grep exit ${read.exitCode}: ${read.stderr.trim()}`)
  // A cut read lacks the newest rows, the one asked for among them.
  if (read.isStdoutTruncated) {
    sayCut($, 'turn durations')
    return []
  }
  return turnDurationsFromGrep(read.stdout)
}

/**
 * A duration row deck never recorded: a turn woken by a background task, whose row Claude Code
 * counts from an earlier turn's start. The transcript's turn_duration row of that duration names
 * when it ended; the kept turn that ended then is kept under the row's duration too, and drawn.
 */
async function wokenTurnRead($: EngineInterface, durationMs: number): Promise<void> {
  const reading = (durationReads.rows ??= readDurationRows($))
  // A failed read is not kept: the next row reads again.
  const rows = await reading.catch((err: unknown) => {
    if (durationReads.rows === reading) durationReads.rows = undefined
    throw err
  })
  // A second read for this key (a turn's end cleared the asked set while this one ran) found it first.
  if (turnFacts.has(durationMs)) return
  const turn = wokenTurn(turnFacts, durationMs, rows)
  if (turn === undefined) return
  setTurn(durationMs, turn)
  bump($, 'turns')
  const [home, id] = await Promise.all([$.env.get('HOME'), $.session.id()])
  await keepTurn($, home, id, durationMs, turn)
}

/** The metrics line of a turn's facts with the current settings. */
function metricsText(facts: DeckMetricsFacts, values: DeckConfigValues): string {
  const divider = String(values['metrics.divider'] ?? '┃')
  const items = (values['metrics.items'] ?? []) as DeckItem[]
  return metricsLine(itemTexts(facts), items, divider)
}

/**
 * Records a finished main-loop turn's facts under its duration, the key its duration row draws by, and
 * appends them to the session's turns file; with the debug log On, appends `{ at, line, facts }` to
 * ~/.cache/claude-deck/metrics/<session id>.jsonl. A turn a peer's message began records nothing:
 * its row draws the engine's.
 */
async function recordTurn($: EngineInterface, durationMs: number): Promise<void> {
  recording.add(durationMs)
  try {
    await recordFacts($, durationMs)
  } finally {
    recording.delete(durationMs)
    // No facts (an error, a peer's turn): the held row draws the engine's.
    if (!turnFacts.has(durationMs)) bump($, 'turns')
  }
}

/** The metrics facts now; `peer` says a peer's message began the turn. */
async function readFacts($: EngineInterface): Promise<{ facts: DeckMetricsFacts; peer: boolean | undefined; id: string; home: string | undefined }> {
  // Tool and End read from the transcript now, as the hook does at Stop: a count kept live drifts
  // (parallel calls are one response; a Stop hook that blocks makes two end_turns in one turn). Fresh:
  // the start's miss (a `claude -p` turn ends within 5 s) is no answer now, and an aborted find says so.
  const [count, peer, usage, model, version, id, home] = await Promise.all([transcriptCounts($, { fresh: true }), turnFromPeer($), $.session.usage(), $.session.model(), $.session.version(), $.session.id(), $.env.get('HOME')])
  // No count, no facts: the row draws the engine's, never an older turn's numbers.
  if (count === undefined) throw new Error('no Tool/End count: no transcript, a grep error or a cut output')
  const { tools, ends } = count
  counts = { id, tools, ends, found: true }
  const { tokens = 0, window } = usage.context
  if (!(window > 0)) throw new Error(`the session reports no context window (${window})`)
  const facts: DeckMetricsFacts = {
    pct: (tokens / window) * 100,
    usedTokens: tokens,
    maxTokens: window,
    cost: usage.cost?.usd ?? 0,
    tools,
    ends,
    model,
    version: version.version,
    name: await agentName($, id),
  }
  return { facts, peer, id, home }
}

async function recordFacts($: EngineInterface, durationMs: number): Promise<void> {
  const endedAt = Date.now()
  const { facts, peer, id, home } = await readFacts($)
  void setFacts($, { name: facts.name }).catch(err => logError($, `deck: the status line: ${err}`))
  // A turn a peer's message began (another session's SendMessage): its row draws the engine's, so
  // nothing is recorded under its duration and the turns file gains no line.
  if (peer === true) return
  // The turn's number (metrics.items "turn"): one past the kept turns' highest, so a compaction,
  // which lowers the api turns, never lowers it.
  const kept = { facts: { ...facts, turn: topTurnNo + 1 }, endedAt }
  setTurn(durationMs, kept)
  durationReads.asked.clear()
  durationReads.rows = undefined
  bump($, 'turns')
  await keepTurn($, home, id, durationMs, kept)
  const values = (await read($, CONFIG)).values
  if (values['metrics.debugLog'] !== true) return
  // One appended line a turn; past METRICS_LOG_BYTES (some 10,000 turns) the log keeps its newest LOG_LINES.
  const file = `${home}/.cache/claude-deck/metrics/${fileId(id)}.jsonl`
  await appendLine($, file, `${JSON.stringify({ at: endedAt, line: metricsText(facts, values), facts })}\n`)
  if ((await $.fs.stat(file)).size <= METRICS_LOG_BYTES) return
  const trim = await runAtRoot($, ['sh', ...TRIM_SH, file, String(LOG_LINES)])
  if (trim.exitCode !== 0) throw new Error(`the debug log trim: exit ${trim.exitCode}: ${trim.stderr.trim()}`)
}

/**
 * After a compaction that stands, a notice row (the model never reads it) with the metrics line at
 * the new size. The session's context figure stays the last response's until the next request.
 */
async function noteCompacted($: EngineInterface, tokensAfter: number | undefined): Promise<void> {
  const { facts } = await readFacts($)
  const used = tokensAfter ?? (await $.session.usage({ breakdown: 'summary' })).context.breakdown?.totalTokens
  if (used === undefined) throw new Error('no context size after the compaction')
  const line = metricsText({ ...facts, usedTokens: used, pct: (used / facts.maxTokens) * 100, turn: topTurnNo }, (await read($, CONFIG)).values)
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: `after compaction: ${line}` }] } })
}

type Where = OnScreen | null | undefined

/** Whether row `row` of the site is on screen: a box drawn there while it is scrolled away
 * shows on the viewport's top row instead. */
function rowShown(at: Where, row: number): boolean {
  return (at?.first ?? 0) <= row
}

/**
 * The timeline down column `left` (0): from row `from`, `rows` long, or to `bottom` rows above
 * the site's end (-1: into the next site's blank top row).
 */
function line(
  t: Table,
  at: Where,
  from: number,
  span: { rows: number } | { bottom: number } = { bottom: 0 },
  left = 0,
  gutter = GUTTER,
): RenderNode | null {
  const { Box, Text } = t
  // A box that starts above the viewport is moved down whole and runs past the site's end:
  // start it at the first row on screen.
  const top = Math.max(from, at?.first ?? 0)
  if (!isOn('layout.timeline') || ('rows' in span && top >= from + span.rows)) return null
  const size = 'rows' in span ? { height: from + span.rows - top } : span
  return (
    <Box position="absolute" left={left} top={top} {...size} width={1} overflow="hidden">
      <Text color={ink(LINE)}>{glyph(gutter)}</Text>
    </Box>
  )
}

/**
 * A level-2 line down column `left` from row `from` that ends with └ on the site's last row, drawn
 * under an engine node so the node's own glyphs stay on top.
 */
function branch(t: Table, at: Where, from: number, left: number): RenderChildren {
  const { Box, Text } = t
  const end = (at?.of ?? 0) - 1
  return [
    line(t, at, from, { bottom: end >= from ? 1 : 0 }, left),
    isOn('layout.timeline') && end >= from && rowShown(at, end) && (
      <Box key="branch-end" position="absolute" top={end} left={left}>
        <Text color={ink(LINE)}>{glyph('└')}</Text>
      </Box>
    ),
  ]
}

async function agentLabel($: EngineInterface, to: string): Promise<string> {
  if (!agentLabels.has(to)) {
    // A failed list is not kept: the next drawing asks again.
    const list = await $.agent.list().catch(() => undefined)
    if (!list) return to
    const agent = list.find(a => a.id === to)
    // A miss is kept too: a name, "main" or a gone agent reads as written, with no look per drawing.
    keep(agentLabels, to, agent ? (agent.description ? `${agent.type} (${agent.description})` : agent.type) : to, MEMO_CAP)
  }
  return agentLabels.get(to)!
}

/**
 * An engine node drawn tight: its first row is the engine's blank spacer, so marginTop -1 drops
 * it; the timeline runs below the bullet row (row 0) to `bottom` (see `line`).
 *
 * The spacer then lies over the row above, and Claude Code looks for a click outside a site only
 * in boxes that hold an absolute one: the moved node sits in a column with none, the boxes in an
 * overlay beside it, so a click on the row above stays with that row.
 */
function tight(t: Table, at: Where, body: RenderNode, bottom?: number, extra?: RenderNode): RenderElement {
  const { Box } = t
  // Spacing Off: the engine's blank top row stays, with the timeline through it.
  const spacer = isOn('layout.spacing') ? 0 : 1
  return (
    <Box flexDirection="column">
      <Box flexDirection="column">
        <Box flexDirection="column" marginTop={spacer - 1}>
          {body}
        </Box>
      </Box>
      <Box position="absolute" top={0} bottom={0} left={0} right={0}>
        {bottom !== undefined && spacer === 1 && line(t, at, 0, { rows: 1 })}
        {bottom !== undefined && line(t, at, spacer + 1, { bottom })}
        {extra}
      </Box>
    </Box>
  )
}

/** One row of an open group: indent, the second line's two columns, the text. */
function groupRow(t: Table, row: Row, group: string, i: number, press: () => void, c: ChatColors = {}, fade: Fade = 0): RenderNode {
  const { Box, Button, Text } = t
  const key = `${group}-${i}`
  const mark = row.gutter[0]!
  const markColor = ink(row.kind === 'thinking' || mark === '●' ? DOT : row.kind === 'call' && row.first ? (row.isError ? 'red' : 'green') : LINE)
  // A call's rows and its result light together, as a standalone call's do; a thinking block's
  // rows light together, as a reply's do.
  const scope = row.kind === 'thinking' ? `think-${group}-${row.item}` : `tool-${row.id}`
  const hover = hovers() ? { hover: { scope, backgroundColor: c.backgroundHover ?? HOVER }, backgroundColor: fadedBackground(c, fade) } : { backgroundColor: fadedBackground(c, fade) }
  const dim = dimToken(fade, c)
  if (row.kind === 'result') {
    return (
      <Box key={key} flexDirection="row" paddingLeft={2} {...hover}>
        <Text color={ink(LINE)}>{glyph(row.gutter + row.text.slice(0, 1))}</Text>
        <Text {...(row.isError ? { color: ink('red'), dimColor: false } : greyDim(c, fade))} hover={textLit(scope, c, row.isError ? 0 : fade, c.text ?? 'inactive')} wrap="truncate-end">
          {row.text.slice(1)}
        </Text>
      </Box>
    )
  }
  const text = (
    // A thinking row draws as the grey text (greyDim: the fade, else grey); a call's further rows
    // are its header wrapped: they draw in its first row's colour (headerColor).
    <Text {...(row.kind === 'thinking' ? greyDim(c, fade) : { color: dim ?? headerColor(c) })} hover={textLit(scope, c, fade, row.kind === 'thinking' ? (c.text ?? 'inactive') : headerColor(c))} italic={row.kind === 'thinking'} wrap="truncate-end">
      {row.text}
    </Text>
  )
  const gutter = <Text color={markColor}>{glyph(row.gutter)}</Text>
  // A call with a result folds and opens from anywhere on its first row.
  if (row.kind === 'call' && row.first && mark !== '●') {
    return (
      <Box key={key} flexDirection="row" paddingLeft={2} {...hover}>
        <Button key={`res-${key}`} plain onPress={press} hover={lit(scope, c)}>
          <Text wrap="truncate-end">
            {gutter}
            {text}
          </Text>
        </Button>
      </Box>
    )
  }
  return (
    <Box key={key} flexDirection="row" paddingLeft={2} {...hover}>
      {gutter}
      {text}
    </Box>
  )
}

/** Whether a drawing of the prompt with this promptKey is on screen. */
function promptOnScreen(prompt: string): boolean {
  for (const [site, shown] of promptSites) if (shown && site.endsWith(`\n${prompt}`)) return true
  return false
}

/**
 * deck's connectors over the ⎿ of the [Image #n] rows right above this row, when it is the
 * first row drawn under a prompt with images (`key`: rowKey of its id, or `tool:<id>`): the engine
 * draws those rows after the prompt's own row, so only a row below them paints over them.
 */
async function imageCorners($: EngineInterface, t: Table, key: string, at: Where): Promise<RenderNode | undefined> {
  // Read while drawing: the image reader's bump redraws exactly the rows that draw corners.
  await read($, { ...REDRAW, id: 'images' })
  const above = images.rows.get(key)
  // A box above the viewport is moved onto its top row, so the glyphs are drawn only when every
  // image row is on screen: this row's top and the prompt's own row both are.
  // shortcut: an image-only prompt has no row of its own, so it gets none; find the row above its images if that shows.
  if (!isOn('layout.imageLinks') || above === undefined || !rowShown(at, 0) || !promptOnScreen(above.prompt)) return undefined
  const { Box, Text } = t
  // k = 0 for every component: the list puts no margin outside a hooked row, only the stamp row (`stamped`) and the "N new messages" divider.
  // shortcut: under that divider, or an image row whose dim description wraps, the glyphs sit a row or two off; count them if seen.
  const glyphs = imageGlyphs(above, stamped)
  return (
    <Box position="absolute" top={0} left={0}>
      {glyphs.map(
        (one, i) =>
          one !== '' && (
            <Box key={`image-${i}`} position="absolute" top={i - glyphs.length} left={2}>
              <Text color={ink(LINE)}>{glyph(one)}</Text>
            </Box>
          ),
      )}
    </Box>
  )
}

/** "Read 2 files, ran 3 shell commands" for a group's calls; "Thinking" when it has none. */
function groupLabel(calls: readonly ToolCall[]): string {
  const counts = new Map<string, number>()
  for (const call of calls) counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1)
  const parts = [...counts].map(([tool, n]) => {
    const [verb, one, many] = VERBS[tool] ?? ['', `${tool} call`, `${tool} calls`]
    return `${verb} ${n} ${n === 1 ? one : many}`.trim()
  })
  const label = parts.join(', ') || 'thinking'
  return label[0]!.toUpperCase() + label.slice(1)
}

/**
 * How the compact chat view draws a row that stands for the items `ids` (`tool:<id>`,
 * `text:<text>`): undefined as the full view does; else folded into its turn's line, which the
 * row draws (`head`) when it is the line's item (`holds`), with its full drawing under it when
 * `open`. A row that holds a failed call the compact keep shows (`kept`) draws one row per
 * failure while the line is closed or absent. A row with no ids (a thinking-only group, an
 * isSummary row, a narration thinking block drawn as text: no prop ties it to a turn) folds into
 * the newest turn's line while that runs, else stays hidden.
 */
async function compactFold($: EngineInterface, t: Table, requestId: string, ids: readonly string[], opts: { text: boolean; holds: boolean }): Promise<{ open: boolean; head?: RenderNode; kept?: boolean } | undefined> {
  // ctrl+o draws every row.
  if (!folds() || expandedView) return undefined
  // Read while drawing: a read's bump redraws the rows.
  await read($, { ...REDRAW, id: 'api' })
  // The turn ends for the rows when its Stop hooks begin: a reply folded till the hooks ended left its rows blank that long.
  const ended = stopAt > Math.max(turnStart, toolAt) ? stopAt : turnEnd
  const running = turnStart > ended
  // The read holds the newest turn's prompt (a compaction lowers the count); it is stale while no read since the turn's start or end landed.
  const holds = turnStart > 0 && apiLastAt >= turnStart && apiLastTurns !== settledTurns
  const stale = turnStart > 0 && apiLastAt < Math.max(turnStart, ended)
  const { turns, byId } = turnsNow()
  let turn = ids.map(id => byId.get(id)).find(one => one !== undefined)
  if (turn === undefined && !opts.text) turn = ids.map(id => byId.get(boundTo.get(id) ?? '')).find(one => one !== undefined)
  // The first kept call can carry the line, with its failure row immediately under it.
  const keep = keepsAny() && ids.some(id => turn?.kept.has(id))
  let newest = turn !== undefined && holds && turn === turns.at(-1)
  let holder = lineHolder(turn)
  if (turn === undefined) {
    // The read lacks it: the newest turn's row while that runs or its last read predates its end,
    // else a row of a turn no read of this process held (a resumed compacted session), drawn in
    // full while the transcript's turns are read, once.
    // shortcut: a thinking-only group or a summary row of a finished turn stays hidden, also in an opened turn (only ctrl+o shows it); tie it to its turn if the engine gives such rows an id.
    if (!running && !stale) {
      if (ids.length === 0) return { open: false }
      // Its first drawing, so a later turn knows this text came before it.
      if (opts.text) firstTextAt(ids[0])
      seedTurns($)
      return undefined
    }
    wantApi()
    // A text the read lacks once the turn ended is its reply; in a running turn it is the newest
    // thing said, and may be the reply: it shows till a tool row runs after it, so a reply never
    // goes blank between its last streamed line and the turn's end.
    if (opts.text) {
      // By its words: a turn's texts share a requestId.
      const at = firstTextAt(ids[0], () => (lastTextAt = Date.now()))
      // A text and the call after it in 1 message draw in either order, milliseconds apart; a reply follows its last call by a model request.
      // A text first drawn before this turn began is an older turn's: its words missed the read (the engine's text differs), so it stays.
      if (!running || at < turnStart || toolAt + SAME_MESSAGE_MS < at) return undefined
    }
    turn = holds ? turns.at(-1) : undefined
    if (turn !== undefined && !opts.text && ids.length > 0) {
      // Prefer a call: different turns can say the same words.
      const anchor = turn.items.find(id => id.startsWith('tool:') && byId.get(id) === turn) ?? turn.items.find(id => byId.get(id) === turn)
      if (anchor !== undefined) for (const id of ids) boundTo.set(id, anchor)
    }
    newest = true
    holder = lineHolder(turn)
    // No line yet: the first row drawn with an id draws it until the read holds the turn.
    if (holder === undefined && ids.length > 0 && opts.holds) {
      if (claim?.start !== turnStart) claim = { start: turnStart, id: ids[0]! }
      holder = claim.id
    } else if (holder === undefined && claim?.start === turnStart) holder = claim.id
    if (holder === undefined) return { open: false }
  }
  if (newest && running) wantApi()
  // The reply, and a finished turn with no line (its calls all kept, or none): as the full view draws them, a kept failure as its row.
  if (turn?.reply !== undefined && ids.includes(`text:${turn.reply}`)) return undefined
  if (holder === undefined) return keep ? { open: false, kept: true } : undefined
  const steps = turn?.steps ?? 0
  const id = foldId(holder)
  const open = (await read($, { ...OPEN, id })) === true
  if (!opts.holds || !ids.includes(holder)) return { open, kept: keep && !open }
  const { Box, Button, Text } = t
  const runs = newest && running
  // The line stands for the turn's steps: the Tools row's cells.
  const tools = chatColors(layout, 'tools')
  const hover = lit(`chat-${requestId}`, tools)
  // The line's fade (layout.recencyFade): its turn against the newest (a claimed line is the running turn's).
  const fade = newest ? 0 : rowFade(requestId, ids, isOn('layout.recencyFade'))
  // One row, live and done: the label changes in place, so the chat under it never moves.
  const head = (
    <Box backgroundColor={fade === 0 ? undefined : tools.backgroundFaded}>
      <Button key={`chat-${requestId}`} plain onPress={() => void toggle($, id)} hover={hover}>
        <Text wrap="truncate-end">
          <Text color={runs ? undefined : ink(DOT)} dimColor={runs}>{glyph(open ? '▼ ' : '► ')}</Text>
          <Text {...greyDim(tools, fade)} hover={textLit(`chat-${requestId}`, tools, fade, tools.text ?? 'inactive')}>{lineText(steps, turn?.label ?? '', runs)}</Text>
        </Text>
      </Button>
    </Box>
  )
  return { open, head, kept: keep && !open }
}

/** The transcript's messages through TURN_GREP; undefined when there is no transcript, no -P grep or the output was cut. */
async function readTurnMessages($: EngineInterface): Promise<ApiMessage[] | undefined> {
  const path = await transcriptPath($)
  if (path === undefined) return undefined
  const bin = await grepBinary($)
  if (bin === undefined) return undefined
  const read = await runAtRoot($, [bin, ...TURN_GREP, path], { timeoutMs: READ_TIMEOUT_MS })
  // shortcut: past the 4 MiB output cap (a transcript of some 250 MB) no turn is read and the old rows draw in full; upgrade: keep the rows before the cut.
  if (read.isStdoutTruncated) {
    sayCut($, 'compacted turns')
    return undefined
  }
  if (read.exitCode > 1) throw new Error(`grep exit ${read.exitCode}: ${read.stderr.trim()}`)
  return turnMessagesFromGrep(read.stdout)
}

/**
 * Reads the transcript's turns once per session start, beside the drawing: they go under every api
 * read's turns in the lookup (an api read wins a shared id), and the compact rows draw again.
 */
function seedTurns($: EngineInterface): void {
  if (turnsSeeding) return
  turnsSeeding = true
  const generation = seedGeneration
  void readTurnMessages($)
    .then(messages => {
      if (messages === undefined || generation !== seedGeneration) return
      seededShapes = Object.fromEntries(KEEP_MODES.map(mode => [mode, turnsById(shapeOf(messages, false, mode))])) as Shapes
      if (turnsMemo) {
        for (const mode of KEEP_MODES) turnsMemo.shapes[mode] = keepTurns(seededShapes[mode], turnsMemo.shapes[mode])
        turnsMemo.byId = turnsMemo.shapes[turnsMemo.keep]
      }
      bump($, 'api')
    })
    .catch(err => logError($, `deck: the compacted turns: ${err}`))
}

/**
 * Notes the PromptHint's isWorking: a main turn began or ended. The compact view's lines say
 * Running… or Ran, and draw again.
 */
function noteWorking($: EngineInterface, working: boolean): void {
  if (working === turnStart > turnEnd) return
  if (working) {
    turnStart = Math.max(Date.now(), turnEnd + 1)
    claim = undefined
    // The landed read started before this turn: it shows the state before it, also with no read since the last turn's end.
    if (apiLastAt > 0) settledTurns = apiLastTurns
  } else turnEnd = Date.now()
  const compact = folds()
  // The fade's rows (a metrics line's level, a live row's) move at a turn's start or end too.
  if (isOn('layout.recencyFade')) fadeChanged = true
  else if (!compact) return
  wantApi()
  // A turn's start or end changes the compact rows' line (they read `api`); a render may not write
  // $.state, so the tick bumps it.
  if (compact) apiChanged = true
}

/** The row is on screen: only such a row reads the redraw topics, so a bump remounts no row off screen. */
function onScreen(e: { props: unknown }): boolean {
  return (e.props as { onScreen?: unknown }).onScreen != null
}

// A row off screen draws again from its last tree. The engine mounts a row with no cached tree at
// 0 rows, and the list skips its scroll fix while a wheel delta waits, so a fast wheel-up jumped.
const offRows = new Map<string, unknown>()

export const register: Register = on => {
  on('ui.render', { component: ['UserMessage', 'AssistantMessage', 'ToolUse', 'ToolResult', 'ToolGroup', 'CommandOutput', 'TurnDuration', 'InfoNotice'] }, async ($, e, next) => {
    let key: string | undefined
    try {
      key = `${e.component}|${e.requestId}|${e.viewport?.columns}|${JSON.stringify({ ...e.props, onScreen: undefined })}`
    } catch {
      key = undefined // props JSON cannot hold: no reuse
    }
    if (!e.viewport?.isFullscreen) return next(e) // only the fullscreen list mounts rows off screen
    if (!onScreen(e) && key !== undefined && offRows.has(key)) {
      await read($, { ...REDRAW, id: 'offscreen' })
      return offRows.get(key) as never
    }
    const tree = await next(e)
    if (key !== undefined) keep(offRows, key, tree, MEMO_CAP)
    return tree
  })
  // The patched engine's scroll row, deck's scrollbar: first, so no row hook below sees it.
  registerScrollbar(on)
  // The image thumbnails: before the panel, so the tiles wrap its band (first is outermost) and the
  // open buttons wrap deck's prompt box.
  registerThumbnails(on)
  // The settings panel's band button, /deck command handler and pane.
  registerPanel(on)
  // The agents section's rules: the model at each spawn, the effort at each Agent call.
  registerAgents(on)
  // The hooks tab's /toast; its switched checks run from this file's session.start and turn.complete.
  registerHooksTab(on)
  // The bash command guards: outermost, sees the command as typed (before cmd-diet rewrites it).
  registerBashGuard(on)
  // The spend guard first: its tool.call wraps every other, so a stopped turn runs none of them.
  registerSpendGuard(on)
  // Each subagent request's usage, then the Haiku cap that reads it.
  registerStepUsage(on)
  registerHaikuCap(on)
  registerEconomy(on)
  // Block fast mode and Block opusplan: outside the pin, so a refused /fast or /model never reaches it.
  registerModelBlock(on)
  // The model and effort pin: every model request's pair, and the settings.json values a /effort or /model saved put back.
  registerPin(on)
  registerKeepalive(on)
  registerIdleCompact(on)
  registerWakeSources(on)
  registerStoppedHolder(on)
  // The made scripts' Bash hook: a use record, or one note on a copy; inside the economy hook (first is outermost).
  registerScriptHint(on)
  // The prompt selection's hooks and band: each reads the config atom itself (readLayout fills
  // `layout` only for fullscreen drawings, and these hooks and the band run in every screen),
  // the band drawing beside the deck menu label.
  registerSelect(on)
  // The CPU and RAM card: before the row hooks below, so its hooks wrap them (first is outermost).
  registerCard(on, sites)
  // A /clear or a resume changes the session id: its file is made before the turn's Stop hook.
  // The cache-off block and prompt advisor run before the selection; neither failure holds the prompt back.
  on('prompt.submit', async ($, e, next) => {
    await freshConfig($).catch((err: unknown) => logError($, `deck: the config after a /clear: ${err}`))
    const stopped = await read($, CONFIG)
      .then(({ values }) => cacheOffGuard($, e, values))
      .catch((err: unknown) => {
        logError($, `deck: the cache-off block: ${err}`)
        return undefined
      })
    if (stopped !== undefined) return stopped
    const advised = await read($, CONFIG)
      .then(({ values }) => promptAdvisor($, e, values))
      .catch((err: unknown) => {
        logError($, `deck: the prompt advisor: ${err}`)
        return undefined
      })
    if (advised !== undefined) return advised
    const switched = switchContext()
    const noted = await widthNote($).catch((err: unknown) => {
      logError($, `deck: the width note: ${err}`)
      return undefined
    })
    const context = [switched, noted].filter((line): line is string => line !== undefined)
    // The prompt goes out: the spend guard's turn starts here.
    await startTurn($).catch((err: unknown) => logError($, `deck: the spend guard turn: ${err}`))
    // The person's own words (no notification, peer, slash command or hidden prompt): the recency
    // fade dims every row drawn before it, once its turn ends.
    // No level moves at the send itself (sendHeld): the turn's end redraws the rows.
    if (e.origin?.kind === 'composer' && e.command === undefined && !e.isMeta) {
      sends.push({ at: Date.now(), text: (e.text ?? '').trim() })
      await update($, CITE_LIT, () => null).catch((err: unknown) => logError($, `deck: the cite highlight: ${err}`))
    }
    await submitSelect($).catch((err: unknown) => logError($, `deck: the selection: ${err}`))
    timeReads = 0
    timeAsked.clear()
    submittedAt = Date.now()
    submittedTurns = apiLastTurns
    if (e.attachments?.some(item => item.type === 'image')) {
      imageWatched = images.prompts + 1
      imageWatchUntil = Date.now() + IMAGE_WATCH_MS
      imageWanted = true
    }
    if (fullscreen) void takeStopLine($).catch(err => logError($, `deck: the Stop line: ${err}`))
    // The mode and the keyword are read from the transcript once it holds this prompt's entries.
    statusUntil = Date.now() + STATUS_MS
    await seedCounts($).catch(err => logError($, `deck: the metrics counts: ${err}`))
    return next(context.length === 0 ? e : { ...e, context: [...(e.context ?? []), ...context] })
  })
  // The cold peer block out: the model's SendMessage to an idle peer whose cache is cold is refused.
  on('session.send', async ($, e, next) => {
    const refused = await read($, CONFIG)
      .then(({ values }) => coldPeerOut($, e, values))
      .catch((err: unknown) => {
        logError($, `deck: the cold peer block out: ${err}`)
        return undefined
      })
    return refused ?? next(e)
  })
  // The cold peer block in: a peer's message for this cold session is held in its inbox file.
  on('session.receive', async ($, e, next) => {
    const held = await read($, CONFIG)
      .then(({ values }) => coldPeerIn($, e, values))
      .catch((err: unknown) => {
        logError($, `deck: the cold peer block in: ${err}`)
        return undefined
      })
    return held ?? next(e)
  })
  // The ending session's marker goes, so its hook writes to the chat again wherever it resumes.
  on('session.end', async ($, e, next) => {
    if (stopDir !== undefined) await runAtRoot($, ['rm', '-f', '--', stopFile(e.sessionId, '.on')]).catch(() => undefined)
    void dropFacts($, e.sessionId).catch(err => logError($, `deck: the status line: ${err}`))
    advisorSessionEnd(e.reason)
    // A /clear or a resume goes on in this process with no session.start: the old session's reads, rows and sends go now.
    if (e.reason === 'clear' || e.reason === 'resume') {
      staleConfig()
      cache = undefined
      citeMap.clear()
      citeSequence.clear()
      apiLast = []
      clearKept(ends)
      timeMap = new Map()
      // A read still running drops its late answer (the old session's) and blocks no new one.
      timeGeneration++
      timeReading = false
      apiReadingAt = 0
      firstSeen.clear()
      sends = []
      wantApi()
    }
    if (e.reason !== 'clear' && e.reason !== 'resume') await dropCatalog($).catch((err: unknown) => $.ui.log(`deck: the command catalog: ${err}`, { to: 'debug' }))
    await endConfigWatch($, e.reason)
    return next(e)
  })
  on('session.start', async ($, e, next) => {
    const config = await loadConfig($).catch((err: unknown) => ({ warning: `the config did not load: ${err}` }))
    if (config.warning !== '') logError($, `deck: the config: ${config.warning}`)
    // A /clear or a resume sends the width note again.
    widthNoted = undefined
    // Block fast mode: fastMode off in settings.json, after the config load so the row reads its value.
    void blockFastAtStart($)
    // Before the config watch: its first tick's adopt step and restart mark ask the gate.
    await readVersionGate($)
    void $.env.get('CLAUDE_DECK_ENGINE').then(value => (patchedEngine = value === '2')).catch(() => undefined)
    void Promise.all([$.env.get('CLAUDE_DECK_SELECT'), $.env.get('CLAUDE_DECK_TRIM')])
      .then(([select, trim]) => {
        const wanted = select === '1'
        // The trim set comes only with the select set: alone its prop would be refused.
        const trimmed = wanted && trim === '1'
        if (wanted === selectBoxes && trimmed === trimBoxes) return
        selectBoxes = wanted
        trimBoxes = trimmed
        // Rows drawn before the read lack the props: they draw again.
        $.ui.invalidate('ui.render')
      })
      .catch(() => undefined)
    // Rows drawn before the read drew no hover: the topics every hover row reads draw them again.
    if (!gatedOff('layout.hover')) for (const topic of ['api', 'times', 'images']) bump($, topic)
    resetTurns()
    for (const job of startupJobs($, e.cwd)) void job()
    // A resumed session's facts: its transcript already carries the mode and the keyword.
    readStatusWhenDue($)
    void $.session
      .id()
      .then(id => agentName($, id))
      .then(name => setFacts($, { name }))
      .catch(err => logError($, `deck: the status line: ${err}`))
    imageWanted = true
    // A resume (or /clear) is another transcript: the old session's turns leave the lookup, and
    // the new one's may be read.
    turnsSeeding = false
    seedGeneration++
    turnsMemo = undefined
    seededShapes = noShapes()
    sessionAt = Date.now()
    firstSeen.clear()
    rowsByWords.clear()
    sends = []
    fadeTurn = -1
    wantApi()
    startTimeReader($)
    startCard($, sites)
    startThumbnails($)
    await startCleanCopy($)
    await seedCounts($).catch(err => logError($, `deck: the metrics counts: ${err}`))
    // Each on its own: one refused name leaves the others registered.
    for (const command of [
      { name: 'deck', description: 'Open the deck settings panel' },
      { name: 'deck-debug', description: 'Show what the deck Map knows' },
      { name: 'toast', description: 'Show a toast at the top right: /toast <text>' },
    ])
      await $.command.register(command).catch(err => logError($, `deck: the /${command.name} command: ${err}`))
    // After the registers: the first list holds deck's own commands.
    if (e.isInteractive) void startCatalog($).catch((err: unknown) => $.ui.log(`deck: the command catalog: ${err}`, { to: 'debug' }))
    return next(e)
  })
  // A compaction ends with no turn, so no duration row draws the metrics line: a notice row shows the new size.
  on('session.compact', { trigger: ['manual', 'auto', 'plugin'] }, async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && done.messages !== undefined) void noteCompacted($, done.tokensAfter).catch(err => logError($, `deck: the metrics line after compaction: ${err}`))
    return done
  })
  // A finished turn may have grown the transcript: the next look reads it again, and the rows
  // drawn from an older read (a reply's line to the row above) draw again. A main-loop turn records
  // its metrics facts, which its duration row draws.
  on('turn.complete', async ($, e, next) => {
    // A turn that ends with no finished row (an interrupt) leaves no copy behind.
    if (liveText !== '' && !liveLeaving) {
      liveText = ''
      liveId = ''
      bump($, 'stream')
      setHold($, '0')
    }
    if (e.agentId === undefined) {
      turnDoneAt = Date.now()
      ending = false
      early.clear()
      noteTurnStart(e.durationMs)
      void publishCatalog($).catch((err: unknown) => $.ui.log(`deck: the command catalog: ${err}`, { to: 'debug' }))
      // After a prompt advisor Switch: /model and /effort, so Claude Code's own display follows the pin.
      void read($, CONFIG)
        .then(({ values }) => advisorTurnDone($, values[PIN_ROW] === true))
        .catch((err: unknown) => logError($, `deck: the prompt advisor: ${err}`))
      void recordTurn($, e.durationMs).catch(err => logError($, `deck: the metrics line: ${err}`))
      void turnToast($, e.durationMs).catch(() => undefined)
      // The mode or the keyword may have changed with this turn's prompt.
      readStatusWhenDue($)
    }
    // A read that runs is kept (one at a time) and read again once it lands.
    if (cache?.settled !== undefined) cache = undefined
    else if (cache !== undefined) cache.stale = true
    apiAt = 0
    wantApi()
    timeReads = 0
    timeAsked.clear()
    readTimesLater()
    imageWanted = true
    imageSkipSaid = false
    // The rows drawn from the transcript (turn ends, compact lines) read `api`.
    bump($, 'api')
    return next(e)
  })
  on('command.run', { command: 'deck-debug' }, async $ => {
    const metrics = `${[...turnFacts.values()].flat().length} turns recorded, Tool:${counts?.tools ?? '-'} End:${counts?.ends ?? '-'}${counts?.found === false ? ' (no transcript seed yet)' : ''}`
    return { text: `stop marker: ${stopDir ?? 'off'}\nmetrics: ${metrics}\ntimes: ${timeMap.size} known, ${timeReads} reads this turn${timeWanted ? ', a read pending' : ''}\n${sites.report(await cache?.transcript)}` }
  })

  // The compact chat view: a turn's rows fold into one line. Registered before the row hooks, so
  // its hook wraps theirs (first is outermost): an open line's rows are their full drawing.
  on('ui.render', { component: ['AssistantMessage', 'ToolUse', 'ToolResult', 'ToolGroup'] }, async ($, e, next) => {
    // Every row's first drawing, a folded one's too: the recency fade places a row by it.
    noteSeen(e.requestId)
    // Kept only for a row drawn under an open line now.
    const nest = nestKey(e.component, e.requestId, e.component === 'ToolUse' || e.component === 'ToolResult' ? e.props.tool_use_id : undefined)
    underLine.delete(nest)
    // A streaming reply (the patched engine) is never folded.
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen || streaming(e)) return next(e)
    await readLayout($)
    if (e.component === 'ToolGroup' && e.props.calls.length === 0 && !thoughts.has(e.requestId)) {
      thoughts.add(e.requestId)
      thoughtAt = Date.now()
    }
    // A running call's first drawing: a live group stays active, and draws again, while the reply after it streams.
    const ran = e.component === 'ToolGroup' ? (e.props.isActive ? e.props.calls.at(-1)?.tool_use_id : undefined) : e.component === 'ToolUse' && e.props.isRunning ? e.props.tool_use_id : undefined
    if (ran !== undefined && ran !== lastTool) {
      lastTool = ran
      const shown = lastTextAt > toolAt
      toolAt = Date.now()
      // A text shown as the newest thing said folds now. Kept: a render may not write $.state, and the tick's `api` bump would leave the text over the line for up to 1 s.
      if (shown && layout['layout.chatView'] === 'compact') {
        offRows.clear()
        bump($, 'api')
      }
    }
    // Kept only for a row drawn under an open line now: back in full, every row draws as before.
    underHead.delete(e.requestId)
    if (!folds()) return next(e)
    // The items the row stands for, and its Map key; a row unfolded from a group, or ctrl+o's, draws in full.
    let site: { ids: string[]; key: Key; text: boolean; holds: boolean } | undefined
    if (e.component === 'AssistantMessage') {
      // The texts view draws every text as the full view does: only the calls fold. A summary row
      // (a narration block, the model's words to the person) is a text here too.
      if (layout['layout.chatView'] === 'texts' && stripControl(e.props.text).trim() !== '') return next(e)
      // The engine's text keeps deck's stream colours (streamStyle); the api read and the transcript have none.
      const words = stripControl(e.props.text)
      const text = words.trim()
      site = { ids: e.props.isSummary || text === '' ? [] : [`text:${text}`], key: { text: words, part: 0 }, text: true, holds: !e.props.isSummary }
    } else if (e.component === 'ToolGroup') {
      if (!e.props.isExpanded) site = { ids: e.props.calls.flatMap(call => (call.tool_use_id ? [`tool:${call.tool_use_id}`] : [])), key: { tool: e.props.calls[0]?.tool_use_id, part: 1 }, text: false, holds: true }
    } else if (e.props.isExpanded !== true) {
      // A result never draws the line: its call does.
      const result = e.component === 'ToolResult'
      site = { ids: [`tool:${e.props.tool_use_id}`], key: { tool: e.props.tool_use_id, part: result ? 2 : 1 }, text: false, holds: !result }
    }
    const t = $.ui.resolve(e)
    const fold = site && (await compactFold($, t, e.requestId, site.ids, site))
    if (fold?.open === true) underLine.add(nest)
    if (fold?.head !== undefined && (fold.open || fold.kept === true)) underHead.add(e.requestId)
    if (fold === undefined) return next(e)
    const { Box, Text } = t
    if (fold.kept === true && e.component === 'ToolGroup') {
      // A kept group draws its failures alone, one row each: its other calls stay in the line's count.
      track($, `${e.component}:${e.requestId}`, e.viewport, site!.key, e.props.onScreen)
      return (
        <Box flexDirection="column" {...FULL}>
          {fold.head}
          {failedRows(e.props.calls, e.viewport.columns - GROUP_INSET).map((row, i) => (
            <Text key={`failed-${e.requestId}-${i}`} color="red" wrap="truncate-end">
              {`  ${row}`}
            </Text>
          ))}
          {line(t, e.props.onScreen, fold.head === undefined ? 0 : 1)}
        </Box>
      )
    }
    // A kept call under a closed line, or in a turn with no line, draws at the line's level.
    if (fold.kept === true) {
      if (fold.head === undefined) return next(e)
      return (
        <Box flexDirection="column">
          {fold.head}
          {await next(e)}
        </Box>
      )
    }
    // The rows under an open line draw one level deeper, the timeline on down column 0 beside them.
    if (fold.open) {
      return (
        <Box flexDirection="column">
          {fold.head}
          <Box flexDirection="column" marginLeft={NEST}>
            {await next(e)}
          </Box>
          {line(t, e.props.onScreen, fold.head === undefined ? 0 : 1)}
        </Box>
      )
    }
    // Folded: scroll tracking and the card still learn where the row stands (a folded result, as a closed one, does not).
    if (e.component !== 'ToolResult') track($, `${e.component}:${e.requestId}`, e.viewport, site!.key, e.props.onScreen)
    return fold.head === undefined ? <Box /> : <Box flexDirection="column" {...FULL}>{fold.head}</Box>
  })

  // The model's work ended: the compact view shows the reply now, while the Stop hooks run.
  on('classic.Stop', async ($, e, next) => {
    stopAt = Date.now()
    ending = true
    if (folds()) {
      apiAt = 0
      wantApi()
      bump($, 'api')
    }
    return next(e)
  })

  // A streaming reply is the engine's preview, outside ui.render: deck's colours reach it as escape
  // codes in the text (streamStyle), so the reply looks the same before and after it ends. Only
  // after a row drew full screen in this terminal: any other surface would show the codes.
  // The engine's built-in security mod passes this event to managed mods only (tier append), so
  // on a machine with managed settings it runs once those list deck in appendPlugins.
  // The patched engine: deck draws the streaming reply as a row, so its text gets no codes.
  on('classic.MessageDisplay', async ($, e, next) => {
    if (!fullscreen || patchedEngine) return next(e)
    await readLayout($)
    if (isOn('layout.liveReply')) {
      if (liveId !== e.message_id) {
        liveId = e.message_id
        liveText = ''
      }
      liveText += e.delta
      if (e.final) setHold($, '1')
      bump($, 'stream')
      // The engine's preview stays empty. Its finished row shows the last flush's text, so that flush gives the whole text.
      return { displayContent: e.final ? liveText : '' }
    }
    // Off: the engine counts a finished reply that holds colour codes taller than it draws, which leaves blank rows at the next prompt.
    if (!isOn('layout.streamColours')) return next(e)
    const signal = layout['layout.signalColour'] === true
    // shortcut: a fill that is no #rrggbb (a colour name) draws no fill while streaming; resolve it once the engine exposes its colours.
    const hex = isOn('layout.codeBox') ? /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(chatColors(layout, 'code').background ?? '') : null
    // shortcut: the theme's warning colour is unknown here, so the dark theme's yellow stands in; read it once the engine exposes its colours.
    const sgr = {
      signal: signal ? ink('38;5;220') : undefined,
      link: signal ? ink('36') : undefined,
      box: hex ? `48;2;${hex.slice(1).map(part => parseInt(part, 16)).join(';')}` : undefined,
    }
    if (sgr.signal === undefined && sgr.box === undefined) return next(e)
    const state = streams.get(e.message_id) ?? { fence: '' }
    if (e.final) streams.delete(e.message_id)
    else streams.set(e.message_id, state)
    return { displayContent: streamStyle(e.delta, state, sgr) }
  })

  // The stock engine's streaming reply (layout.liveReply), drawn as a finished reply above the spinner line.
  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    if (onScreen(e)) await read($, { ...REDRAW, id: 'stream' })
    if (liveText === '') return next(e)
    await readLayout($)
    const t = $.ui.resolve(e)
    const { Box, Text } = t
    const c = chatColors(layout, 'assistant')
    const grab = isOn('layout.copyIcon') ? 2 : 0
    const width = (await liveSettings($).catch(() => undefined))?.maxProseWidth
    const proseWidth = typeof width === 'number' && width >= 40 ? width : undefined
    // The copy can go during the reads above: this draw then has nothing to show.
    if (liveText === '') return next(e)
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" paddingTop={1}>
          <Box width={REPLY_INDENT} flexShrink={0}>
            <Text color={ink(DOT)}>{glyph('●')}</Text>
          </Box>
          {isOn('layout.timeline') && (
            <Box position="absolute" left={0} top={2} bottom={0} width={1} overflow="hidden">
              <Text color={ink(LINE)}>{glyph(GUTTER)}</Text>
            </Box>
          )}
          <Box flexDirection="row" flexGrow={1} flexShrink={1} backgroundColor={fadedBackground(c, 0)}>
            <Box width={grab} flexShrink={0} />
            <Box flexGrow={1} flexShrink={1}>{replyText(t, 'live-reply', liveText.replace(/\n$/, ''), e.viewport.columns - grab, c, 0, grab, undefined, proseWidth)}</Box>
          </Box>
        </Box>
        {await next(e)}
      </Box>
    )
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    await readLayout($)
    // Read while drawing: the api read's and the time reader's bumps redraw this row alone.
    if (onScreen(e)) await read($, { ...REDRAW, id: 'api' })
    if (onScreen(e)) await read($, { ...REDRAW, id: 'times' })
    if (isOn('layout.recencyFade') && onScreen(e)) await read($, { ...REDRAW, id: 'fade' })
    const t = $.ui.resolve(e)
    // A streaming reply draws in the rows and columns the finished one will take, without what
    // only a finished row has: the copy icon, the hover fill, the time, the prompt list's entry.
    const live = streaming(e)
    // As the engine's preview: a half-written last line waits for its line end. Without deck's
    // stream colours (streamStyle), which the engine keeps in the text: the read's text has none.
    const words = stripControl(e.props.text)
    const text = live ? words.slice(0, Math.max(0, words.lastIndexOf('\n'))) : words
    if (liveText !== '') {
      // deck's copy shows the reply. The engine draws the finished row with no text first: both stay hidden.
      if (live || words.trim() === '') return <t.Box height={0} />
      // The finished row draws now, and the copy goes right after it: a later removal shows the reply 2 times.
      if (words.trim() === stripControl(liveText).trim() && !liveLeaving) {
        liveLeaving = true
        leavingId = liveId
        $.clock.after(0, () => endLeave($))
      }
    }
    const key: Key = { text, part: 0 }
    // The recency fade (layout.recencyFade). A streaming reply is in no read yet (its text is
    // partial), so it cannot bind: it is the running turn's newest row and stays bright, as the
    // finished row does once the read lands and holds it.
    const fade = live ? 0 : rowFade(e.requestId, [`text:${text.trim()}`], isOn('layout.recencyFade'))
    if (!live) track($, `${e.component}:${e.requestId}`, e.viewport, key, e.props.onScreen)
    // The turn's last text runs its line on to the duration row under it (✻ ends the line). A
    // streaming reply is the turn's newest row, as endsTurn says of a new row it has no read for.
    const last = live || endsTurn($, `${e.component}:${e.requestId}`, e.viewport.columns, key)
    // Its blank top row carries the line when anything is drawn above it in the turn: a row above
    // that ran its line down into this one lay over the next row's arrow and took its click.
    // The turn's first row has no blank top row: the prompt's blank bottom row is there.
    // A streaming reply is in no read yet, nor is the finished one when it takes over: both judge
    // from the tool rows drawn and the read's end below.
    const starts = live ? undefined : e.props.isFirstOfReply ? startsTurn(apiLast, text) : false
    // A read older than the text: the timer reads again. A streaming reply asks too: a read taken
    // before the prompt entered the messages would judge it as the finished row's read will not.
    if (starts === undefined) wantApi()
    // A read started before the send, or one with no more turns than the send saw, lacks the prompt and everything after it, so the missing
    // reply is this turn's first drawn row; a later read is judged from its end: ending at the
    // prompt means nothing drawn came before the reply.
    // Under an open compact line's ▼ row, a blank top row with the line through it.
    // A tool row that ran since the send was drawn above it, whatever the read holds.
    const begins = underHead.has(e.requestId) ? false : (starts ?? (Math.max(toolAt, thoughtAt) < submittedAt && (apiAt < submittedAt || apiLastTurns <= submittedTurns || followsPrompt(apiLast, apiLast.length))))
    // Right under the ▼ row no line runs into its blank top row one level deeper: the line's own runs beside it.
    const above = begins !== true && !underHead.has(e.requestId)
    // Spacing Off: every reply has the engine's blank top row, and none under it.
    const spacing = isOn('layout.spacing')
    const top = begins === true && !e.props.isSummary && spacing ? 0 : 1
    // A text the next drawn row of which is a text (the steps between fold) leaves the one blank row to that text's top row, which holds its time.
    const joined = spacing && !live && !last && !e.props.isSummary && folds() && !expandedView && (await textFollows($, `text:${text.trim()}`))
    const at = e.props.onScreen
    const { Box, Button, Text, Markdown } = t
    const summary = e.props.isSummary === true
    const c = chatColors(layout, summary ? 'summary' : 'assistant')
    // A summary row draws as a reply too: its dot in the reply's dot column, its text after the
    // grab column, its faint ` · summary` mark at the right end of its last row.
    const nest = underLine.has(nestKey(e.component, e.requestId)) ? NEST : 0
    // The reply block is a hover scope of its own (its `key`). With Copy icon On the ● column sits
    // outside the block's background and the 📋 covers the ● while the pointer is over the block,
    // Hover Off included: a pure-hover reveal runs no hook; a press copies the reply's markdown. A
    // grab column of 2 in the block's background then comes before the text, a streaming reply's
    // too, so the text does not move when it ends. With the select set the ● column drags nothing
    // (selectBlock), the grab column is no selection's, a press there starts at the text's first
    // column (a 1-wide selectGrab Box over it: one over the whole text would take the code box's
    // own grab columns), and a drag started in the text stays in it (selectClamp); with the trim
    // set its rows light only up to their last character (selectTrim).
    const copy = isOn('layout.copyIcon')
    const grab = copy ? 2 : 0
    const lift = hovers() && !live ? { scope: `reply-${e.requestId}`, backgroundColor: c.backgroundHover ?? HOVER } : undefined
    // Claude's Prose width (settings.json, one stat per drawing, the file read on a change): the
    // reply's and a summary's prose wraps at it, as the engine's own rows do. Under 40: no limit.
    const width = (await liveSettings($).catch(() => undefined))?.maxProseWidth
    const proseWidth = typeof width === 'number' && width >= 40 ? width : undefined
    const ctx = !live && isOn('layout.citeLinks') ? citeContext($, e.requestId, text, true) : undefined
    const highlight = ctx && await read($, CITE_LIT)
    const cite = ctx && { ...ctx, lit: highlight?.block === ctx.block ? highlight.id : undefined }
    // A cite's hover card opens above its line, out of the reply: the copy icon's clip would cut it.
    const clips = copy && !(cite && citeLines(text, cite.test).some(Boolean))
    if (nest === 0) replyColumns = e.viewport.columns - grab
    const said = (
      // With the grab box the text clips it to the reply: on a reply scrolled partly above the screen its hover fill
      // lit the blank cells of its column in every message below (seen live; the engine's cause is unconfirmed).
      <Box flexGrow={1} flexShrink={1} {...(selectBoxes ? { ...SELECT_CLAMP, ...(trimBoxes ? SELECT_TRIM : {}), ...(clips ? { overflow: 'hidden' as const } : {}) } : {})}>
        {/* The grab box takes the row's fill and hover (with none, a hover-out left the hover fill on its column of the blank rows), so it comes first: the text paints over its fill. */}
        {copy && selectBoxes && <Box position="absolute" top={0} bottom={0} left={0} width={1} backgroundColor={fadedBackground(c, fade)} hover={lift} {...SELECT_GRAB} />}
        {replyText(t, e.requestId, text, e.viewport.columns - nest - grab, c, fade, nest + grab, live ? undefined : (code, press) => void copyBlock($, code, press), proseWidth, cite)}
      </Box>
    )
    const tail = summary && (
      // A text box that only shrinks to fit wrapped a long summary at about half the width.
      <Box flexShrink={0} alignSelf="flex-end">
        <Text dimColor> · summary</Text>
      </Box>
    )
    const dot = <Text color={ink(DOT)}>{glyph('●')}</Text>
    const body = copy ? (
      <Box key={`reply-${e.requestId}`} flexDirection="row">
        <Box width={REPLY_INDENT} flexShrink={0} {...(selectBoxes ? { ...NO_SELECT, ...SELECT_BLOCK } : {})}>
          {dot}
          {!live && (
            <Box position="absolute" top={0} left={0} width={2} display="none" hover={{ display: 'flex' }}>
              <Button key={`copy-${e.requestId}`} plain onPress={press => void copyBlock($, stripControl(e.props.text), press)}>
                <Text dimColor>{glyph('📋')}</Text>
              </Button>
            </Box>
          )}
        </Box>
        <Box flexDirection="row" flexGrow={1} flexShrink={1} backgroundColor={fadedBackground(c, fade)} hover={lift}>
          <Box width={grab} flexShrink={0} {...(selectBoxes ? NO_SELECT : {})} />
          {said}
          {tail}
        </Box>
      </Box>
    ) : (
      <Box key={`reply-${e.requestId}`} flexDirection="row" backgroundColor={fadedBackground(c, fade)} hover={lift}>
        <Box width={REPLY_INDENT} flexShrink={0}>
          {dot}
        </Box>
        {said}
        {tail}
      </Box>
    )
    // The reply's time at the right end of its blank top row, as VS Code puts it above a message;
    // a reply right under the prompt has no top row of its own, so it shows none.
    const sent = isOn('layout.times') && top === 1 && !e.props.isSummary && !live ? messageTime($, e.requestId) : undefined
    const time = sent === undefined ? undefined : clockText(sent, Date.now(), hour24)
    return (
      <Box flexDirection="column" {...FULL} paddingTop={top} paddingBottom={last || !spacing || joined ? 0 : 1}>
        {body}
        {above && line(t, at, 0, { rows: 1 })}
        {line(t, at, top + 1)}
        {time !== undefined && rowShown(at, 0) && (
          <Box position="absolute" top={0} right={1} width={time.length}>
            <Text dimColor>{time}</Text>
          </Box>
        )}
      </Box>
    )
  })

  on('tool.call', { tool: /^mcp__(?!easel__)/ }, async (_$, e, next) => {
    const out = await next(e)
    if (autoCharted(out.context)) {
      autoChartedCalls.add(e.tool_use_id)
      for (const id of autoChartedCalls) {
        if (autoChartedCalls.size <= MEMO_CAP) break
        autoChartedCalls.delete(id)
      }
    }
    return out
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    await readLayout($)
    // The recency fade: its `fade` bump (the current turn moved, not every read) redraws this row.
    const fadeOn = isOn('layout.recencyFade')
    if (fadeOn && onScreen(e)) await read($, { ...REDRAW, id: 'fade' })
    const t = $.ui.resolve(e)
    // A row unfolded from a group draws its result inline and stands for no position.
    const nested = e.props.isExpanded === true
    const key: Key = { tool: e.props.tool_use_id, part: 1 }
    if (!nested) track($, `${e.component}:${e.requestId}`, e.viewport, key, e.props.onScreen)
    const at = e.props.onScreen
    if (e.props.output !== undefined) runSeen.delete(e.props.tool_use_id)
    // A row inside an open group draws no line of its own: the group's line runs past it, and
    // the engine reports no onScreen for it, so its line slid down the screen when scrolled.
    if (nested) return tight(t, at, await next(e))
    // A standalone call row is drawn under its call's id, not its row's.
    const corners = await imageCorners($, t, `tool:${e.props.tool_use_id}`, at)
    const input = typeof e.props.input === 'object' && e.props.input !== null ? (e.props.input as Record<string, unknown>) : {}
    const send = isOn('layout.sendMessage') && e.props.tool === 'SendMessage'
    if (send && typeof input.message === 'string') keep(sentMessages, e.props.tool_use_id, input.message, MEMO_CAP, message => message.length)
    if (e.props.isInterrupted || !isOn('layout.fold') || autoChartedCalls.has(e.props.tool_use_id)) return tight(t, at, await next(e), 0, corners)
    // A running call draws the same tree as a finished one, its arrow dim: the engine's drawing
    // grew the site and deck's one row replaced it, so the chat under the call jumped.
    const { Box, Button, Text } = t
    const running = e.props.output === undefined
    // In its first second a running call draws no row: a fast one, or one the engine then folds
    // into a group, never flashes a row.
    if (running && !(await runShown($, e.props.tool_use_id))) return <Box />
    // The fold's state in $.state: the write draws this row and its result's row alone.
    const open = isOpen(await read($, { ...OPEN, id: e.props.tool_use_id }), opensFirst(e.props.tool))
    // A running call's `to` may still stream in: the label (a $.agent.list() read) waits for the result.
    const to = send && !running && typeof input.to === 'string' ? await agentLabel($, input.to) : undefined
    const nest = underLine.has(nestKey(e.component, e.requestId, e.props.tool_use_id)) ? NEST : 0
    const rows = callRows(e.props.tool, to === undefined ? input : { ...input, to }, open, e.viewport.columns - GROUP_INSET + 2 - nest)
    const header = rows[0]!
    // The bold part ends at the first "(", at SendMessage's " →" or at AskUserQuestion's " │".
    const cut = header.search(/\(| →| │/)
    const scope = `tool-${e.props.tool_use_id}`
    const c = chatColors(layout, toolItem(e.props.tool))
    const fade = rowFade(e.requestId, [`tool:${e.props.tool_use_id}`], fadeOn)
    // An open call's further rows sit beside the timeline, which runs on to its result's ├──. They
    // are the header wrapped (callRows), so they draw in its first row's colour (headerColor).
    return (
      <Box flexDirection="column" {...FULL} backgroundColor={fadedBackground(c, fade)}>
        <Button key={`fold-${e.requestId}`} plain onPress={() => void toggle($, e.props.tool_use_id, opensFirst(e.props.tool))} hover={lit(scope, c)}>
          <Text wrap="truncate-end" color={headDim(c, fade)} hover={textLit(scope, c, fade, headerColor(c))}>
            <Text dimColor={running} color={running ? undefined : ink(e.props.isErrored ? 'red' : 'green')}>{glyph(open ? '▼ ' : '► ')}</Text>
            <Text bold>{cut < 0 ? header : header.slice(0, cut)}</Text>
            {cut < 0 ? '' : header.slice(cut)}
          </Text>
        </Button>
        {rows.slice(1).map((row, i) => (
          <Box key={`call-${e.requestId}-${i}`} flexDirection="row" hover={rowLit(scope, c)}>
            <Text color={ink(LINE)}>{isOn('layout.timeline') ? glyph('│ ') : '  '}</Text>
            <Text wrap="truncate-end" color={headDim(c, fade)} hover={textLit(scope, c, fade, headerColor(c))}>
              {row}
            </Text>
          </Box>
        ))}
        {corners}
      </Box>
    )
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    await readLayout($)
    const t = $.ui.resolve(e)
    const { Box, Button, Text } = t
    // Easel draws its own chart; use the Fold Off path even when folding other results.
    const fold = e.props.tool !== 'mcp__easel__chart' && isOn('layout.fold')
    if (fold && !isOpen(await read($, { ...OPEN, id: e.props.tool_use_id }), opensFirst(e.props.tool))) return <Box />
    const key: Key = { tool: e.props.tool_use_id, part: 2 }
    track($, `${e.component}:${e.requestId}`, e.viewport, key, e.props.onScreen)
    const last = endsTurn($, `${e.component}:${e.requestId}`, e.viewport.columns, key)
    // Read while drawing: the api read's bump redraws this row alone.
    if (onScreen(e)) await read($, { ...REDRAW, id: 'api' })
    if (isOn('layout.recencyFade') && onScreen(e)) await read($, { ...REDRAW, id: 'fade' })
    const fade = rowFade(e.requestId, [`tool:${e.props.tool_use_id}`], isOn('layout.recencyFade'))
    // A sent message opens to its text, beside a dotted line: the engine's result is only "sent".
    // A question to the person opens the same way, to each question and its answer.
    const sent = !isOn('layout.sendMessage') || e.props.isErrored
      ? undefined
      : e.props.tool === 'AskUserQuestion'
        ? askedText(e.props.output)
        : sentMessages.get(e.props.tool_use_id)
    // The mod's own grey rows, word-wrapped; an error, a diff and a Fold Off keep the engine's
    // drawing (red and green), and so does a result the last read of the messages lacks, until
    // the timer reads them. The sent text has its own switch (layout.sendMessage) and stays.
    const own = e.props.isErrored
      ? null
      : (sent ?? (fold ? ownResult(e.props.tool, e.props.output, apiLast, e.props.tool_use_id) : null))
    if (own === undefined) wantApi()
    // A Bash result with the files it changed: the mod's rows, then the engine's block of those files.
    // shortcut: the emptied output may draw a row of its own ("(No output)"); drop `diff` for the engine's whole drawing.
    const output = e.props.output as Record<string, unknown> | undefined
    const diff = typeof own === 'string' && e.props.tool === 'Bash' && output?.bashEditDiff ? output : undefined
    // The text right of the four tree columns.
    const nest = underLine.has(nestKey(e.component, e.requestId, e.props.tool_use_id)) ? NEST : 0
    const rows = typeof own === 'string' ? resultRows(own, e.viewport.columns - 5 - nest, sent !== undefined || e.props.isExpanded ? Infinity : undefined, diff !== undefined) : []
    const scope = `tool-${e.props.tool_use_id}`
    const c = chatColors(layout, toolItem(e.props.tool))
    // With its call scrolled away, the fold control stays on the top row (under the pinned prompt).
    const at = e.props.onScreen
    const pinned = fold && at != null && at.first > 0 && at.last - at.first > 1 && (
      <Box position="absolute" top={at.first + 1} left={0}>
        <Button key={`unpin-${e.requestId}`} plain onPress={() => void toggle($, e.props.tool_use_id)}>
          <Text inverse>{` ▲ fold ${e.props.tool} `}</Text>
        </Button>
      </Box>
    )
    const engine = own == null ? await next(e) : diff && (await next({ ...e, props: { ...e.props, output: { ...diff, stdout: '', stderr: '' } } }))
    // Easel draws its chart at its box's width (the engine refuses a changed viewport): with Prose
    // width set, the box ends where a reply's prose ends, so the chart's rows stay whole.
    const prose = e.props.tool === 'mcp__easel__chart' ? (await liveSettings($).catch(() => undefined))?.maxProseWidth : undefined
    const chart = typeof prose === 'number' && prose >= 40 && REPLY_INDENT + prose < e.viewport.columns - nest ? REPLY_INDENT + prose : undefined
    // The level-2 glyph of an engine-drawn row 0 goes over its ⎿; the mod's rows carry their own.
    const corner = own != null ? '' : (at?.of ?? 1) > 1 ? '┬' : '─'
    return (
      <Box flexDirection="column" {...(engine ? {} : FULL)}>
        {own == null && branch(t, at, 1, 2)}
        {diff && branch(t, at, rows.length, 2)}
        {rows.map((row, i) => (
          <Box key={`row-${e.requestId}-${i}`} flexDirection="row" backgroundColor={fadedBackground(c, fade)} hover={rowLit(scope, c)}>
            <Text color={ink(LINE)}>{isOn('layout.timeline') ? glyph(`  ${row[0]}`) : '  '}</Text>
            <Text {...greyDim(c, fade)} hover={textLit(scope, c, fade, c.text ?? 'inactive')} wrap="truncate-end">
              {row.slice(1)}
            </Text>
          </Box>
        ))}
        {chart === undefined ? engine : (
          <Box width={chart} flexDirection="column">
            {engine}
          </Box>
        )}
        {diff && isOn('layout.timeline') && rowShown(at, rows.length) && (
          <Box position="absolute" top={rows.length} left={2}>
            <Text color={ink(LINE)}>{glyph('├')}</Text>
          </Box>
        )}
        {!last && line(t, at, 1, undefined, 0, sent === undefined ? GUTTER : DOTTED)}
        {isOn('layout.timeline') && rowShown(at, 0) && (
          <Box position="absolute" top={0} left={0}>
            <Text color={ink(LINE)}>{glyph((last ? '└─' : '├─') + corner)}</Text>
          </Box>
        )}
        {pinned}
      </Box>
    )
  })

  // A group draws its own line, one button from the arrow to the end, and opens to the
  // engine's drawing of the calls and the thinking between them.
  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    await readLayout($)
    // The recency fade: its `fade` bump (the current turn moved, not every read) redraws this row,
    // head included (a closed group draws it before the items' read below).
    const fadeOn = isOn('layout.recencyFade')
    if (fadeOn && onScreen(e)) await read($, { ...REDRAW, id: 'fade' })
    const fade = rowFade(e.requestId, e.props.calls.flatMap(call => (call.tool_use_id ? [`tool:${call.tool_use_id}`] : [])), fadeOn)
    const t = $.ui.resolve(e)
    const { Box, Button, Text } = t
    const key: Key = { tool: e.props.calls[0]?.tool_use_id, part: 1 }
    track($, `${e.component}:${e.requestId}`, e.viewport, key, e.props.onScreen)
    const at = e.props.onScreen
    const corners = await imageCorners($, t, rowKey(e.requestId), at)
    // Use the engine's closed group when easel needs to add a chart under it.
    if (!isOn('layout.fold') || (!e.props.isExpanded && e.props.calls.some(call => call.tool_use_id !== undefined && autoChartedCalls.has(call.tool_use_id))))
      return tight(t, at, await next(e), 0, corners)
    // The group's own fold in $.state: the write draws this row alone.
    const open = (await read($, { ...OPEN, id: e.requestId })) === true
    const press = () => void toggle($, e.requestId)
    const tools = chatColors(layout, 'tools')
    const headHover = lit(`group-${e.requestId}`, tools)
    // A closed group still shows its failures: folded away, a failed call would read as a success.
    // Make errors visible Off (layout.compactKeep): only the head's count, the rows stay inside.
    const failed = failedNote(e.props.calls)
    const width = e.viewport.columns - GROUP_INSET - (underLine.has(nestKey(e.component, e.requestId)) ? NEST : 0)
    // One row: the label grows while the group runs, and a second row would shift the chat.
    const head = (
      <Button key={`group-${e.requestId}`} plain onPress={press} hover={headHover}>
        <Text wrap="truncate-end">
          <Text color={ink(DOT)}>{glyph(open ? '▼ ' : '► ')}</Text>
          <Text {...greyDim(tools, fade)} hover={textLit(`group-${e.requestId}`, tools, fade, tools.text ?? 'inactive')}>{groupLabel(e.props.calls)}</Text>
          {!open && failed !== '' && <Text color={ink('red')}>{failed}</Text>}
        </Text>
      </Button>
    )
    if (!open)
      return (
        <Box flexDirection="column" {...FULL} backgroundColor={fadedBackground(tools, fade)}>
          {head}
          {failed !== '' &&
            isOn('layout.compactKeep') &&
            failedRows(e.props.calls, width).map((row, i) => (
              <Text key={`failed-${e.requestId}-${i}`} color="red" wrap="truncate-end">
                {`  ${row}`}
              </Text>
            ))}
          {corners}
        </Box>
      )
    // Scrolled away, the head stays on the top row (under the pinned prompt) as the fold control.
    const pinned = at != null && !rowShown(at, 0) && at.last - at.first > 1 && (
      <Box position="absolute" top={at.first + 1} left={0}>
        <Button key={`unpin-${e.requestId}`} plain onPress={press}>
          <Text inverse>{` ▲ fold ${groupLabel(e.props.calls)} `}</Text>
        </Button>
      </Box>
    )
    // A group with calls is drawn here, row by row, from the messages, while it runs too: the
    // engine's drawing breaks the second line on each result's ⎿ row.
    const calls = e.props.calls.map(call => ({ id: call.tool_use_id!, tool: call.tool, input: call.input, isErrored: call.isErrored === true }))
    const ids = e.props.calls.flatMap(call => (call.tool_use_id ? [call.tool_use_id] : []))
    const whole = ids.length > 0 && ids.length === e.props.calls.length
    // The api read, and each call's fold, read while drawing: their writes draw this row alone.
    if (onScreen(e)) await read($, { ...REDRAW, id: 'api' })
    const openById = new Map(await Promise.all(ids.map(async id => [id, (await read($, { ...OPEN, id })) === true] as const)))
    let items = whole ? groupItems(apiLast, calls, e.props.isActive) : undefined
    // A running group falls back to its calls; an inactive one keeps the engine's results.
    if (items === undefined && whole && e.props.isActive)
      items = e.props.calls.map(call => ({
        kind: 'call' as const,
        id: call.tool_use_id!,
        tool: call.tool,
        input: (typeof call.input === 'object' && call.input !== null ? call.input : {}) as Record<string, unknown>,
        result: undefined,
        isError: call.isErrored === true,
      }))
    // A read that misses a result, or a group still running: the timer reads again.
    if (ids.length > 0 && (items === undefined || e.props.isActive || items.some(item => item.kind === 'call' && item.result === undefined))) wantApi()
    if (items) {
      const rows = groupRows(items, id => openById.get(id) ?? false, width)
      const toolOf = new Map(items.flatMap(item => (item.kind === 'call' ? [[item.id, item.tool] as const] : [])))
      const colorsOf = (row: Row) => chatColors(layout, row.kind === 'thinking' ? 'thinking' : toolItem(toolOf.get(row.id ?? '') ?? ''))
      return (
        <Box flexDirection="column" {...FULL} backgroundColor={fadedBackground(tools, fade)}>
          {head}
          {rows.map((row, i) => groupRow(t, row, e.requestId, i, () => void toggle($, row.id!), colorsOf(row), fade))}
          {line(t, at, 1)}
          {pinned}
          {corners}
        </Box>
      )
    }
    // The head goes over the engine's blank first row, drawn last: what is drawn last at a cell
    // takes its clicks, and the engine's row drawn over the head kept the group from folding.
    const top =
      at == null || rowShown(at, 0) ? (
        <Box position="absolute" top={0} left={0}>
          {head}
        </Box>
      ) : (
        pinned
      )
    // The calls and the thinking sit 2 columns in, on a second line drawn under them that ends
    // with └ on the last row: the engine's ● and ∴ of each item stay on top as its dots. A
    // thinking-only group (no calls) is always drawn here; its body lights with its head.
    return (
      <Box flexDirection="column">
        {branch(t, at, 1, 2)}
        <Box marginLeft={2} hover={e.props.calls.length === 0 && headHover ? { scope: headHover.scope, backgroundColor: HOVER } : undefined}>
          {await next({ ...e, props: { ...e.props, isExpanded: true } })}
        </Box>
        {line(t, at, 1)}
        {top}
        {corners}
      </Box>
    )
  })

  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    track($, `${e.component}:${e.requestId}`, e.viewport, { part: 3 }, e.props.onScreen)
    await readLayout($)
    // Read while drawing: a recorded or loaded turn's bump redraws this row alone.
    if (onScreen(e)) await read($, { ...REDRAW, id: 'turns' })
    const fadeOn = isOn('layout.recencyFade')
    if (fadeOn && onScreen(e)) await read($, { ...REDRAW, id: 'fade' })
    // The turn's end row Off: Claude Code draws its own row, with no metrics line.
    if (!isOn('layout.turnEndRow')) return next(e)
    const t = $.ui.resolve(e)
    const { Box, Text } = t
    // One blank row above the turn's end, the timeline through it: the engine's own blank top
    // row, or a padding row over the mod's text. No width on this Box: the engine refuses its
    // node under a Box with a width.
    const gap = (body: RenderNode, top: number) => (
      <Box flexDirection="column" paddingTop={top}>
        {body}
        {line(t, e.props.onScreen, 0, { rows: 1 })}
      </Box>
    )
    // Only the numbers recorded at this row's own turn: an older turn's row (a resumed session) has none.
    // The row knows no time: of two turns of its duration, the last to end.
    const turn = findTurn(turnFacts, e.props.durationMs)
    if (turn === undefined && ending && !durationReads.asked.has(e.props.durationMs)) early.add(e.props.durationMs)
    if (turn === undefined && (recording.has(e.props.durationMs) || early.has(e.props.durationMs)) && !e.props.isExpanded && e.props.waitingFor === undefined) {
      return gap(
        <Box flexDirection="column" {...FULL}>
          <Text dimColor>✻ …</Text>
        </Box>,
        1,
      )
    }
    if (turn === undefined) {
      // Once a key: a woken turn's row may be found in the transcript; till then, and on any error, the engine's row.
      if (!durationReads.asked.has(e.props.durationMs)) {
        durationReads.asked.add(e.props.durationMs)
        const durationMs = e.props.durationMs
        void wokenTurnRead($, durationMs).catch(err => {
          // A failed read clears its mark: the next row of this duration reads again.
          durationReads.asked.delete(durationMs)
          logError($, `deck: the woken turn's metrics line: ${err}`)
        })
      }
      return gap(await next(e), 0)
    }
    const metrics = metricsText(turn.facts, layout)
    // The line's fade (layout.recencyFade); level 0 draws today's dim. A turn that ended after this
    // process's first send fades by the sends since its end, as a live row (a woken turn's line stays
    // with its prompt's); an older one by its N against the newest recorded, a completed turn as the
    // rows' fadeRefTurn is while a turn runs, never brighter than its sends say.
    const sent = sendFade(turn.endedAt)
    const fade = !fadeOn ? 0 : sends.length > 0 && turn.endedAt >= sends[0]!.at ? sent : (Math.max(sent, fadeOf(turn.facts.turn === undefined ? undefined : turn.facts.turn - 1, topTurnNo - 1, true, false)) as Fade)
    // ctrl+o, or a row that waits on background work: the engine's row, the line under it.
    if (e.props.isExpanded || e.props.waitingFor !== undefined) {
      return gap(
        <Box flexDirection="column">
          {await next(e)}
          <Text {...greyDim({}, fade)} wrap="truncate-end">{metrics}</Text>
        </Box>,
        0,
      )
    }
    // Else the row is the mod's own text: a box laid over the engine's row blanked its text.
    // shortcut: the engine's budget text and hidden-messages count are not props, so this row
    // drops them; draw the engine's row when a session uses a token budget or /focus.
    const own = `✻ ${e.props.word} for ${durationText(e.props.durationMs)} · ${clockText(turn.endedAt, Date.now(), hour24)}`
    return gap(
      <Box flexDirection="column" {...FULL}>
        <Text {...greyDim({}, fade)} wrap="truncate-end">{durationShown ? `${own} ········ ${metrics}` : `✻ ${metrics}`}</Text>
      </Box>,
      1,
    )
  })

  // Sites the mod leaves as they are still say where the viewport stands.
  // A command's output row: └─ over the engine's ⎿, so its stroke ends at mid-height.
  on('ui.render', { component: 'CommandOutput' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    track($, `${e.component}:${e.requestId}`, e.viewport, { part: 3 }, e.props.onScreen)
    await readLayout($)
    if (!isOn('layout.timeline')) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {await next(e)}
        {rowShown(e.props.onScreen, OUTPUT_ROW) && (
          <Box position="absolute" top={OUTPUT_ROW} left={2}>
            <Text color={ink(LINE)}>{glyph('└─')}</Text>
          </Box>
        )}
      </Box>
    )
  })

  // The person's prompt: a box bubbleInsets() columns in from each side, on the theme's prompt
  // background, with no ❯, and a blank row above and below.
  // Notifications and other parties' messages keep the engine's row.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    track($, `${e.component}:${e.requestId}`, e.viewport, { text: e.props.text, part: 0 }, e.props.onScreen)
    await readLayout($)
    // The recency fade: its `fade` bump (the current turn moved, not every read) redraws this row.
    const fadeOn = isOn('layout.recencyFade')
    if (fadeOn && onScreen(e)) await read($, { ...REDRAW, id: 'fade' })
    // Read while drawing: the time reader's bump redraws this row alone.
    if (onScreen(e)) await read($, { ...REDRAW, id: 'times' })
    // The image rows feed promptSites below even when no corners draw (stamp row, ctrl+o).
    if (onScreen(e)) await read($, { ...REDRAW, id: 'images' })
    const t = $.ui.resolve(e)
    const { Box, Button, Text } = t
    // An image prompt's row entering or leaving the screen redraws the row under its images.
    const mine = promptKey(e.props.text)
    if (isOn('layout.imageLinks') && [...images.rows.values()].some(rows => rows.prompt === mine)) {
      const before = promptOnScreen(mine)
      keep(promptSites, `${e.requestId}\n${mine}`, e.props.onScreen != null, MEMO_CAP)
      // Kept: a render may not write $.state, and the tick's `images` bump would leave the corners on the wrong row for up to 1 s.
      if (promptOnScreen(mine) !== before) bump($, 'images')
    }
    // The compact view draws every row in ctrl+o, which only the person's prompt says (no prop on a reply).
    if (e.props.origin.kind === 'composer' && e.props.isExpanded !== expandedView) {
      expandedView = e.props.isExpanded
      // Kept: a render may not write $.state, and the tick's `api` bump would draw the old view for up to 1 s after the key.
      if (folds()) {
        offRows.clear()
        bump($, 'api')
      }
    }
    // ctrl+o (isExpanded) draws rows the prompt view hides, and a stamp row sits over a prompt: none there.
    const corners = stamped || e.props.isExpanded ? undefined : await imageCorners($, t, rowKey(e.requestId), e.props.onScreen)
    // A notification or another party's message keeps the engine's row; its blank top row carries
    // the line on from the row above (a turn's end included).
    if (e.props.origin.kind !== 'composer') {
      return (
        <Box flexDirection="column">
          {await next(e)}
          {line(t, e.props.onScreen, 0, { rows: 1 })}
          {corners}
        </Box>
      )
    }
    // The clean copy maps a mouse selection back to the prompt's own text by this row's requestId.
    noteSource(e.requestId, stripControl(e.props.text))
    // The sent time, dim, at the right end of the box's first row: the cut leaves those columns free.
    const at = isOn('layout.times') ? messageTime($, e.requestId, e.props.text) : undefined
    const time = at === undefined ? undefined : clockText(at, Date.now(), hour24)
    const bubble = bubbleInsets(e.viewport.columns)
    const c = chatColors(layout, 'user')
    // The prompt's fade (layout.recencyFade): its turn is the one its text opened.
    const ids = [`prompt:${e.props.text.trim()}`]
    noteSeen(e.requestId, e.props.text.trim())
    const fade = rowFade(e.requestId, ids, fadeOn)
    // The fade divider: a row over the oldest bright prompt, clipped at the row's right edge.
    // shortcut: estimateRows (scroll tracking) counts no divider row, one row short above one prompt; count it if prompt jumps drift.
    const divider = dividerOf(fadeOn && oldestBright(e.requestId, ids), layout['layout.fadeDivider'], layout['layout.ascii'] === true)
    // The box's first row, where the time sits.
    const top = divider === undefined ? 1 : 2
    // Normal Background cells need Theme by deck; a set Background faded draws directly, with the usual hover.
    const faded = fade !== 0 && c.backgroundFaded !== undefined
    const lift = hovers() && (faded || (layout['colors.enabled'] === true && c.backgroundHover !== undefined)) ? { scope: `user-${e.requestId}`, backgroundColor: c.backgroundHover ?? HOVER } : undefined
    // Spacing Off: the engine's blank row above the prompt, none under it. With the copy icon On
    // the row is a hover scope (a `key`), so the 📋 in its column of 2 left of the bubble — outside
    // it, the bubble's padding 2 columns then — reveals on the bubble's first row while the pointer
    // is anywhere over the block, Hover Off included: a pure-hover reveal runs no hook. The icon
    // names no `scope`: a scope would tie it to the lift's group, which draws only while Hover and
    // Theme by deck are On. The bubble keeps its left edge, so its text starts where a code box's
    // does with Code block space "prompt".
    const copy = isOn('layout.copyIcon')
    // bubbleInsets gives 2 columns or more from 6 columns up; below that the icon's column pushes the bubble right.
    const margin = copy ? Math.max(0, bubble.left - 2) : bubble.left
    const pad = copy ? 2 : 1
    const fill = (fade === 0 ? undefined : c.backgroundFaded) ?? ink('userMessageBackground')
    const lit = lift ?? (hovers() ? { scope: `user-${e.requestId}` } : undefined)
    const tone = { color: dimToken(fade, c) ?? (c.text ?? 'text'), hover: textLit(`user-${e.requestId}`, c, fade, c.text ?? 'text') }
    const text = stripControl(e.props.text)
    // With the select set each line is a row of its text and a filler no selection takes, so a drag
    // lights each line to its end, as an editor does.
    const cite = isOn('layout.citeLinks') ? citeContext($, e.requestId, e.props.text, false) : undefined
    const cited = cite && citeLines(text, cite.test)
    const lineWidth = e.viewport.columns - bubble.left - bubble.right - pad - 1
    const promptLine = (one: string, n: number) => {
      const runs = cited?.[n]
      return runs && cite ? citeLine(t, { ...cite, runs, drawRun: r => r.text, tone, scope: `cite-${e.requestId}-${n}`, lineWidth }) : <Text {...tone}>{one === '' ? ' ' : one}</Text>
    }
    const said = selectBoxes ? (
      text.split('\n').map((one, n) => (
        <Box key={`line-${n}`} flexDirection="row">
          {promptLine(one, n)}
          <Box flexGrow={1} {...NO_SELECT} />
        </Box>
      ))
    ) : cited?.some(Boolean) ? <Box flexDirection="column">{text.split('\n').map(promptLine)}</Box> : (
      <Text {...tone}>{text}</Text>
    )
    const icon = copy && (
      <Box width={2} flexShrink={0} {...(selectBoxes ? { ...NO_SELECT, ...SELECT_BLOCK } : {})}>
        <Box position="absolute" top={0} left={0} width={2} display="none" hover={{ display: 'flex' }}>
          <Button key={`copy-${e.requestId}`} plain onPress={press => void copyBlock($, text, press)}>
            <Text dimColor>{glyph('📋')}</Text>
          </Button>
        </Box>
      </Box>
    )
    return (
      <Box flexDirection="column" {...(copy ? { key: `user-${e.requestId}` } : {})} {...FULL} paddingTop={1} paddingBottom={isOn('layout.spacing') ? 1 : 0}>
        {divider !== undefined && (
          <Text color={dimToken(2)} wrap="truncate">
            {divider.repeat(e.viewport.columns)}
          </Text>
        )}
        {selectBoxes ? (
          // The same columns, the side margins and the padding columns as Boxes no selection takes;
          // the icon's column drags nothing (selectBlock) and a press on the padding starts at the
          // text's first column (selectGrab).
          <Box flexDirection="row">
            {margin > 0 && <Box width={margin} flexShrink={0} {...NO_SELECT} />}
            {icon}
            <Box flexGrow={1} flexShrink={1} backgroundColor={fill} hover={lit}>
              <Box width={pad} flexShrink={0} {...NO_SELECT} />
              <Box flexDirection="column" flexGrow={1} flexShrink={1} {...SELECT_CLAMP} {...SELECT_GRAB}>
                {said}
              </Box>
              <Box width={1} flexShrink={0} {...NO_SELECT} />
            </Box>
            {bubble.right > 0 && <Box width={bubble.right} flexShrink={0} {...NO_SELECT} />}
          </Box>
        ) : copy ? (
          <Box flexDirection="row" marginLeft={margin} marginRight={bubble.right}>
            {icon}
            <Box flexGrow={1} flexShrink={1} paddingLeft={pad} paddingRight={1} backgroundColor={fill} hover={lit}>
              {said}
            </Box>
          </Box>
        ) : (
          <Box marginLeft={bubble.left} marginRight={bubble.right} paddingX={1} backgroundColor={fill} hover={lit}>
            {said}
          </Box>
        )}
        {time !== undefined && (
          <Box position="absolute" top={top} right={1} width={time.length} {...(selectBoxes ? NO_SELECT : {})}>
            <Text dimColor>{time}</Text>
          </Box>
        )}
        {corners}
      </Box>
    )
  })

  // The hint's isWorking is the turn's run, for the compact view's live line.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    // The switches first: noteWorking asks for a read in compact only.
    await readLayout($)
    noteWorking($, e.props.isWorking)
    // A new session draws no chat row before the first prompt, so this line asks for the Stop line too.
    if (e.surface === 'terminal' && e.viewport?.isFullscreen) {
      fullscreen = true
      if (!stopLineStarted) stopLineWanted = true
    }
    return next(e)
  })

  on('ui.render', { component: 'InfoNotice' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return next(e)
    track($, `${e.component}:${e.requestId}`, e.viewport, { part: 3 }, e.props.onScreen)
    return next(e)
  })
}
