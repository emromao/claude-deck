// The tools tab: the hygiene skills and their last run (tools-tab.ts), the daily scan's script
// suggestions and the unused made scripts (script-suggest.ts), and the health and economy reports
// (reports.ts).
import type { EngineInterface, RenderNode } from 'claude-code'

import { claudeDir } from './config'
import { auditDetail, changelogDetail, netSaving, reportDetail, savingShade, scanDetail, suggestionDetail, unusedDetail } from './detail'
import type { Detail } from './detail'
import { investigate, withHumanFile } from './detail-pane'
import { labelWidth } from './grid'
import { logError } from './health-log'
import { PANE } from './panel-kit'
import type { Kit } from './panel-kit'
import { bump } from './redraw'
import { runVisible } from './run-visible'
import { economyReport, healthReport, lastReport, reportState, runReport } from './reports'
import type { LastReport, ReportKind, ReportState } from './reports'
import { decideSuggestion, HEAD_MAX, hint as suggestionHint, readScanError, readSuggestions, readUnused, rowLabel } from './script-suggest'
import type { Suggestion, Unused } from './script-suggest'
import { AUDIT_COMMAND, CHANGELOG_COMMAND, changelogRun, installedVersion, lastAudit, lastChangelog, lastDiscussed, lastScan, runHint, fillPrompt, scanRun, SCOUT_COMMAND, STYLE_REPORT_COMMAND } from './tools-tab'
import type { LastChangelog, LastScan, RunCell } from './tools-tab'

// The tools tab's Full scan row: the newest run as read when the tab was last chosen (null: none
// valid; undefined: not read yet), and whether that read is on the way.
let lastScanInfo: LastScan | null | undefined
let lastScanReading = false
// The Audit only row's, the Changelog check row's and the Reports rows' newest runs, read the same way.
let lastAuditInfo: LastScan | null | undefined
let lastAuditReading = false
let lastChangelogInfo: LastChangelog | null | undefined
let lastChangelogReading = false
// The Changelog check row's two versions, read with the run above for its hint: the installed Claude
// Code and the last discussed one (either undefined on a failed read).
let changelogVersions: { installed: string | undefined; discussed: string | undefined } | undefined
let changelogVersionsReading = false
let lastReports: Record<ReportKind, LastReport | null> | undefined
let lastReportsReading = false

// The tools tab's Script suggestions rows: suggestions.json's items as read when the tab was last
// chosen (null: no scan yet; undefined: not read yet) and its unused made scripts from the same read, the last failed scan's error line,
// whether that read is on the way, whether a Make or Reject press runs (a second press does nothing
// until it ends), and the last press's failure for the section's red row, gone after a good one.
let scriptSuggestions: Suggestion[] | null | undefined
let unusedScripts: Unused[] = []
let scanError = ''
let suggestionsReading = false
let suggesting = false
let suggestProblem = ''
// The unused script whose Remove awaits its Confirm (the row's or the detail view's) and when it was
// asked ($.clock ms; undefined while that read is on the way); it lapses after REMOVE_ASK_MS, a
// Confirm counts only REMOVE_CONFIRM_MS after it (a double-click is one press), and a tab choice or a
// panel open clears it.
let removeAsked: { id: string; at: number | undefined } | undefined
const REMOVE_ASK_MS = 10_000
const REMOVE_CONFIRM_MS = 300
export const REMOVE_ASK = 'Remove deletes the script, edits its SKILL.md and commits: press Confirm to go on.'

/** A tab choice reads the last scan, the last audit, the last changelog and its two versions, the reports' runs and the suggestions again. */
export function clearTools(): void {
  lastScanInfo = undefined
  lastAuditInfo = undefined
  lastChangelogInfo = undefined
  changelogVersions = undefined
  lastReports = undefined
  scriptSuggestions = undefined
  removeAsked = undefined
}

/** A panel open clears a Remove's ask: a press after a reopen asks again. */
export function clearRemoveAsk(): void {
  removeAsked = undefined
}

/** A Remove button's label: Confirm while its press awaits the Confirm. */
export const removeLabel = (id: string): string => (removeAsked?.id === id ? 'Confirm' : 'Remove')

/** A Remove press (the row's or the detail view's): the first asks, at once and before any await, so
 *  a press racing it meets the ask; the Confirm, REMOVE_CONFIRM_MS to REMOVE_ASK_MS after it, runs
 *  `before`, then make-script's remove, which deletes the script and commits. A press sooner does
 *  nothing; one later asks again. */
