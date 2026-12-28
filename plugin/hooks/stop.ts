// The engine's duration text, as the hooks tab's toast draws a turn's length.

/** "3s", "1m 4s", "1h 2m 3s": the engine's duration text, whole seconds. */
export function durationText(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m ${s % 60}s`
}
