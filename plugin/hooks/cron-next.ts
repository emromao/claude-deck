// The next fire time of a CronCreate expression: the 5-field form ("M H DoM Mon DoW") in local time, as
// the tool reads it, for the wake-source tracker (wake-sources.ts).

// Field ranges: minute, hour, day of month, month, day of week (7 is Sunday too).
const RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const

/** The values one field allows (`*`, `5`, `1-5`, a `/` step, a list of them), or undefined for a form it cannot read. */
function field(text: string, min: number, max: number): Set<number> | undefined {
  const out = new Set<number>()
  for (const part of text.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (m === null) return undefined
    const lo = m[2] === undefined ? min : Number(m[2])
    const hi = m[3] !== undefined ? Number(m[3]) : m[2] === undefined || m[4] !== undefined ? max : lo
    const step = m[4] === undefined ? 1 : Number(m[4])
    if (lo < min || hi > max || lo > hi || step < 1) return undefined
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out
}

/**
 * The first minute strictly after `from` (ms) that `expr` matches, in local time; undefined for a form it
 * cannot read or no match within 8 years. A restricted day of month and day of week match either, as cron does.
 */
export function cronNext(expr: string, from: number): number | undefined {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return undefined
  const sets = parts.map((p, i) => field(p, RANGES[i]![0], RANGES[i]![1]))
  const [mins, hours, doms, months, dows] = sets
  if (mins === undefined || hours === undefined || doms === undefined || months === undefined || dows === undefined) return undefined
  if (dows.has(7)) dows.add(0)
  const domAny = parts[2] === '*'
  const dowAny = parts[4] === '*'
  const start = new Date(from)
  start.setSeconds(0, 0)
  start.setMinutes(start.getMinutes() + 1)
  const day = new Date(start)
  day.setHours(0, 0, 0, 0)
  // 8 years: a Feb 29 job waits that long across a century year that is no leap year (2096 to 2104).
  for (let i = 0; i <= 8 * 366; i += 1) {
    const domOk = doms.has(day.getDate())
    const dowOk = dows.has(day.getDay())
    const dayOk = months.has(day.getMonth() + 1) && (domAny || dowAny ? domOk && dowOk : domOk || dowOk)
    if (dayOk) {
      for (const h of [...hours].sort((a, b) => a - b)) {
        for (const m of [...mins].sort((a, b) => a - b)) {
          const t = new Date(day)
          t.setHours(h, m, 0, 0)
          // shortcut: a time the clock skips (spring forward) fires at the next match that exists, as the engine's types do not say what its cron runner does; follow the runner if it says.
          if (t.getHours() !== h || t.getMinutes() !== m) continue
          if (t.getTime() >= start.getTime()) return t.getTime()
        }
      }
    }
    // setDate, not + 24 h: a DST change makes a local day 23 or 25 hours long.
    day.setDate(day.getDate() + 1)
  }
  return undefined
}
