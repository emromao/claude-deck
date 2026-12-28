// Each subagent's last model request, from turn.step: $.session.usage() reads main's context alone, and
// a subagent's request size shows only on its turn.step response. The Haiku cap reads `context`.
import type { On, TurnUsage } from 'claude-code'

import { logError } from './health-log'

/** An agent's last request: the model that answered, and `context`, its input + cache read + cache write. */
type LastStep = { model: string; context: number }

const last = new Map<string, LastStep>()

export function lastStep(agentId: string): LastStep | undefined {
  return last.get(agentId)
}

function note(agentId: string, usage: TurnUsage): void {
  last.set(agentId, { model: usage.model, context: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens })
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
