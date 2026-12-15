// Each subagent's model requests, summed from turn.step: $.session.usage() reads main's context alone, and
// a subagent's request size shows only on its turn.step response. The Haiku cap reads `context`.
import type { On, TurnUsage } from 'claude-code'

import { logError } from './health-log'

export type StepTotals = { model: string; calls: number; read: number; write: number; input: number; output: number; context: number }

const totals = new Map<string, StepTotals>()

/** Agent `agentId`'s requests so far: the model that last answered, the summed tokens, and `context`, the last request's input + cache read + cache write. */
export function stepTotals(agentId: string): StepTotals | undefined {
  return totals.get(agentId)
}

/** Adds one response's `usage` to agent `agentId`'s totals. */
function note(agentId: string, usage: TurnUsage): void {
  const t = totals.get(agentId) ?? { model: usage.model, calls: 0, read: 0, write: 0, input: 0, output: 0, context: 0 }
  totals.set(agentId, {
    model: usage.model,
    calls: t.calls + 1,
    read: t.read + usage.cache_read_input_tokens,
    write: t.write + usage.cache_creation_input_tokens,
    input: t.input + usage.input_tokens,
    output: t.output + usage.output_tokens,
    context: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
  })
}

/** Records every subagent request's usage; the response goes up unchanged. */
export function registerStepUsage(on: On): void {
  // pin.ts holds the plugin's one unmatched turn.step (a second fails the module load): this one matches subagents' steps only.
  on('turn.step', { agentId: /./ }, async function* ($, e, next) {
    const response = yield* next(e)
    try {
      if (e.agentId !== undefined && response.usage !== null) note(e.agentId, response.usage)
    } catch (err) {
      logError($, `deck: the subagent step usage: ${err}`)
    }
    return response
  })
}
