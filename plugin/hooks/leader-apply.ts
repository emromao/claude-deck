// The row's value stored in deck's config is the first-start mark: once there, an Off press stays Off.
import type { EngineInterface } from 'claude-code'

import { claudeDir, saveSetting, saveSettingChange } from './config'
import { logError } from './health-log'
import { KEY_SETS, keysOn, writeKeys } from './keybindings'
import { readOrNone } from './run'
import { writeLayout } from './statusline'

const KEY = 'select.leaderKeys'

async function writeLeader($: EngineInterface, on: boolean): Promise<void> {
  const { keys, context } = KEY_SETS.leader!
  await writeKeys($, keys, context, on)
  // A failed layout write only leaves the letters stale until the next one: logged, the press goes on.
  await writeLayout($).catch((err: unknown) => logError($, `deck: the status line layout after the leader keys: ${err}`))
}

/** The row's press: stores the value once the chords are written. */
export async function pressLeader($: EngineInterface, on: boolean): Promise<void> {
  await writeLeader($, on)
  await saveSetting($, KEY, on)
}

/** Restore missing chords when the stored value is On. */
async function upgradeLeader($: EngineInterface): Promise<void> {
  const keybindings = await readOrNone($, `${await claudeDir($)}/keybindings.json`)
  const { keys, context } = KEY_SETS.leader!
  if (keysOn(keybindings, keys, context)) return
  // A refusal (the user's own meta+a pair) comes back at every start: logged, never toasted.
  await writeLeader($, true).catch((err: unknown) => logError($, `deck: the leader keys upgrade: ${err instanceof Error ? err.message : String(err)}`))
}

/**
 * The first start with no stored value turns the leader keys On, once; a stored On is upgraded in place.
 * The mark is stored after the writes, in a finally, so a failed write is logged once, not at every start;
 * and the config reload the mark starts writes the layout with the keys already in (stored first, it read them too early).
 */
export async function applyLeaderFirstStart($: EngineInterface): Promise<void> {
  let stored: unknown
  // Returning the value as it is writes nothing: a read inside the save queue.
  await saveSettingChange($, KEY, current => {
    stored = current
    return current
  })
  if (stored === true) return upgradeLeader($)
  if (stored !== undefined) return
  try {
    await writeLeader($, true)
  } finally {
    await saveSettingChange($, KEY, current => (current === undefined ? true : current))
  }
  // The first start changed keys the user did not press for: one toast, once the writes landed, says which and how to undo.
  $.ui.toast('deck: leader keys On: Alt+A then m model, o mode, e effort, c cache, u deck menu. Off: the Leader keys row')
}
