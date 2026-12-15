// The economy row "Haiku context cap": Haiku bills a request over 100K input tokens at a higher rate, so a
// Haiku subagent whose last request (step-usage.ts) reached the cap gets 1 note on its next tool result: report
// now if it can answer, else continue and say so. The call runs: the subagent decides, since only it knows
// how much of the task is left. 0 turns the cap off; a throw lets the call run with no note.
import { atom, read } from 'claude-code'
import type { On } from 'claude-code'

import { DEFAULT_CONFIG } from './config'
import { logAction } from './economy'
import { logError } from './health-log'
import { familyOf } from './pin'
import { stepTotals } from './step-usage'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

/** The note at the cap, with the subagent's context size. */
export function capNote(tokens: number): string {
  return `deck Haiku context cap: your context is at ${tokens} tokens. Above 100K tokens, each request costs 5 times as much. If you can answer the brief with what you have, report now. If the task needs more reads, continue, and say in your report that you passed the cap.`
}

// The subagents noted once: the log keeps 1 line per subagent, and later calls run with no note.
const noted = new Set<string>()

/** The cap's tool.call hook, on subagents' calls only. */
export function registerHaikuCap(on: On): void {
  // spend-guard.ts holds the plugin's one unmatched tool.call: this one matches subagents' calls only.
  on('tool.call', { agentId: /./ }, async ($, e, next) => {
    const cap = (await read($, CONFIG)).values['economy.haikuCap']
    const id = e.agentId
    if (id === undefined || typeof cap !== 'number' || !(cap > 0)) return next(e)
    if (noted.has(id)) return next(e)
    const t = stepTotals(id)
    if (t === undefined || familyOf(t.model) !== 'haiku' || t.context < cap) return next(e)
    const r = await next(e)
    // A call another hook refused carries no note: the next call that runs gets it.
    if (r.deny !== undefined) return r
    noted.add(id)
    void logAction($, { agent: id, feature: 'haikuCap', tool: e.tool, before_chars: 0, after_chars: 0, tokens: t.context })
    return { ...r, context: [...(r.context ?? []), capNote(t.context)] }
  }).catch(($, e, next) => {
    logError($, `deck: the Haiku cap: ${next.error.kind} ${next.error.message ?? ''}`)
    return next(e)
  })
}
