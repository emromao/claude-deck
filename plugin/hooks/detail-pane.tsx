// The detail view: the one Detail (detail.ts) a ⋯ press opened, drawn inside the deck panel in
// place of the tab's rows, whole, one Text per line (the engine scrolls a pane's body), with Back,
// Investigate and the detail's actions in one row under it
// (a plain detail — a row explanation — draws only Back), then the human report file's path and
// the JSON's under them.
// Investigate types a draft into the prompt box and never sends it; Make, Reject and Remove run as the panel rows'
// buttons do; Check again, Ignore and Unignore act on deck's health run (health-run.ts).
import type { EngineInterface, RenderInput, RenderNode } from 'claude-code'

import { clearDetail, investigateText, openDetailState } from './detail'
import type { Detail, DetailAction } from './detail'
import { logError } from './health-log'
import { checkAgain, ignoreCheck, unignoreCheck } from './health-run'
import { HEADING_BG, HEADING_FG, PANE } from './panel'
import { bump } from './redraw'
import { writePrivate } from './reports'
import { decideSuggestion } from './script-suggest'
import { pressRemove, pressSuggestion, REMOVE_ASK, removeLabel } from './tab-tools'
import { fillPrompt } from './tools-tab'

const ACTION_LABELS: Readonly<Record<DetailAction, string>> = {
  make: 'Make',
  reject: 'Reject',
  remove: 'Remove',
  recheck: 'Check again',
  ignore: 'Ignore',
  unignore: 'Unignore',
}

/** Investigate's one toast: the close or the fill was refused (a dialog holds the keys). */
export const BUSY_TOAST = 'deck: the prompt box is busy; close the dialog and press Investigate again'

/** Shows `d` in the deck panel in place of the tab's rows: the state, then the panel's redraw. */
export async function openDetail($: EngineInterface, d: Detail): Promise<void> {
  openDetailState(d)
  bump($, 'panel')
}

/** The panel closed first (it is a dialog, and the box takes no fill under one), then the detail
 *  appended to the draft, after a blank line when there is one; never sent. A refused close or fill
 *  is the busy toast, never a retry. */
export async function investigate($: EngineInterface, d: Detail): Promise<void> {
  try {
    await $.ui.close({ id: PANE.id })
    const draft = (await $.prompt.read()).text
    const filled = await $.prompt.fill({ text: `${draft === '' ? '' : '\n\n'}${investigateText(d)}`, mode: 'append' })
    if (filled.isFilled) return
  } catch (err) {
    logError($, `deck: Investigate: ${err}`)
  }
  $.ui.toast(BUSY_TOAST)
}

/** Make: the detail cleared, then make-script as the row's button runs it (fills the prompt box); Remove: the same after its Confirm, as the row's; Reject: the row's decide, then
 *  the detail cleared, the panel kept on the tools tab (its list read again). */
function act($: EngineInterface, action: DetailAction, id: string, done: () => void): Promise<void> | void {
  if (action === 'reject') {
    pressSuggestion($, () => decideSuggestion($, id, 'rejected'))
    done()
    return
  }
  if (action === 'recheck' || action === 'ignore' || action === 'unignore') {
    done()
    const press = action === 'recheck' ? checkAgain($) : action === 'ignore' ? ignoreCheck($, id) : unignoreCheck($, id)
    void press.catch(err => logError($, `deck: ${ACTION_LABELS[action]}: ${err}`))
    return
  }
  if (action === 'remove') return pressRemove($, id, done)
  done()
  void fillPrompt($, PANE.id, `/deck:make-script ${id}`)
}

/** `d` as the deck panel draws it below the tabs: its title as a heading, one Text per body line on a
 *  black box, then Back, Investigate, and one button per action,
 *  then the dim `Report:` and `JSON:` file lines when it has files. `done`
 *  clears the detail and redraws; every button runs it. The element table is `e`'s: a module draws
 *  with no other. */
export function detailView($: EngineInterface, e: RenderInput<'Pane'>, d: Detail, done: () => void): RenderNode[] {
  const { Box, Button, Text } = $.ui.resolve(e)
  const { id } = d
  return [
    <Box key="detail-heading" width="100%" backgroundColor={HEADING_BG}>
      <Text bold color={HEADING_FG}>
        {d.title}
      </Text>
    </Box>,
    <Box key="detail-body" flexDirection="column" width="100%" backgroundColor="black">
      {/* A blank line as one space: an empty Text draws no row. */}
      {d.body.split('\n').map((line, at) => (
        <Text key={`detail-line-${at}`}>{line === '' ? ' ' : line}</Text>
      ))}
    </Box>,
    <Box key="detail-buttons" flexDirection="row" gap={1}>
      <Button key="detail-back" label="Back" onPress={done} autoFocus={d.plain || undefined} />
      {!d.plain && (
        <Button
          key="detail-investigate"
          label="Investigate"
          autoFocus
          onPress={() => {
            done()
            void investigate($, d)
          }}
        />
      )}
      {/* Check again needs no id: the problems detail carries it with none. */}
      {d.actions.map(action => (
        <Button key={`detail-${action}`} label={action === 'remove' ? removeLabel(id ?? '') : ACTION_LABELS[action]} onPress={() => act($, action, id ?? '', done)} />
      ))}
    </Box>,
    ...(d.actions.includes('remove') && removeLabel(id ?? '') === 'Confirm'
      ? [
          <Text key="detail-remove-ask" color="yellow" wrap="truncate-end">
            {REMOVE_ASK}
          </Text>,
        ]
      : []),
    ...(d.files === undefined
      ? []
      : [
          <Box key="detail-files" flexDirection="column">
            <Text dimColor wrap="truncate-end">{`Report: ${d.files.text}`}</Text>
            {d.files.json === undefined ? null : <Text dimColor wrap="truncate-end">{`JSON: ${d.files.json}`}</Text>}
          </Box>,
        ]),
  ]
}

/** `d` with its human file: `# <title>` and the body written to `path` (0600, whole), `json` the
 *  source it came from; a failed write goes to the log and the file line says `not written (<reason>)`. */
export async function withHumanFile($: EngineInterface, d: Detail, path: string, json: string): Promise<Detail> {
  try {
    await writePrivate($, path, `# ${d.title}\n\n${d.body}\n`)
    return { ...d, files: { text: path, json } }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    logError($, `deck: the report file ${path}: ${reason}`)
    return { ...d, files: { text: `not written (${reason})`, json } }
  }
}
