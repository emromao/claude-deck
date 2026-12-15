// The `/model` picker entries of <claude dir>/settings.json (`modelPicker.options`) and the model
// families they form: an id's version run as `*` is its family key, and a family key resolves to the
// family's newest member. Pure functions, then the read through $ and its module cache.
import type { EngineInterface } from 'claude-code'

import { claudeDir, isObject, MODEL_CHOICES } from './config'

export type PickerEntry = { model: string; label: string }
export type Family = { key: string; label: string; newest: string; size: number }

const VERSION_RUN = /(?<=-)\d+(?:[.-]\d+)*(?=$|[@ \[-])/
const MAX_ENTRIES = 500
const MAX_MODEL_CHARS = 200

let entries: readonly PickerEntry[] = []

function sane(text: string): boolean {
  return text.length > 0 && text.length <= MAX_MODEL_CHARS && !/[\u0000-\u001f\u007f]/.test(text)
}

/** The cleaned `settings.modelPicker.options`, in order, at most 500: a malformed entry or a repeated model skipped, a missing label read as the model. */
export function pickerEntries(settings: unknown): PickerEntry[] {
  const options = isObject(settings) && isObject(settings.modelPicker) ? settings.modelPicker.options : undefined
  if (!Array.isArray(options)) return []
  const found: PickerEntry[] = []
  const seen = new Set<string>()
  for (const one of options) {
    if (found.length >= MAX_ENTRIES) break
    if (!isObject(one) || typeof one.model !== 'string' || !sane(one.model) || one.model.includes('*') || seen.has(one.model)) continue
    seen.add(one.model)
    found.push({ model: one.model, label: typeof one.label === 'string' && sane(one.label) ? one.label : one.model })
  }
  return found
}

/** The id with its version run as `*`; undefined for an id with no version run. */
export function familyKey(id: string): string | undefined {
  return VERSION_RUN.test(id) ? id.replace(VERSION_RUN, '*') : undefined
}

export function isFamilyKey(value: string): boolean {
  return value.includes('*')
}

/** Version run tuples compared element by element; on an equal prefix the longer one is newer. */
function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map(id => (id.match(VERSION_RUN)?.[0] ?? '').split(/[.-]/).map(Number))
  for (let i = 0; i < Math.min(x!.length, y!.length); i++) if (x![i] !== y![i]) return x![i]! > y![i]!
  return x!.length > y!.length
}

/** The families, in the picker order of each one's first member; the first listed wins a tie. */
export function families(list: readonly PickerEntry[]): Family[] {
  const byKey = new Map<string, { newest: PickerEntry; size: number }>()
  for (const one of list) {
    const key = familyKey(one.model)
    if (key === undefined) continue
    const family = byKey.get(key)
    if (family === undefined) byKey.set(key, { newest: one, size: 1 })
    else {
      family.size++
      if (newer(one.model, family.newest.model)) family.newest = one
    }
  }
  return [...byKey].map(([key, { newest, size }]) => ({
    key,
    label: VERSION_RUN.test(newest.label) ? newest.label.replace(VERSION_RUN, 'latest') : `${newest.label} (latest)`,
    newest: newest.model,
    size,
  }))
}

/** A family key to its newest member's id (undefined when it has none); any other value to itself. */
export function resolveModel(value: string, list: readonly PickerEntry[]): string | undefined {
  return isFamilyKey(value) ? families(list).find(one => one.key === value)?.newest : value
}

/** A stored model as the Model cell shows it. */
export function modelShown(value: string, list: readonly PickerEntry[]): string {
  if (value === '') return 'default'
  if (MODEL_CHOICES.includes(value)) return value
  if (isFamilyKey(value)) return families(list).find(one => one.key === value)?.label ?? value
  return list.find(one => one.model === value)?.label ?? value
}

/** The model list: default, the aliases, every family, every entry. */
export function modelChoices(list: readonly PickerEntry[]): { value: string; label: string; about?: string }[] {
  return [
    ...MODEL_CHOICES.map(value => ({ value, label: value === '' ? 'default' : value })),
    ...families(list).map(one => ({ value: one.key, label: one.label, about: `→ ${one.newest}` })),
    ...list.map(one => ({ value: one.model, label: one.label })),
  ]
}

/** `list` with ● before `current`'s label and a space before every other one (panel-kit's `marked`), `about` kept. */
export function markedChoices(list: readonly { value: string; label: string; about?: string }[], current: string): { value: string; label: string; about?: string }[] {
  return list.map(one => ({ ...one, label: `${one.value === current ? '●' : ' '} ${one.label}` }))
}

/** The picker entries of <claude dir>/settings.json; none when it cannot be read or parsed. */
export async function readPicker($: EngineInterface): Promise<PickerEntry[]> {
  try {
    return pickerEntries(JSON.parse(await $.fs.read(`${await claudeDir($)}/settings.json`)))
  } catch {
    return []
  }
}

export async function scanPicker($: EngineInterface): Promise<void> {
  entries = await readPicker($)
}

/** The picker entries of the last scan. */
export function pickerList(): readonly PickerEntry[] {
  return entries
}
