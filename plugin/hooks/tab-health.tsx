// The health tab: deck's own checks (health-run.ts), the Claude Code
// sessions, the transcripts' errors and the doctor card (health-tab.ts), each read once per tab choice,
// the Doctor Prompt card (prompt-audit.ts) the same way, and the read-only Hooks matcher row.
import type { EngineInterface, RenderNode } from 'claude-code'

import { checkDetail, doctorDetail, errorsDetail, problemsDetail, recentErrorsDetail } from './detail'
import type { Detail } from './detail'
import { investigate, withHumanFile } from './detail-pane'
import { endedHint, readErrors } from './error-detail'
import type { ErrorGroupsRead } from './error-detail'
import { fit, labelWidth } from './grid'
import { healthDir, logError } from './health-log'
import { recentErrors } from './health-prereq'
import { deckRows, isIgnored, lastHealth } from './health-run'
import { doctorRows, errorRows, readSessions, refreshDoctor, runDoctor, sessionRows } from './health-tab'
import type { DoctorState, ErrorsRead, SessionsRead } from './health-tab'
import { matcherCheck } from './hooks-tab'
import type { MatcherFault } from './hooks-tab'
import { PANE } from './panel'
import type { Kit } from './panel-kit'
import { checkoutRoot, findingDetail, PROMPT_AUDIT_COMMAND, promptAuditRows, readPromptAudit, scopeNow } from './prompt-audit'
import type { PromptAuditRead, ScopeNow } from './prompt-audit'
import { bump } from './redraw'
import { runAtRoot } from './run'
import { fillPrompt } from './tools-tab'

// The health tab's Sessions rows: the read of `claude agents --json` when the tab was last chosen
// (the read's own error value covers a failure; undefined: not read yet) and this session's id,
// and whether that read is on the way.
let sessionsInfo: { read: SessionsRead; ownId: string | undefined } | undefined
let sessionsReading = false

// The health tab's Errors rows: the scan of the transcripts' last 7 days as read when the tab was
// last chosen (the read's own error value covers a failure; undefined: not read yet), the same
// days' errors grouped by message (error-detail.ts, the count buttons' detail and the ended hint)
// from the same read, and whether that read is on the way.
let errorsInfo: ErrorsRead | undefined
let errorGroups: ErrorGroupsRead | undefined
let errorsReading = false
// Bumped by each tab choice: a read started before it lands into nothing.
let healthGeneration = 0

// The health tab's Doctor card: the newest doctor source (deck's cache or the newest audit run's
// doctor.txt) as read when the tab was last chosen (undefined: not read yet), with a failed run's
// reason. doctorBusy is true from a refresh's start or a Run press to its end, so one doctor runs at
// a time and a tab press during it keeps the state; doctorRunning is true while a `claude doctor`
// run is on — a source older than a day at tab choice, or the Run button; never on a draw.
let doctorInfo: DoctorState | undefined
let doctorBusy = false
let doctorRunning = false

// The health tab's Doctor Prompt card: the newest prompt-audit run of this checkout (prompt-audit.ts)
// and the fresh scope.py snapshot the due check compares, as read when the tab was last chosen
// (undefined: not read yet), and whether that read is on the way. A Run starts the skill in a tab
// (fillPrompt), never here, so the read is the tab choice's, not the Run press's.
let promptRead: PromptAuditRead | undefined
let promptNow: ScopeNow | undefined
let promptReading = false

// The read error when even the session folder cannot be learned: no root, no run to read.
const PROMPT_ROOT_ERROR = 'the session folder could not be read'

const MATCHERS_HINT = "read-only; other plugins' hooks.json not read"
let matcherFindings: MatcherFault[] | null | undefined
let matcherReading = false

/** A tab choice reads the sessions, the errors, (no doctor run on) the doctor source, the prompt-audit read and the matchers again. */
export function clearHealth(): void {
  sessionsInfo = undefined
  errorsInfo = undefined
  errorGroups = undefined
  healthGeneration++
  if (!doctorBusy) doctorInfo = undefined
  promptRead = undefined
  promptNow = undefined
  matcherFindings = undefined
}

