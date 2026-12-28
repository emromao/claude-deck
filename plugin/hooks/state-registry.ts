// Every folder deck keeps state in, who owns it, and what ends its files: one table, read by the startup sweep
// (startup.ts), which deletes by its 'startup' rows, and by the health report (reports.ts), which only counts.
// Turning a 'report' row into 'startup' deletes data on every machine: it needs the operator's yes first.

/**
 * base: config is <claude dir>/claude-deck, cache is <cache dir>/claude-deck; folder '' is that base's own files.
 * owner: the deck module that writes the files. days: the age limit, a setting's key where the user sets it, null for no age.
 * names: the direct entries the row covers, plain files unless kind says dir.
 * sweep: 'startup' is deleted by sweepStartup from this row; 'feature' by the owner's own code, so the row only documents it;
 * 'report' by nothing, the health report counts what the age would take; 'keep' is history or a user's file, never aged.
 */
export type StateRow = {
  base: 'config' | 'cache'
  folder: string
  owner: string
  days: number | 'cleanup.tempDays' | null
  names: RegExp
  kind?: 'dir'
  sweep: 'startup' | 'feature' | 'report' | 'keep'
}

/** A temp file writeWhole (run.ts) left when its process ended before the rename: `.<name>.<uuid>.tmp`. */
export const LEFT_TEMP = /^\..+\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/

const ANY = /^/
const RETIRED = 'a feature that left deck'

export const STATE_ROWS: readonly StateRow[] = [
  { base: 'config', folder: 'keepalive', owner: 'keepalive', days: 30, names: /\.jsonl$/, sweep: 'startup' },
  // Keep sweeping messages held by deck before the peer guards moved to contextmon.
  { base: 'config', folder: 'inbox', owner: RETIRED, days: 30, names: /\.jsonl$/, sweep: 'startup' },
  { base: 'config', folder: 'cache', owner: 'cache-state', days: 7, names: /\.json$/, sweep: 'startup' },
  // blocks.jsonl is the log the economy report reads.
  { base: 'config', folder: 'finish-line', owner: 'finish-line', days: 30, names: /^(?!blocks\.jsonl$)/, sweep: 'startup' },
  { base: 'config', folder: '', owner: 'run', days: 1, names: LEFT_TEMP, sweep: 'startup' },
  { base: 'cache', folder: 'status', owner: 'statusline', days: 7, names: /\.(env|tok)$/, sweep: 'startup' },
  { base: 'cache', folder: 'status', owner: 'run', days: 1, names: LEFT_TEMP, sweep: 'startup' },
  { base: 'cache', folder: 'map', owner: RETIRED, days: 30, names: ANY, sweep: 'startup' },
  { base: 'cache', folder: 'up-guard', owner: RETIRED, days: 30, names: ANY, sweep: 'startup' },

  { base: 'config', folder: 'economy', owner: 'economy', days: 30, names: /\.jsonl$/, sweep: 'feature' },
  { base: 'config', folder: 'sessions', owner: 'shared-checkout', days: 30, names: /^[0-9a-f]{40}$/, kind: 'dir', sweep: 'feature' },
  { base: 'config', folder: 'start-once', owner: 'start_context', days: 1, names: ANY, sweep: 'feature' },
  { base: 'cache', folder: 'pin', owner: 'pin', days: 'cleanup.tempDays', names: ANY, sweep: 'feature' },
  { base: 'cache', folder: 'session-settings', owner: 'bin/claude', days: 7, names: /^\d+\.json$/, sweep: 'feature' },
  { base: 'cache', folder: 'applied', owner: 'applied', days: 2, names: /^\d+\.json$/, sweep: 'feature' },
  // A repo goes when no installed plugin names it any more, at any age.
  { base: 'cache', folder: 'updates', owner: 'update-check', days: null, names: ANY, kind: 'dir', sweep: 'feature' },

  { base: 'config', folder: 'idle-compact', owner: 'idle-compact', days: 30, names: /\.jsonl$/, sweep: 'report' },
  { base: 'config', folder: 'escalate', owner: 'escalate', days: 30, names: /\.md$/, sweep: 'report' },
  { base: 'config', folder: 'research-gate', owner: 'research-gate', days: 30, names: /\.(asked|researched|denied)$/, sweep: 'report' },
  // The tools and health tabs show the newest run, whatever its age.
  { base: 'config', folder: 'hygiene', owner: 'claude-audit', days: 90, names: /^\d{8}-\d{6}(-\d+)?$/, kind: 'dir', sweep: 'report' },
  { base: 'config', folder: 'worktree-sweep', owner: 'worktree-sweep', days: 90, names: /\.stamp$/, sweep: 'report' },
  { base: 'config', folder: '', owner: 'config', days: 30, names: /^config\.json\.bad-\d+$/, sweep: 'report' },
  // Written on a change only: a session open for longer than the age still uses its file.
  { base: 'cache', folder: 'catalog', owner: 'catalog', days: 30, names: /\.json$/, sweep: 'report' },
  { base: 'cache', folder: 'engine', owner: RETIRED, days: 30, names: ANY, sweep: 'report' },
  { base: 'cache', folder: 'engine-patch', owner: RETIRED, days: 30, names: ANY, sweep: 'report' },

  { base: 'config', folder: 'health', owner: 'health-log', days: null, names: ANY, sweep: 'keep' },
  { base: 'config', folder: 'model-econ', owner: 'model-econ', days: null, names: ANY, sweep: 'keep' },
  { base: 'config', folder: 'script-suggest', owner: 'script-suggest', days: null, names: ANY, sweep: 'keep' },
  // transcript_index.py deletes the rows of a transcript that is gone; the file itself has no age.
  { base: 'config', folder: 'transcript-index', owner: 'transcript-index', days: null, names: ANY, sweep: 'keep' },
  { base: 'config', folder: 'start-context', owner: 'start_context', days: null, names: ANY, sweep: 'keep' },
  { base: 'config', folder: 'changelog', owner: 'claude-changelog', days: null, names: ANY, sweep: 'keep' },
  { base: 'config', folder: 'agents', owner: 'agent-build', days: null, names: ANY, sweep: 'keep' },
  { base: 'config', folder: 'bin', owner: 'install.sh', days: null, names: ANY, sweep: 'keep' },
  { base: 'config', folder: 'dist', owner: 'install.sh', days: null, names: ANY, sweep: 'keep' },
  { base: 'config', folder: 'finish-line', owner: 'finish-line', days: null, names: /^blocks\.jsonl$/, sweep: 'keep' },
  { base: 'config', folder: 'research-gate', owner: 'research-gate', days: null, names: /^(events\.jsonl|exhausted)$/, sweep: 'keep' },
  // An undo reads the backups; declined.json holds the proposals the user turned down.
  { base: 'config', folder: 'hygiene', owner: 'claude-audit', days: null, names: /^(backup-.*|declined\.json)$/, sweep: 'keep' },
  // The economy report counts an escalated session's calls however long ago it was opened.
  { base: 'config', folder: 'escalate', owner: 'escalate', days: null, names: /^sessions\.jsonl$/, sweep: 'keep' },
  // The Due check compares with a checkout's last run, whatever its age, and the economy report adds up every run's cost.
  { base: 'config', folder: 'prompt-audit', owner: 'prompt-audit', days: null, names: ANY, sweep: 'keep' },
  { base: 'cache', folder: 'turns', owner: 'another plugin', days: null, names: ANY, sweep: 'keep' },
  { base: 'cache', folder: 'metrics', owner: 'another plugin', days: null, names: ANY, sweep: 'keep' },
]

