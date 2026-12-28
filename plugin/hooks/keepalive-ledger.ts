/**
 * Pure B-profile ledger: a session's 1h-versus-5m savings in input-token equivalents, and whether
 * they cover a ping. No `$`, no I/O — the runtime (`keepalive.ts`) applies them.
 * shortcut: the ledger works per turn, the replay per response; upgrade if the report shows B's
 * runtime cost far from its replay.
 */

/** One token's cost by where it lands, in input-token equivalents (the same ratios on every current Claude model). */
export const UNIT = { write5m: 1.25, write1h: 2.0, output: 5.0 } as const

/**
 * A cache read's cost in input-token equivalents. It differs by model: the list prices of
 * deck/model-econ/prices.py, read over input. A model with no row here takes the dearest read,
 * so its pings look costly, never cheap.
 */
export function readUnit(model: string | undefined): number {
  const name = (model ?? '').replace(/\[.*\]$/, '')
  if (name === 'fable' || /fable-5-[12]\b/.test(name)) return 0.025
  if (name === 'opus' || name === 'sonnet' || /(opus|sonnet)-5-[56]\b/.test(name)) return 0.05
  return 0.1
}

/** The ledger after a main turn: the write's 1h-versus-5m saving comes in. */
export function afterTurn(ledger: number, usage: { cacheWrite: number }): number {
  return ledger + usage.cacheWrite * (UNIT.write1h - UNIT.write5m)
}

/** The ledger after a 5m cold return that 1h would have read warm (gap ≤ 60 min): the lost saving goes. */
export function afterColdReturn(ledger: number, contextTokens: number, read: number): number {
  return ledger - contextTokens * (UNIT.write5m - read)
}

/** What one keepalive ping costs: the context read through the cache at the model's `read` unit, plus the one-word reply. */
export function pingCost(contextTokens: number, read: number): number {
  return contextTokens * read + 300 * UNIT.output
}

/** Whether the ledger covers a ping over a context of `contextTokens`. */
export function mayPing(ledger: number, contextTokens: number, read: number): boolean {
  return ledger >= pingCost(contextTokens, read)
}
