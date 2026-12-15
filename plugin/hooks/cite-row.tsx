import type { ElementTable, EngineInterface, RenderNode, TextProps } from 'claude-code'

import { cardText, wordsOf } from './cite'
import { textWidth } from './width'
import type { CiteTarget } from './cite'
import type { SignalRun } from './signal'

export type CiteLineProps = {
  runs: readonly SignalRun[]
  drawRun: (run: SignalRun) => RenderNode
  tone: TextProps
  scope: string
  /** The columns the line's row has: the card shifts left, then narrows, to stay inside it. */
  lineWidth: number
  target: (id: string) => CiteTarget | undefined
  onPress: (id: string, target: CiteTarget) => void
  color?: string
  fill?: string
}

/** The card's widest text, in columns; the border and padding add 4. */
export const CARD_TEXT_MAX = 82

/** The card's width and its left offset from the cite's own column, for a cite at `col` of a row `lineWidth` wide. */
export function cardPlace(text: string, col: number, lineWidth: number): { width: number; left: number } {
  const widest = Math.max(1, ...text.split('\n').map(textWidth))
  const width = Math.max(1, Math.min(Math.min(widest, CARD_TEXT_MAX) + 4, lineWidth))
  return { width, left: 0 - Math.min(col, Math.max(0, col + width - lineWidth)) }
}

export function citeLine({ Box, Button, Markdown, Text }: ElementTable<'terminal'>, p: CiteLineProps): RenderNode {
  let n = 0
  // A prompt cite (no colour of its own) sits on the grey prompt fill, and the pointer inverts a Button: a chip in the card fill keeps it readable in both states.
  const chip = (label: string) => p.color === undefined && p.fill ? <Text underline bold color="#ffffff" backgroundColor={p.fill}>{label}</Text> : <Text underline bold={p.color === undefined} color={p.color}>{label}</Text>
  // The cite's column comes from the same wrap the row does: words in order, a word that passes the edge starts a new row.
  // shortcut: a word wider than the row is not split here as the engine may split it, so a cite after it can sit a few columns off; measure when the engine reports a column.
  let col = 0
  const words = wordsOf(p.runs).map((word, i) => {
    const width = word.reduce((sum, run) => sum + textWidth(run.kind === 'cite' ? run.text + '↗' : run.text), 0)
    if (col > 0 && col + width > p.lineWidth) col = 0
    let at = col
    col += width
    return <Box key={`w${i}`} flexDirection="row">{word.map(run => {
      const start = at
      at += textWidth(run.kind === 'cite' ? run.text + '↗' : run.text)
      if (run.kind !== 'cite') return <Text {...p.tone}>{p.drawRun(run)}</Text>
      const id = run.text
      const index = n++
      const target = p.target(id)
      if (!target) return <Text {...p.tone}>{p.drawRun({ text: id })}</Text>
      const scope = `${p.scope}-${index}`
      const text = cardText(target.item)
      const place = cardPlace(text, start, p.lineWidth)
      // The card sits in the cite's own Box, so its bottom-left is the cite's top-left: in a 0-row Box above the row, the card gets no pointer region and never shows.
      return <Box key={`citebox-${id}-${index}`} flexDirection="row">
        <Button key={`cite-${id}-${index}`} plain hover={{ scope }} onPress={() => p.onPress(id, target)}>{chip(id + '↗')}</Button>
        <Box position="absolute" bottom={1} left={place.left} width={place.width} display="none" hover={{ scope, display: 'flex' }} backgroundColor={p.fill}>
          <Box flexGrow={1} borderStyle="round" paddingX={1} backgroundColor={p.fill}><Markdown text={text} /></Box>
        </Box>
      </Box>
    })}</Box>
  })
  return <Box flexDirection="row" flexWrap="wrap">{words}</Box>
}

export async function jumpToCite($: Pick<EngineInterface, 'ui'>, id: string, target: CiteTarget, light: () => Promise<void>, log: (line: string) => void): Promise<void> {
  await light()
  const block = await $.ui.scroll({ to: { requestId: target.requestId }, block: 'start' })
  if (block.deny) {
    $.ui.toast(`Cite ${id}: ${block.deny}`)
    return
  }
  try {
    const item = await $.ui.scroll({ to: { key: `cite-item-${target.block}-${id}` }, block: 'center' })
    if (item.deny) log(`deck: cite ${id} item scroll: ${item.deny}`)
  } catch (err) {
    log(`deck: cite ${id} item scroll: ${err instanceof Error ? err.message : String(err)}`)
  }
}
