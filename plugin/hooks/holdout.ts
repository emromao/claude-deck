// The holdout sample for the per-event economy features: each feature's `economy.<feature>Holdout`
// row is the % of its events deck skips the feature on purpose (the event behaves as with the
// feature Off), so the economy report can compare held-out with treated events.
import type { DeckConfigValues } from '../types'

/** The per-event economy features that have a holdout row beside them. */
export type HoldoutFeature = 'cmdDiet'

/** True when the event draws into the feature's holdout sample; a missing rate (NaN) holds nothing out. */
export function heldOut(values: DeckConfigValues, feature: HoldoutFeature, random: () => number = Math.random): boolean {
  return random() * 100 < Number(values[`economy.${feature}Holdout`])
}
