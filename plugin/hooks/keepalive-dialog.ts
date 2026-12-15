// The keepalive's dialog cancel: an AskUserQuestion dialog opens inside a running turn, so no turn end
// marks it and no compaction can run under it. A main-session dialog still open 4 minutes after it opened
// (before a 5m cache expires) is settled by the keepalive's tool.call hook with a refusal that tells the
// model to ask in the chat; settling above the chain abandons the call beneath, which aborts its
// `next.signal` and so ends the engine's dialog on screen. The model's chat turn then reads the warm
// cache and ends in a normal pause.
import type { EngineInterface } from 'claude-code'

export const DIALOG_CANCEL_MS = 240_000
export const DIALOG_CANCEL_TEXT =
  'The user has not answered this question within 4 minutes. Do not open the dialog again: write the question in the chat as your reply, then end your turn.'

// The main-session dialogs open now, per session id.
const open = new Map<string, number>()

/** Whether session `sessionId` has a main-session AskUserQuestion dialog open now. */
export function dialogOpen(sessionId: string): boolean {
  return (open.get(sessionId) ?? 0) > 0
}

function opened(id: string, by: number): void {
  const n = (open.get(id) ?? 0) + by
  if (n > 0) open.set(id, n)
  else open.delete(id)
}

/**
 * Holds main-session dialog `answer` for session `id`: with `live` (interactive, switch On) a dialog still
 * open after DIALOG_CANCEL_MS settles as a refusal carrying DIALOG_CANCEL_TEXT, `cancelled` logging it at
 * `t` (ms); the call beneath is then abandoned, never awaited.
 */
export async function holdDialog<R>($: EngineInterface, id: string, live: boolean, answer: () => Promise<R>, cancelled: (t: number) => Promise<void>): Promise<R | { deny: string }> {
  opened(id, 1)
  let timer: { cancel: () => void } | undefined
  try {
    if (!live) return await answer()
    const pending = answer()
    // Past the cancel nobody awaits the abandoned call: its rejection is not an error.
    pending.catch(() => undefined)
    const timeout = new Promise<'timeout'>(resolve => {
      timer = $.clock.after(DIALOG_CANCEL_MS, () => resolve('timeout'))
    })
    const r = await Promise.race([pending, timeout])
    if (r !== 'timeout') return r
    await cancelled(await $.clock.now())
    return { deny: DIALOG_CANCEL_TEXT }
  } finally {
    timer?.cancel()
    opened(id, -1)
  }
}