export function pressRemove($: EngineInterface, id: string, before: () => void = () => {}): Promise<void> {
  const asked = removeAsked?.id === id ? removeAsked : undefined
  const ask = (): Promise<void> => {
    const mine: { id: string; at: number | undefined } = { id, at: undefined }
    removeAsked = mine
    bump($, 'panel')
    return $.clock.now().then(now => {
      if (removeAsked !== mine) return
      mine.at = now
      // The label goes back to Remove once the ask lapses.
      $.clock.after(REMOVE_ASK_MS + 1, () => {
        if (removeAsked !== mine) return
        removeAsked = undefined
        bump($, 'panel')
      })
    })
  }
  const press = async (): Promise<void> => {
    if (asked === undefined) return ask()
    // The ask's own clock read is still on the way: this press is part of the same click.
    if (asked.at === undefined) return
    const at = asked.at
    const now = await $.clock.now()
    // Another press took or replaced this ask meanwhile.
    if (removeAsked !== asked) return
    if (now - at > REMOVE_ASK_MS) return ask()
    if (now - at < REMOVE_CONFIRM_MS) return
    removeAsked = undefined
    before()
    return fillPrompt($, PANE.id, `/deck:make-script remove ${id}`)
  }
  return press().catch((err: unknown) => logError($, `deck: Remove script: ${err}`))
}

/** A report row's control (Run, or running while a press runs) and hint: the running press's start time, else the last press's error, else the newest report's time and short result, else where it writes. */
export function reportCells(kind: ReportKind, state: ReportState, last?: RunCell | null): { shown: string; hint: string } {
  if (state.since !== undefined) return { shown: 'running', hint: `since ${new Date(state.since).toTimeString().slice(0, 5)}` }
  return { shown: state.running ? 'running' : 'Run', hint: state.error ?? runHint(last, `writes ~/claude-deck-reports/${kind}-….md`) }
}

/** A suggestion's Make or Reject press (the row's or the detail view's): one at a time, as pressFix, then the list is read again; a failure goes to the error log and the section's red row. */
export function pressSuggestion($: EngineInterface, press: () => Promise<void>): void {
  if (suggesting) return
  suggesting = true
  press()
    .then(
      () => void (suggestProblem = ''),
      (err: unknown) => {
        suggestProblem = err instanceof Error ? err.message : String(err)
        logError($, `deck: the script suggestion: ${err}`)
      },
    )
    .finally(() => {
      suggesting = false
      scriptSuggestions = undefined
      bump($, 'panel')
    })
}

