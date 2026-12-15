// The panel's tab rows: the three group rows (Claude, Ops, Look) and each group's tabs in draw
// order; tabRows keeps the pane's present tabs, appends a section no group names to the last row
// (a future tab never vanishes) and drops a row left empty.
/** The tab groups, in draw order, each with its tabs in draw order. */
export const TAB_GROUPS: readonly { group: 'Claude' | 'Ops' | 'Look'; tabs: readonly string[] }[] = [
  { group: 'Claude', tabs: ['home', 'claude', 'agents', 'economy', 'models', 'plugins'] },
  { group: 'Ops', tabs: ['hooks', 'tools', 'health'] },
  { group: 'Look', tabs: ['layout', 'metrics', 'status'] },
]

/** The rows to draw: every group's tabs the pane has, in group order; a section no group names lands in the last row. */
export function tabRows(sections: readonly string[]): { group: string; tabs: string[] }[] {
  const named = new Set(TAB_GROUPS.flatMap(one => [...one.tabs]))
  const rows = TAB_GROUPS
    .map(({ group, tabs }) => ({ group, tabs: tabs.filter(one => sections.includes(one)) }))
    .filter(one => one.tabs.length > 0)
  const unnamed = sections.filter(one => !named.has(one))
  // No group row kept: the unnamed sections get the last group's row of their own.
  if (unnamed.length > 0 && rows.length === 0) rows.push({ group: TAB_GROUPS[TAB_GROUPS.length - 1]!.group, tabs: [] })
  rows[rows.length - 1]?.tabs.push(...unnamed)
  return rows
}

/** The row the top Close sits on: the narrowest one, so the widest row keeps its tabs on 1 line. */
export function closeRow(rows: readonly { group: string; tabs: readonly string[] }[], label: (tab: string) => string): number {
  // A tab button draws `[ label ]` plus 1 gap: the label and 5 cells.
  const width = (row: { group: string; tabs: readonly string[] }) => row.group.length + row.tabs.reduce((n, one) => n + label(one).length + 5, 0)
  return rows.reduce((best, row, at) => (width(row) < width(rows[best]!) ? at : best), 0)
}
