// The redraw topics: a `redraw` member per topic (api, times, turns, fade, images, panel, band), read
// while drawing, so a bump draws exactly the hooks that read it — in place of $.ui.invalidate,
// which redrew every mounted ui.render hook of the plugin. The folds keep their state in `open`,
// one member per group (requestId) or call (tool_use_id), so a reload keeps open folds open.
import { update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

// The loader takes a state reference's plugin and key from a literal in the file that calls, so
// each module declares these two consts itself and `bump` alone is imported.
const REDRAW = { plugin: 'deck', key: 'redraw' } as const

// The engine refuses a state write made while a ui.render hook draws; that drawing ends soon, so
// such a write is tried again, 20 ms then twice as long each time, WRITE_TRIES in all (1.26 s).
const MID_RENDER = 'while ui.render is being dispatched'
const RETRY_MS = 20
const WRITE_TRIES = 7

/** Runs the state write `write`, again after a mid-render refusal; any other failure rejects at once. */
export async function persist<T>($: EngineInterface, write: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await write()
    } catch (err) {
      if (tries >= WRITE_TRIES || !String(err).includes(MID_RENDER)) throw err
    }
    await $.clock.sleep(RETRY_MS * 2 ** (tries - 1))
  }
}

/** Bumps a topic's counter, fire-and-forget; a failed write is said in the debug log. */
export function bump($: EngineInterface, topic: string): void {
  void persist($, () => update($, { ...REDRAW, id: topic }, (n = 0) => n + 1)).catch((err: unknown) =>
    $.ui.log(`deck: the redraw (${topic}): ${err}`, { to: 'debug' }),
  )
}