/** The tools tab's rows. */
export function drawTools($: EngineInterface, kit: Kit): void {
  const { Box, Text, body, gridRow, heading, problemRow, spacer, textCell, action, opens, withMore, withView } = kit
  body.push(heading('head-tools', 'Hygiene'))
  if (lastScanInfo === undefined && !lastScanReading) {
    lastScanReading = true
    void lastScan($)
      .then(scan => (lastScanInfo = scan))
      .finally(() => {
        lastScanReading = false
        bump($, 'panel')
      })
  }
  if (lastChangelogInfo === undefined && !lastChangelogReading) {
    lastChangelogReading = true
    void lastChangelog($)
      .then(last => (lastChangelogInfo = last))
      .finally(() => {
        lastChangelogReading = false
        bump($, 'panel')
      })
  }
  if (changelogVersions === undefined && !changelogVersionsReading) {
    changelogVersionsReading = true
    void Promise.all([installedVersion($), lastDiscussed($)])
      .then(([installed, discussed]) => (changelogVersions = { installed, discussed }))
      // A failed read keeps both undefined: not retried on every redraw.
      .catch(() => (changelogVersions = { installed: undefined, discussed: undefined }))
      .finally(() => {
        changelogVersionsReading = false
        bump($, 'panel')
      })
  }
  if (lastAuditInfo === undefined && !lastAuditReading) {
    lastAuditReading = true
    void lastAudit($)
      .then(audit => (lastAuditInfo = audit))
      .finally(() => {
        lastAuditReading = false
        bump($, 'panel')
      })
  }
  if (lastReports === undefined && !lastReportsReading) {
    lastReportsReading = true
    void Promise.all([lastReport($, 'health'), lastReport($, 'economy')])
      .then(([health, economy]) => (lastReports = { health, economy }))
      // A failed read shows no last run and is not retried on every redraw.
      .catch(() => (lastReports = { health: null, economy: null }))
      .finally(() => {
        lastReportsReading = false
        bump($, 'panel')
      })
  }
  const reports: { kind: ReportKind; label: string; make: () => Promise<string> }[] = [
    { kind: 'health', label: 'Health report', make: () => healthReport($) },
    { kind: 'economy', label: 'Economy report (7 d)', make: () => economyReport($) },
  ]
  // One grid for both parts: the Reports rows' labels and their running text count too.
  const width = labelWidth(['Full scan', 'Audit only', 'Changelog check', 'Style report', ...reports.map(one => one.label)])
  // Run opens the command in a new Herdr tab, else fills the prompt (run-visible.ts).
  // A row that ran: Run View Investigate, View its last run as a human reads it (written beside its JSON at the
  // press), the hint that run's time and short result; before any run the hint says what it does.
  const run = (key: string, command: string): RenderNode => action(`tools-${key}`, 'Run', width, () => void runVisible($, PANE.id, command))
  const hygiene = async (name: string): Promise<string> => `${await claudeDir($)}/claude-deck/hygiene/${name}`
  const scan = lastScanInfo
  const scout = run('scout', SCOUT_COMMAND)
  const scoutMore = async (name: string): Promise<Detail> => {
    const dir = await hygiene(name)
    return withHumanFile($, scanDetail(name, await $.fs.read(`${dir}/summary.json`).catch(() => '')), `${dir}/summary.md`, `${dir}/summary.json`)
  }
  body.push(gridRow('tools-scout', 'Full scan', width, scan ? withView(scout, 'tools-scout-more', () => scoutMore(scan.name)) : scout, runHint(scanRun(scan), 'gate, scan, mining ask ($1 cap), then the audit')))
  const audit = lastAuditInfo
  const auditButton = run('audit', AUDIT_COMMAND)
  const auditMore = async (name: string): Promise<Detail> => {
    const dir = await hygiene(name)
    return withHumanFile($, auditDetail(name, await $.fs.read(`${dir}/proposals.json`).catch(() => '')), `${dir}/proposals.md`, `${dir}/proposals.json`)
  }
  body.push(gridRow('tools-audit', 'Audit only', width, audit ? withView(auditButton, 'tools-audit-more', () => auditMore(audit.name)) : auditButton, runHint(scanRun(audit), 'proposals from the last scan, approve to apply')))
  // The Changelog check row: one Run, always active, to run before an update (the skill itself proposes
  // each change and waits for the OK); the last run's View once there is one. Before any discussion
  // (or while the versions are read) the hint is the last run's line, after one the version read up to and the installed one.
  const found = lastChangelogInfo ?? undefined
  const versions = changelogVersions ?? { installed: undefined, discussed: undefined }
  const changelogButton = run('changelog', CHANGELOG_COMMAND)
  const changelogHint =
    versions.discussed === undefined ? runHint(changelogRun(found), 'changes that affect this setup, and ones it can use') : `read up to ${versions.discussed} · installed ${versions.installed ?? '?'}`
  const changelogControl =
    found === undefined ? changelogButton : withView(changelogButton, 'tools-changelog-more', () => withHumanFile($, changelogDetail(found), found.path.replace(/\.json$/, '.md'), found.path))
  body.push(gridRow('tools-changelog', 'Changelog check', width, changelogControl, changelogHint))
  // The style report prints its table in the chat and writes no file: a Run with no View or last run.
  body.push(gridRow('tools-style', 'Style report', width, run('style', STYLE_REPORT_COMMAND), 'output styles compared on real replies, 14 d'))
  // The daily scan's suggestions (script-suggest.ts), read once per tab choice as the Last scan row;
  // their own grid, the head wider than LABEL_MAX. A failed read (no HOME) is No scan yet, not retried on every redraw.
  body.push(spacer('gap-tools-suggest'), heading('head-tools-suggest', 'Script suggestions'))
  if (scriptSuggestions === undefined && !suggestionsReading) {
    suggestionsReading = true
    void Promise.all([readSuggestions($), readUnused($), readScanError($)])
      .then(
        ([items, unused, failed]) => ((scriptSuggestions = items), (unusedScripts = unused), (scanError = failed)),
        () => ((scriptSuggestions = null), (unusedScripts = []), (scanError = '')),
      )
      .finally(() => {
        suggestionsReading = false
        bump($, 'panel')
      })
  }
  if (scanError !== '') body.push(problemRow('tools-suggest-scan-error', `Last scan failed: ${scanError}`))
  if (suggestProblem !== '') body.push(problemRow('tools-suggest-problem', suggestProblem))
  if (scriptSuggestions === undefined || scriptSuggestions === null || scriptSuggestions.length === 0) {
    body.push(<Text key="tools-suggest-none">{scriptSuggestions === undefined ? '…' : scriptSuggestions === null ? 'No scan yet' : 'None'}</Text>)
  } else {
    const label = (s: Suggestion): string => (s.worth ? '✦ ' : '') + rowLabel(s)
    const headWidth = labelWidth(scriptSuggestions.map(label), HEAD_MAX + 2)
    for (const s of scriptSuggestions) {
      const buttons = (
        <Box flexDirection="row" gap={1}>
          {action(`tools-make-${s.id}`, 'Make', headWidth, () => void fillPrompt($, PANE.id, `/deck:make-script ${s.id}`))}
          {action(`tools-reject-${s.id}`, 'Reject', headWidth, () => pressSuggestion($, () => decideSuggestion($, s.id, 'rejected')))}
          {/* The detail adds the scan's full sample when it wrote one (samples/<id>.txt). */}
          {opens(`tools-suggest-${s.id}-more`, '⋯', async () =>
            suggestionDetail(s, await claudeDir($).then(dir => $.fs.read(`${dir}/claude-deck/script-suggest/samples/${s.id}.txt`)).catch(() => undefined)),
          )}
        </Box>
      )
      body.push(gridRow(`tools-suggest-${s.id}`, label(s), headWidth, buttons, suggestionHint(s), undefined, savingShade(netSaving(s))))
    }
  }
  // Made scripts not used within the scan's 30 days: Remove hands the id to make-script's remove mode.
  if (scriptSuggestions !== undefined && unusedScripts.length > 0) {
    body.push(spacer('gap-tools-unused'), heading('head-tools-unused', 'Unused scripts'))
    const name = (u: Unused): string => u.path.split('/').pop() ?? u.path
    const nameWidth = labelWidth(unusedScripts.map(name), HEAD_MAX)
    for (const u of unusedScripts) {
      const remove = action(`tools-remove-${u.id}`, removeLabel(u.id), nameWidth, () => pressRemove($, u.id))
      body.push(gridRow(`tools-unused-${u.id}`, name(u), nameWidth, withMore(remove, `tools-unused-${u.id}-more`, () => unusedDetail(u)), `${u.uses} uses · last ${u.last_used ?? 'never'}`))
      if (removeLabel(u.id) === 'Confirm')
        body.push(
          <Text key={`tools-unused-${u.id}-ask`} color="yellow" wrap="truncate-end">
            {REMOVE_ASK}
          </Text>,
        )
    }
  }
  // The report exports: two files per press, the error in the hint and a toast; the newest report
  // of the kind (any session, any host) is the row's last run, read again once a press ends.
  body.push(spacer('gap-tools-reports'), heading('head-tools-reports', 'Reports'))
  for (const one of reports) {
    const state = reportState(one.kind)
    const last = lastReports?.[one.kind] ?? null
    const shown = reportCells(one.kind, state, last)
    const redraw = (): void => {
      if (!reportState(one.kind).running) lastReports = undefined
      bump($, 'panel')
    }
    // A written report goes straight on to Investigate: one press runs and investigates.
    const press = (): void =>
      void runReport($, one.kind, one.make, redraw)
        .then(async path => (path === undefined ? undefined : investigate($, reportDetail(one.label, path, await $.fs.read(path).catch(() => undefined)))))
        .catch((err: unknown) => logError($, `deck: ${one.label}: ${err}`))
    const control = state.running ? textCell(shown.shown, width) : action(`tools-report-${one.kind}`, shown.shown, width, press)
    // View shows the human .md, read at the press.
    const reportControl = last === null ? control : withView(control, `tools-report-${one.kind}-more`, async () => reportDetail(one.label, last.path, await $.fs.read(last.path).catch(() => undefined)))
    body.push(gridRow(`tools-report-${one.kind}`, one.label, width, reportControl, shown.hint))
  }
}
