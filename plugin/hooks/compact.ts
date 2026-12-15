// The compact chat view (layout.chatView "compact"): per turn the person's prompt, one "Ran N
// steps" line and the turn's last text. This file reads the turns from the api messages: what
// each turn folds into its line, which item draws the line, and which text is the reply.
import type { ApiBlock, ApiMessage } from './group'

/** A turn as the compact view folds it; its items are named `tool:<tool_use_id>` or `text:<trimmed text>`. */
export type CompactTurn = {
  /** The first folded item, which draws the line; undefined when nothing folds or the turn draws no line (no tool call in a finished turn). */
  holder?: string
  /** The turn's tool calls: each call of a group counts one. */
  steps: number
  /** The newest call's tool, one word ("Bash"; an MCP call's server, "gitea"), '' with none. */
  label: string
  /** The reply, the turn's last text; undefined while the turn runs. */
  reply?: string
  /** Every item the line folds: the calls, and the texts but the reply; a turn with no line folds none of them, it only names them. */
  folded: Set<string>
  /** The calls the compact keep draws under the line, out of the count: failures (keep On) and questions (questions On). */
  kept: Set<string>
  /** Every item of the turn in order, the reply included. */
  items: readonly string[]
}

/**
 * Whether `message` opens a turn, after `count` turns: a user message without a tool result, or a
 * first assistant message. A `system` message (a mid-conversation reminder) opens none, nor a
 * user message of companion reminders only.
 */
function opens(message: ApiMessage, count: number): boolean {
  if (message.role === 'user') return !message.content.some(block => block.type === 'tool_result') && !(message.content.length > 0 && message.content.every(companion))
  return message.role === 'assistant' && count === 0
}

/** Whether a block is the reminder Claude Code sends before a sub-agent's notice, naming the agent's tools. */
function companion(block: ApiBlock): boolean {
  return block.type === 'text' && /^\s*<system-reminder>\s*<tools-used-before-summary>/.test(block.text ?? '')
}

// How a user message starts when Claude Code sends it on its own, with no person's input: a
// background task's end, another session's or the coordinator's message, a stop hook's block (the
// api read's "Stop hook blocking error from command", the transcript's "Stop hook feedback:").
const WAKE_STARTS: readonly string[] = ['<task-notification>', '[SYSTEM NOTIFICATION', 'Another Claude session sent a message', 'The coordinator sent a message', 'Stop hook feedback:', 'Stop hook blocking error from command']

/** The id turnIndexes lists the woken turns under (a turn such a message opens): no row draws it. */
export const WAKE_ID = 'wake:'