/** The health tab's rows. */
export function drawHealth($: EngineInterface, kit: Kit): void {
  const { Box, body, config, gridRow, heading, spacer, own, textCell, action, opens, investigates, withView } = kit
  // Read once per tab choice, not on every redraw, the way the tools tab reads its last scan.
  if (sessionsInfo === undefined && !sessionsReading) {
    sessionsReading = true
    const generation = healthGeneration
    void Promise.all([readSessions($), $.session.id().catch(() => undefined)])
      .then(([result, ownId]) => {
        if (generation === healthGeneration) sessionsInfo = { read: result, ownId }
      })
      .finally(() => {
        sessionsReading = false
        bump($, 'panel')
      })
  }
  const rows = sessionsInfo === undefined ? [{ key: 'health-live', label: 'Live', cell: '…', hint: '' }] : sessionRows(sessionsInfo.read, sessionsInfo.ownId, Date.now())
  // The Errors card, under Sessions; the three cards share one label column, so its width
  // spans every health row.
  if (errorsInfo === undefined && !errorsReading) {
    errorsReading = true
    const generation = healthGeneration
    void readErrors($)
      .catch((err: unknown) => ({ counts: { error: String(err) }, groups: { error: String(err) } }))
      .then(read => {
        if (generation !== healthGeneration) return
        errorsInfo = read.counts
        errorGroups = read.groups
      })
      .finally(() => {
        errorsReading = false
        bump($, 'panel')
      })
  }
  const errRows = errorsInfo === undefined ? [{ key: 'health-errors', label: 'Errors', cell: '…', hint: '' }] : errorRows(errorsInfo)
  // The Doctor card, under Errors: `claude doctor` never runs on a draw — a refresh reads the
  // two sources and runs it in the background only when the newer one is older than a day;
  // the Run button runs it at once.
  if (doctorInfo === undefined && !doctorBusy) {
    doctorBusy = true
    void refreshDoctor($, () => {
      doctorRunning = true
      bump($, 'panel')
    })
      .then(state => (doctorInfo = state))
      .finally(() => {
        doctorBusy = false
        doctorRunning = false
        bump($, 'panel')
      })
  }
  const docRows = doctorRows(doctorInfo, doctorRunning)
  // The Doctor Prompt card, under Doctor: the newest audit run of this checkout and the fresh
  // scope snapshot, read once per tab choice, never per draw; every failure is an error value
  // promptAuditRows turns into rows, so no read error throws out of the draw.
  if (promptRead === undefined && !promptReading) {
    promptReading = true
    void checkoutRoot($)
      .catch(() => '')
      .then(root => {
        // No session folder, no checkout: every row says so, and neither read starts.
        if (root === '') {
          promptRead = { error: PROMPT_ROOT_ERROR }
          promptNow = { error: PROMPT_ROOT_ERROR }
          return
        }
        return Promise.all([readPromptAudit($, root), scopeNow($, root)]).then(([read, now]) => {
          promptRead = read
          promptNow = now
        })
      })
      .catch(() => {
        if (promptRead === undefined) promptRead = { error: PROMPT_ROOT_ERROR }
        if (promptNow === undefined) promptNow = { error: PROMPT_ROOT_ERROR }
      })
      .finally(() => {
        promptReading = false
        bump($, 'panel')
      })
  }
  const promptRows = promptAuditRows(promptRead, promptNow, false)
  // The Deck card, first: the shared health run's kept result, no read here.
  const deck = deckRows(lastHealth())
  const width = labelWidth(
    [...deck, ...rows, ...errRows, ...docRows, ...promptRows].map(row => row.label).concat('Matchers', ...(matcherFindings ?? []).map(one => `${one.event}[${one.index}]`)),
  )
  // Each card's heading right above its rows; the rows of all five share one grid column.
  body.push(heading('head-health-deck', 'Deck'))
  // The Errors row's problem opens the interval's errors.jsonl lines (the ones errorsCheck counted).
  const recentErrorsMore = async (): Promise<Detail> => {
    const folder = await healthDir($)
    const ran = await runAtRoot($, ['tail', '-n', '1000', `${folder}/errors.jsonl`], { timeoutMs: 5000 })
    const entries = recentErrors(ran.exitCode === 0 ? ran.stdout : '', lastHealth()?.time ?? Date.now(), Number(config.values['health.intervalMin']))
    const check = lastHealth()?.checks.find(one => one.id === 'errors.recent')
    return withHumanFile($, recentErrorsDetail(entries, check !== undefined && isIgnored(check)), `${folder}/errors-recent.md`, `${folder}/errors.jsonl`)
  }
  // Every problem at once, only while there is one: the same press as a row's Investigate.
  const problems = deck.filter(row => row.check.status === 'problem' && !isIgnored(row.check))
  if (problems.length > 0)
    body.push(
      gridRow(
        'health-deck-all',
        'Problems',
        width,
        investigates('health-deck-all-investigate', () => problemsDetail(problems), 'Investigate all'),
        `${problems.length} problem${problems.length === 1 ? '' : 's'} in one prompt`,
      ),
    )
  // A problem row: its cell opens the problem as a person reads it, Investigate hands that to a new Claude.
  for (const row of deck) {
    const detail = row.check.id === 'errors.recent' ? recentErrorsMore : () => checkDetail(row.label, row.check, isIgnored(row.check))
    const control =
      row.check.status === 'problem' ? (
        <Box flexDirection="row" gap={1}>
          {opens(`${row.key}-open`, fit(row.cell, own(row.cell, '', width)), detail)}
          {investigates(`${row.key}-investigate`, detail)}
        </Box>
      ) : (
        textCell(row.cell, width)
      )
    body.push(gridRow(row.key, row.label, width, control, row.hint))
  }
  body.push(spacer('gap-health'), heading('head-health', 'Sessions'))
  for (const row of rows) body.push(gridRow(row.key, row.label, width, textCell(row.cell, width), row.hint))
  body.push(spacer('gap-health-errors'), heading('head-health-errors', 'Errors (7 days)'))
  // A kind's count opens its messages (errors-<kind>); the ended row's hint is the newest one.
  const groups = errorGroups
  for (const row of errRows) {
    const kind = /^health-error-(.+)$/.exec(row.key)?.[1]
    if (kind === undefined || groups === undefined) {
      body.push(gridRow(row.key, row.label, width, textCell(row.cell, width), row.hint))
      continue
    }
    const count = opens(`${row.key}-count`, fit(row.cell, own(row.cell, '', width)), () => errorsDetail(groups, kind, row.label))
    body.push(gridRow(row.key, row.label, width, count, (kind === 'ended' ? endedHint(groups) : undefined) ?? row.hint))
  }
  body.push(spacer('gap-health-doctor'), heading('head-health-doctor', 'Doctor'))
  // The Checked row's View shows the parse the card drew from.
  const doctor = doctorInfo
  for (const row of docRows) {
    const run =
      row.run === true
        ? action('health-doctor-run', 'Run', width, () => {
            if (doctorBusy) return
            doctorBusy = true
            doctorRunning = true
            bump($, 'panel')
            void runDoctor($)
              .then(read => {
                if ('error' in read && doctorInfo !== undefined) doctorInfo = { ...doctorInfo, fail: read.error }
                else doctorInfo = { read }
                // A fresh result goes straight on to Investigate: one press runs and investigates.
                if (!('error' in read)) void investigate($, doctorDetail(read)).catch((err: unknown) => logError($, `deck: Doctor: ${err}`))
              })
              .finally(() => {
                doctorBusy = false
                doctorRunning = false
                bump($, 'panel')
              })
          })
        : undefined
    const control = run === undefined ? textCell(row.cell, width) : doctor === undefined ? run : withView(run, 'health-doctor-more', () => doctorDetail(doctor.read))
    // The Run button holds the control column, so the source time goes first in the hint.
    body.push(gridRow(row.key, row.label, width, control, row.run === true ? [row.cell, row.hint].filter(one => one !== '').join(' · ') : row.hint))
  }
  // The Doctor Prompt card, directly after Doctor: Run starts the audit in a tab (tools-tab's
  // fillPrompt), a finding row's View and Investigate open its detail, the other rows are text.
  body.push(spacer('gap-health-prompt'), heading('head-health-prompt', 'Doctor Prompt'))
  const findings = promptRead !== undefined && 'findings' in promptRead ? promptRead.findings.findings : []
  for (const row of promptRows) {
    const id = /^health-prompt-finding-(.+)$/.exec(row.key)?.[1]
    const finding = id === undefined ? undefined : findings.find(one => one.id === id)
    let control: RenderNode = textCell(row.cell, width)
    if (row.run === true)
      control = action('health-prompt-run', 'Run', width, () => void fillPrompt($, PANE.id, `/${PROMPT_AUDIT_COMMAND}`))
    // The -more tail is withView's: it names the Investigate button `-investigate` beside it.
    else if (finding !== undefined) control = withView(control, `health-prompt-${finding.id}-more`, () => findingDetail(finding))
    // Like Doctor, the Run button holds the control column, so the run time and model go first in the hint.
    body.push(gridRow(row.key, row.label, width, control, row.run === true ? [row.cell, row.hint].filter(one => one !== '').join(' · ') : row.hint))
  }
  // The Hooks card, last: the read-only Matchers row.
  body.push(spacer('gap-health-hooks'), heading('head-health-hooks', 'Hooks'))
  const shownMatchers = matcherFindings === undefined ? '…' : matcherFindings === null ? '-' : matcherFindings.length === 0 ? 'ok' : `${matcherFindings.length} bad`
  // Read-only: the hook matchers of the user's and this project's settings files (matcherFaults).
  if (matcherFindings === undefined && !matcherReading) {
    matcherReading = true
    void Promise.all([$.session.cwd(), $.env.get('HOME')])
      .then(([cwd, home]) =>
        matcherCheck($, cwd).then(found => found.map(one => ({ ...one, file: home && one.file.startsWith(`${home}/`) ? `~${one.file.slice(home.length)}` : one.file }))),
      )
      .then(found => (matcherFindings = found))
      // A failed read shows '-', never 'ok', and is not retried on every redraw.
      .catch(() => (matcherFindings = null))
      .finally(() => {
        matcherReading = false
        bump($, 'panel')
      })
  }
  body.push(gridRow('hooks-matchers', 'Matchers', width, textCell(shownMatchers, width), matcherFindings ? MATCHERS_HINT : ''))
  for (const [at, one] of (matcherFindings ?? []).entries())
    body.push(gridRow(`hooks-matcher-${at}`, `${one.event}[${one.index}]`, width, textCell(one.rule, width), `${one.file}: "${one.matcher}"`))
}
