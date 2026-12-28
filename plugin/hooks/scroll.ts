// Which rows of the fullscreen chat are on screen: Claude Code tells a mod no scroll position, so
// each row's drawing reports which of its rows show (`onScreen`).

type OnScreen = { first: number; last: number; of: number }
/** What ties a site to its message; `part` orders the sites of one message as drawn. */
type Key = { tool?: string; text?: string; part: number }

/**
 * The sites on screen: each row's last report that it shows, and when it came.
 */
export class Sites {
  private readonly shown = new Map<string, { at: OnScreen; key: Key; when: number }>()

  /** Records a site's report; `null` is off screen, `undefined` a surface that does not say. */
  see(id: string, key: Key, onScreen: OnScreen | null | undefined, now = Date.now()): void {
    if (onScreen === null) this.shown.delete(id)
    else if (onScreen !== undefined) this.shown.set(id, { at: onScreen, key, when: now })
  }

  /** When the site last reported on screen; undefined while it is off screen or unknown. */
  when(id: string): number | undefined {
    return this.shown.get(id)?.when
  }

  /** The site on screen that reported last. */
  newest(): string | undefined {
    let best: string | undefined
    let at = -1
    for (const [id, site] of this.shown) if (site.when > at) [best, at] = [id, site.when]
    return best
  }
}