// Claude Code's own tags in a user message: its reminders, and a local command (/cd, /model) with its output.
const HARNESS_TAGS = /<(system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*?<\/\1>/g
// How a /cd's new folder CLAUDE.md starts: Claude Code appends it after the reminder's end tag.
const CLAUDE_MD_START = 'Codebase and user instructions are shown below'

/**
 * Whether a user message holds only Claude Code's tags, no person's words: after a compaction, the
 * files read again and the hook output; a local command's run (with a /cd's CLAUDE.md). A command
 * that sends a prompt (a skill) keeps its prompt's words.
 */
function remindersOnly(message: ApiMessage): boolean {
  return message.content.length > 0 && message.content.every(block => {
    const rest = (block.text ?? '').replace(HARNESS_TAGS, '').trim()
    return block.type === 'text' && (rest.startsWith(CLAUDE_MD_START) || (rest === '' && /^\s*</.test(block.text ?? '')))
  })
}

// How the api read's first prompt starts after a compaction: Claude Code's summary.
const SUMMARY_START = 'prompt:This session is being continued from a previous conversation'

/** Whether a user message is one Claude Code sent on its own (WAKE_STARTS), by its first text but a companion. */
function woken(message: ApiMessage): boolean {
  // The api read wraps a background task's notice in a <system-reminder> tag: the start is inside it.
  const first = (message.content.find(block => block.type === 'text' && block.text?.trim() && !companion(block))?.text ?? '').replace(/^\s*<system-reminder>/, '').trimStart()
  return WAKE_STARTS.some(start => first.startsWith(start))
}

/** The number of turns in the api messages, as compactTurns opens them. */
export function turnCount(api: readonly ApiMessage[]): number {
  return api.reduce((count, message) => (opens(message, count) ? count + 1 : count), 0)
}

/**
 * The api messages' turns, oldest first: a user message without a tool result opens one (as
 * followsPrompt reads it). With `live`, the last turn still runs: each of its texts folds (a text
 * is the reply only once the turn ended), and its line shows before its first call. With `keep`,
 * an errored call stays out of the count and the line, and with `questions` an AskUserQuestion
 * does: each draws its rows under it (it stays named, so its rows still know their turn).
 */
export function compactTurns(api: readonly ApiMessage[], live: boolean, keep = false, questions = false): CompactTurn[] {
  // The calls whose result came back an error, found across the messages before the walk.
  const errored = new Set<string>()
  if (keep) {
    for (const message of api) {
      for (const block of message.content) {
        if (block.type === 'tool_result' && block.is_error === true && block.tool_use_id !== undefined) errored.add(block.tool_use_id)
      }
    }
  }
  const turns: { items: string[]; steps: number; label: string; kept: Set<string> }[] = []
  for (const message of api) {
    if (opens(message, turns.length)) turns.push({ items: [], steps: 0, label: '', kept: new Set() })
    if (message.role !== 'assistant') continue
    const turn = turns.at(-1)!
    for (const block of message.content) {
      if (block.type === 'tool_use' && block.id !== undefined) {
        const id = `tool:${block.id}`
        const name = block.name ?? ''
        if (errored.has(block.id) || (questions && name === 'AskUserQuestion')) {
          turn.items.push(id)
          turn.kept.add(id)
          continue
        }
        turn.items.push(id)
        turn.steps++
        turn.label = name.startsWith('mcp__') ? name.split('__')[1]! : name
      } else if (block.type === 'text' && block.text?.trim()) {
        turn.items.push(`text:${block.text.trim()}`)
      }
    }
  }
  const shaped = turns.map(({ items, steps, label, kept }, i) => {
    const runs = live && i === turns.length - 1
    const last = runs ? -1 : items.findLastIndex(id => id.startsWith('text:'))
    // A finished turn with no call draws no line, but still names its texts: a row the lookup
    // lacks while a newer turn runs would fold into that turn's line.
    return { all: items, items: items.filter((_, j) => j !== last), steps, label, kept, reply: last < 0 ? undefined : items[last]!.slice(5), line: steps > 0 || (runs && kept.size === 0) }
  })
  // A row names a text by its words only: one that is a finished turn's reply reads as that reply
  // (turnsById), so no turn's line may hang on it.
  const replies = new Set(shaped.flatMap(turn => (turn.reply === undefined ? [] : [`text:${turn.reply}`])))
  return shaped.map(({ all, items, steps, label, kept, reply, line }) => ({
    holder: line ? items.find(id => !replies.has(id)) : undefined,
    steps,
    label,
    reply,
    kept,
    folded: new Set(items),
    items: all,
  }))
}

/**
 * Each row id's turns, oldest 0, one entry each time the api messages hold it, in their order: a
 * call (`tool:<id>`), an assistant text (`text:<words>`), a prompt's text (`prompt:<words>`).
 * Repeated words bind by position: the n-th row drawn with them takes the n-th entry (rowFade).
 * The recency fade reads a row's turn here; a row this lacks fades as unknown. WAKE_ID lists the
 * woken turns but a first one, and the turns of reminders alone (after a compaction's kept message):
 * the fade counts each as its prompt's turn (promptTurn).
 */
export function turnIndexes(api: readonly ApiMessage[]): Map<string, number[]> {
  const no = new Map<string, number[]>()
  const add = (id: string, turn: number) => {
    const turns = no.get(id)
    if (turns === undefined) no.set(id, [turn])
    else turns.push(turn)
  }
  let count = 0
  for (const message of api) {
    if (opens(message, count)) {
      count++
      // A read's first turn has no prompt turn before it in the read: it lists none.
      if (count > 1 && message.role === 'user' && (woken(message) || remindersOnly(message))) add(WAKE_ID, count - 1)
    }
    if (count === 0 || message.role === 'system') continue
    const assistant = message.role === 'assistant'
    for (const block of message.content) {
      if (assistant && block.type === 'tool_use' && block.id !== undefined) add(`tool:${block.id}`, count - 1)
      else if (block.type === 'text' && block.text?.trim()) add(`${assistant ? 'text' : 'prompt'}:${block.text.trim()}`, count - 1)
    }
  }
  return no
}

/** The rows' turns in the session's count: `no` as turnIndexes gives them, `base` the newest read's first turn in that count, `count` its turns. */
export type TurnIndex = { no: Map<string, number[]>; base: number; count: number }
export const NO_TURNS: TurnIndex = { no: new Map(), base: 0, count: 0 }

/**
 * A new read's turn indexes (`fresh`, of `count` turns) moved into the session's count and laid
 * over `kept`, so a row once bound keeps its turn after a compaction took it out of the api
 * messages. A call both hold places the read (a rewind keeps the earlier ones); with none, a read
 * whose first turn the kept rows do not know, or that newly opens with the summary, follows a
 * compaction: that turn, the summary's, continues the last kept one. For an id the read holds, its
 * gone turns' entries stay first.
 */
export function liftIndexes(kept: TurnIndex, fresh: ReadonlyMap<string, readonly number[]>, count: number): TurnIndex {
  const shared = [...fresh].find(([id]) => id.startsWith('tool:') && kept.no.has(id))
  // A read that newly opens with the summary follows a compaction, whatever else its first turn
  // shares with the kept rows: the message the compaction kept, a reminder said before.
  const compacted = [...fresh.keys()].some(id => id.startsWith(SUMMARY_START) && !kept.no.has(id))
  const known = kept.count === 0 || (!compacted && [...fresh].some(([id, turns]) => turns[0] === 0 && kept.no.has(id)))
  const base = shared !== undefined ? kept.no.get(shared[0])![0]! - shared[1][0]! : known ? kept.base : kept.base + kept.count - 1
  const no = new Map(kept.no)
  // The read also says which of its turns woke (a reminders turn the next prompt joins wakes no
  // more), but its first: that one keeps its kept mark, as the summary's turn continues a kept one.
  const ids = new Map(fresh).set(WAKE_ID, fresh.get(WAKE_ID) ?? [])
  for (const [id, turns] of ids) no.set(id, [...(kept.no.get(id) ?? []).filter(turn => turn < base || (id === WAKE_ID && turn === base)), ...turns.map(turn => turn + base)])
  return { no, base, count }
}

/**
 * Each folded item's and each reply's turn. A text in several turns names its newest, but a
 * reply wins over folded words: the same words in a newer turn never hide an older reply.
 */
export function turnsById(turns: readonly CompactTurn[]): Map<string, CompactTurn> {
  const byId = new Map<string, CompactTurn>()
  for (const turn of turns) for (const id of turn.folded) byId.set(id, turn)
  for (const turn of turns) if (turn.reply !== undefined) byId.set(`text:${turn.reply}`, turn)
  return byId
}

/**
 * The lookup after a new read: the new read's (`fresh`), and each `kept` id it lacks, so the rows of
 * turns a compaction took out of the api messages still find their turn. The new read wins a shared
 * id, but as in turnsById a reply wins over folded words: the reply of a kept turn that is gone
 * from the new read (none of its calls in it) stays over the same words a newer turn folds.
 */
export function keepTurns(kept: Map<string, CompactTurn>, fresh: Map<string, CompactTurn>): Map<string, CompactTurn> {
  const byId = new Map(fresh)
  // A gone turn is told by its calls. A turn with no call counts as gone, which is safe: while the
  // new read holds it, turnsById maps its reply to it, so `now.reply` equals that reply.
  const gone = (turn: CompactTurn) => ![...turn.folded].some(id => id.startsWith('tool:') && fresh.has(id))
  for (const [id, turn] of kept) {
    const now = byId.get(id)
    if (now === undefined || (turn.reply !== undefined && id === `text:${turn.reply}` && id !== `text:${now.reply}` && gone(turn))) byId.set(id, turn)
  }
  return byId
}

/** The line's text: "Ran 3 steps", or while the turn runs "Running… 3 steps · Bash". */
export function lineText(steps: number, label: string, running: boolean): string {
  const count = `${steps} ${steps === 1 ? 'step' : 'steps'}`
  if (!running) return `Ran ${count}`
  return steps === 0 ? 'Running…' : `Running… ${count}${label === '' ? '' : ` · ${label}`}`
}

/** The line's fold member in $.state: a call's own id, a text's by a short hash of it. */
export function foldId(holder: string): string {
  if (!holder.startsWith('text:')) return `chat:${holder}`
  // FNV-1a over the UTF-16 units: a text of any length gets a short, stable member id.
  let hash = 0x811c9dc5
  for (let i = 5; i < holder.length; i++) hash = Math.imul(hash ^ holder.charCodeAt(i), 0x01000193)
  return `chat:text:${(hash >>> 0).toString(36)}`
}