/** One folder as listed: folder '' holds the base's own files; entries null when it did not list, size null when not measured. */
export type StateListing = { base: StateRow['base']; folder: string; entries: readonly { name: string; kind: string; mtimeMs: number }[] | null; size: number | null }

/** folder is <base>/<folder>; days and sweep join the values of the folder's rows, null with none; expired: the entries past a report row's age. */
export type StateEntry = { folder: string; owner: string; size: number | null; files: number | null; days: string | null; sweep: string | null; expired: number | null }

const joined = (values: readonly (string | number | null)[]): string | null => [...new Set(values.filter(one => one !== null))].join(', ') || null

/** The health report's state entries, one per listing. */
export function stateEntries(listings: readonly StateListing[], now: number): StateEntry[] {
  return listings.map(({ base, folder, entries, size }) => {
    const rows = STATE_ROWS.filter(row => row.base === base && row.folder === folder)
    const reported = rows.filter(row => row.sweep === 'report')
    const gone = entries?.filter(one => reported.some(({ kind = 'file', names, days }) =>
      one.kind === kind && names.test(one.name) && typeof days === 'number' && now - one.mtimeMs > days * 86_400_000))
    return {
      folder: `${base}/${folder}`,
      owner: joined(rows.map(row => row.owner)) ?? 'no row',
      size,
      files: entries?.length ?? null,
      days: joined(rows.map(row => row.days)),
      sweep: joined(rows.map(row => row.sweep)),
      expired: gone?.length ?? null,
    }
  })
}
