import { cut } from './grid'

/** Busy and total jiffies from the aggregate `cpu` line of /proc/stat. */
export type CpuSample = { busy: number; total: number }

export function cpuSample(stat: string): CpuSample {
  // user nice system idle iowait irq softirq steal (guest time is already inside user).
  const f = stat.slice(0, stat.indexOf('\n')).trim().split(/\s+/).slice(1, 9).map(Number)
  const total = f.reduce((a, b) => a + b, 0)
  return { busy: total - f[3]! - (f[4] ?? 0), total }
}

export function cpuPercent(a: CpuSample, b: CpuSample): number {
  const dt = b.total - a.total
  return dt > 0 ? Math.round((100 * (b.busy - a.busy)) / dt) : 0
}

/**
 * Used RAM as Linux counts it: MemTotal less MemAvailable, or less MemFree + Buffers + Cached on
 * a meminfo without MemAvailable (a missing part counts 0). No MemTotal (or 0) is a failed read:
 * the card's failed-read path hides the card instead of drawing "RAM NaN%".
 */
export function ramPercent(meminfo: string): number {
  const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1])
  const total = kb('MemTotal')
  if (!total) throw new Error('no MemTotal in /proc/meminfo')
  const avail = kb('MemAvailable')
  const used = total - (Number.isNaN(avail) ? (kb('MemFree') || 0) + (kb('Buffers') || 0) + (kb('Cached') || 0) : avail)
  return Math.round((100 * used) / total)
}

/** Fixed width, so the card never jumps. */
export function cardText(cpu: number, ram: number): string {
  return ` CPU ${String(cpu).padStart(3)}% │ RAM ${String(ram).padStart(3)}% `
}

/** The local date as YYYY-MM-DD, the day spend.txt names. */
export function localDay(d = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

/** A token count as 999, 1.2k, 15k, 1.2M or 98M: one decimal under 10 of the unit. */
export function tokText(n: number): string {
  const unit = (div: number, suffix: string) => (n < 10 * div ? `${Math.floor(n / (div / 10)) / 10}${suffix}` : `${Math.floor(n / div)}${suffix}`)
  return n < 1000 ? String(n) : n < 1_000_000 ? unit(1000, 'k') : unit(1_000_000, 'M')
}

/** The model ids of spend-unpriced.txt (1 per line, written by economy/spend-scan.py, which holds the same id rule), at most 20. */
export function unpricedIds(file: string | undefined): string[] {
  return (file ?? '').split('\n').filter(id => /^[A-Za-z0-9._:/@[\]-]{1,80}$/.test(id)).slice(0, 20)
}

/**
 * The card's spend line from spend.txt (`<day> <today usd> <mtd usd> <today tokens> <mtd tokens>`, written by
 * economy/spend-scan.py); empty for a missing or malformed file, or one of another day than `today`.
 * `unpriced`: the models with no price, whose calls count as $0; the line names the first.
 */
export function spendText(file: string | undefined, today: string, tokens: boolean, unpriced: readonly string[] = []): string {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d+\.\d{2}) (\d+\.\d{2}) (\d{1,15}) (\d{1,15})\n?$/.exec(file ?? '')
  if (!m || m[1] !== today) return ''
  const tok = (n: string) => (tokens ? ` ${tokText(Number(n))}` : '')
  // Whole dollars with the locale's group separator: 7842 -> $7,842 (or $7.842).
  const usd = (n: string) => `$${Math.round(Number(n)).toLocaleString()}`
  const more = unpriced.length > 1 ? ` +${unpriced.length - 1}` : ''
  const noPrice = unpriced.length > 0 ? `│ no price: ${cut(unpriced[0]!, 24)}${more} ` : ''
  return ` today ${usd(m[2]!)}${tok(m[4]!)} │ mtd ${usd(m[3]!)}${tok(m[5]!)} ${noPrice}`
}

/** The card's lines at one width, right-aligned, with a rule between them: one clean block. */
export function cardLines(load: string, spend: string): string[] {
  if (spend === '') return [load]
  const width = Math.max(load.length, spend.length)
  return [load.padStart(width), '─'.repeat(width), spend.padStart(width)]
}
