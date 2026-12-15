// The panel's control cells, each one Button on the black CONTROL_BG so it reads as a button: a
// toggle `[ On | Off ]` whose active word sits on green (on) or red (off), a pick `<value> ▾` and a
// field `<value> ✎` (the press opens the list or the input), and a plain action (Run, Open, View). A
// cell's `width` is its label without the `[ ` and ` ]` the terminal draws round a Button (ownWidth,
// grid.ts). A leaf module: it never imports panel.tsx or panel-kit.tsx.
import type { ButtonProps, ElementConstructor, RenderNode, TextProps } from 'claude-code'

import { fit } from './grid'

/** What a cell draws with: the `{ Button, Text }` of `$.ui.resolve(e)`. */
export type Els = { Button: ElementConstructor<ButtonProps>; Text: ElementConstructor<TextProps> }

/** The panel's red: its Close button and a toggle's Off half. */
export const CLOSE_BG = '#b3261e'
/** Every control's background, black so it stands out from the pane (spec 7: the one constant to change if not). */
export const CONTROL_BG = '#000000'
/** A toggle's first word (On, Allow) when on. */
export const ON_BG = '#1f7a1f'
/** A toggle's second word (Off, Block) when off. */
export const OFF_BG = CLOSE_BG

const ON_OFF = ['On', 'Off'] as const

/** A toggle as drawn, `[ On | Off ]` (its brackets the terminal's): its width in a column sum. */
// The text is the same either way; the state shows only in which word carries a colour.
export function toggleText(_on: boolean, words: readonly [string, string] = ON_OFF): string {
  return `[ ${words[0]} | ${words[1]} ]`
}

/** An on/off control: one press flips it; the active word on ON_BG (on) or OFF_BG (off), the rest on CONTROL_BG. */
export function toggleCell(els: Els, key: string, on: boolean, onPress: () => void, words: readonly [string, string] = ON_OFF): RenderNode {
  const { Button, Text } = els
  // White text: the default colour of a light theme does not read on black.
  return (
    <Button key={key} label={`${words[0]} | ${words[1]}`} onPress={onPress}>
      <Text color="white" backgroundColor={on ? ON_BG : CONTROL_BG}>
        {words[0]}
      </Text>
      <Text color="white" backgroundColor={CONTROL_BG}>
        {' | '}
      </Text>
      <Text color="white" backgroundColor={on ? CONTROL_BG : OFF_BG}>
        {words[1]}
      </Text>
    </Button>
  )
}

// One Button whose label is `text` on CONTROL_BG.
function plainCell(els: Els, key: string, text: string, onPress: () => void): RenderNode {
  const { Button, Text } = els
  return (
    <Button key={key} label={text} onPress={onPress}>
      <Text color="white" backgroundColor={CONTROL_BG}>
        {text}
      </Text>
    </Button>
  )
}

/** A choice control, `<value> ▾`, `width` wide: the press opens its option list. */
export function pickCell(els: Els, key: string, shown: string, width: number, onPress: () => void): RenderNode {
  return plainCell(els, key, `${fit(shown, width - 2)} ▾`, onPress)
}

/** A text or number control, `<value> ✎`, `width` wide: the press opens its input. */
export function fieldCell(els: Els, key: string, shown: string, width: number, onPress: () => void): RenderNode {
  return plainCell(els, key, `${fit(shown, width - 2)} ✎`, onPress)
}

/** A plain action (Run, Open, View), `width` wide. */
export function actionCell(els: Els, key: string, label: string, width: number, onPress: () => void): RenderNode {
  return plainCell(els, key, fit(label, width), onPress)
}
