// The chat's scrollbar from the patched engine (bin/claude's scroll set, CLAUDE_DECK_SCROLL=1). The engine
// draws a row, requestId deck-scroll, in a column at the right of the transcript's ScrollBox; its text is
// "scrollTop,scrollHeight,viewportHeight", drawn again on each change, so the bar redraws with no bump of
// its own. Deck draws the bar there (scrollbar-surface.tsx), 1 column the transcript's text gives up, and
// moves the transcript on $.ui.scroll({ to: { key: 'deck', row } }) or ({ to: { key: 'deck', by } }).
// Each claude process has its own ScrollBox and its own copy of this module: nothing is shared.
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import { DEFAULT_CONFIG } from './config'
import type { ScrollState } from './scrollbar-surface'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
export const SCROLL_SITE = 'deck-scroll'
const BAR_KEY = 'deck-bar'

/** The row's text read as a ScrollState; undefined while the engine has no scroll box. */
export function parseScroll(text: string): ScrollState | undefined {
  const parts = text.split(',')
  if (parts.length !== 3 || parts.some(part => part === '')) return undefined
  const [top = NaN, height = NaN, viewport = NaN] = parts.map(Number)
  return [top, height, viewport].every(Number.isInteger) ? { top, height, viewport } : undefined
}

/** A bar's post as a scroll target: a whole `row` or `by`, else undefined. */
export function scrollTarget(data: unknown): { key: 'deck'; row: number } | { key: 'deck'; by: number } | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { row, by } = data as { row?: unknown; by?: unknown }
  if (Number.isSafeInteger(row) && (row as number) >= 0) return { key: 'deck', row: row as number }
  if (Number.isSafeInteger(by)) return { key: 'deck', by: by as number }
  return undefined
}

async function move($: EngineInterface, to: { key: 'deck'; row: number } | { key: 'deck'; by: number }): Promise<void> {
  try {
    const result = await $.ui.scroll({ to })
    if ('deny' in result) $.ui.log(`deck: the scrollbar: ${result.deny}`, { to: 'debug' })
  } catch (err) {
    $.ui.log(`deck: the scrollbar: ${err}`, { to: 'debug' })
  }
}

/** Registered first in register, so it is the outermost AssistantMessage hook: no row hook sees the site. */
export function registerScrollbar(on: On): void {
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.requestId !== SCROLL_SITE) return next(e)
    // The scroll box is the terminal's fullscreen transcript: elsewhere the row draws nothing.
    const { Box } = $.ui.resolve(e)
    if (e.surface !== 'terminal') return <Box />
    const { Client } = $.ui.resolve(e)
    const at = parseScroll(e.props.text)
    // The Scrollbar switch Off, or no box yet: nothing, so the text keeps the column.
    if (at === undefined || at.viewport < 1 || (await read($, CONFIG)).values['layout.map'] === false) return <Box />
    // At the column's foot: the ScrollBox's top padding row (no sticky prompt header) is no viewport row.
    return (
      <Box alignSelf="flex-end" flexDirection="column" justifyContent="flex-end" height="100%">
        <Client key={BAR_KEY} module="./scrollbar-surface.tsx" props={at} width={1} height={at.viewport} />
      </Box>
    )
  })
  on('ui.message', async ($, e, next) => {
    if (e.element !== BAR_KEY) return next(e)
    const to = scrollTarget(e.data)
    if (to !== undefined) await move($, to)
    return {}
  })
}
