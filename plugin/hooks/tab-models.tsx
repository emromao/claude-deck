// The models tab: the job, the page server and the publish copy (model-econ.ts) and the last run, then the model
// economics chart (model-econ-chart.ts) from the job's extract, its legend and key, then the tab's setting rows.
import type { EngineInterface } from 'claude-code'

import { cut, fit, labelWidth, NOTE_MAX } from './grid'
import { logError } from './health-log'
import { DECK_LIST } from './list'
import { ARTIFACT_COMMAND, jobStatus, keyCommandOf, openHtml, publishCopy, readExtract, serveLines, startJob, statusText } from './model-econ'
import type { Extract } from './model-econ'
import { brailleChart, columnMajor, FAMILY_COLORS, PARETO_COLOR, QUADRANT_COLOR, tickText } from './model-econ-chart'
import type { ChartMetric } from './model-econ-chart'
import { marked, PANE, rowsOf } from './panel-kit'
import type { Kit } from './panel-kit'
import { bump } from './redraw'
import { runSkill } from './tools-tab'

// The models tab: the extract, job.log and the clock as read when the tab was last chosen (undefined: not
// read yet), whether that read is on the way, the chart's metric, range and kind (kept across tab choices),
// whether the Artifact row awaits its Confirm, and the last press's result lines under the buttons (the pane
// holds toasts until it closes); a tab choice clears all but the chart's choices.
let modelsInfo: { extract: Extract | undefined; status: string; now: number } | undefined
let modelsReading = false
let modelsView = { metric: 'cost', range: 'all', kind: 'all' }
let modelsConfirm = false
let modelsOut: { lines: string[]; problem: boolean } | undefined
/** The braille chart's rows, the X axis line under them. */
export const MODELS_ROWS = 12
const MODELS_CHOICES: Readonly<Record<'metric' | 'range' | 'kind', readonly string[]>> = {
  metric: ['cost', 'time', 'tokens'],
  range: ['7d', '30d', '90d', 'all'],
  kind: ['all', 'main', 'subagent', 'claude -p'],
}
export const ARTIFACT_ASK = 'Publish to claude.ai? The copy has no grade reasons.'
// The legend under the chart, the page's: the quadrant, the Pareto line and one colour per family.
const MODELS_LEGEND: readonly { text: string; color: string }[] = [
  { text: '⠒⠒ Most attractive quadrant', color: QUADRANT_COLOR },
  { text: '⠒⠒ Pareto line', color: PARETO_COLOR },
  ...Object.entries(FAMILY_COLORS).map(([family, color]) => ({ text: `⠛ ${family === 'glm' ? 'GLM' : family.charAt(0).toUpperCase() + family.slice(1)}`, color })),
]

/** A tab choice reads the extract again and clears the Artifact's Confirm and the press's lines; the chart's choices stay. */
export function clearModels(): void {
  modelsInfo = undefined
  modelsConfirm = false
  modelsOut = undefined
}

/** The models tab's rows. */
export function drawModels($: EngineInterface, kit: Kit): void {
  const { Text, body, config, gridRow, heading, problemRow, action, pick, optionRows, drawRows } = kit
  // Read once per tab choice, not on every redraw, the way the tools tab reads its last scan.
  if (modelsInfo === undefined && !modelsReading) {
    modelsReading = true
    void Promise.all([readExtract($), jobStatus($), $.clock.now()])
      .then(([extract, status, now]) => (modelsInfo = { extract, status, now }))
      // A failed read (no HOME) shows no extract and no run, and is not retried on every redraw.
      .catch(() => (modelsInfo = { extract: undefined, status: '', now: 0 }))
      .finally(() => {
        modelsReading = false
        bump($, 'panel')
      })
  }
  // A press's result lines under the buttons; its failure in red and the error log.
  const show = (lines: string[], problem = false): void => {
    modelsOut = { lines, problem }
    bump($, 'panel')
  }
  const failed =
    (what: string) =>
    (err: unknown): void => {
      logError($, `deck: ${what}: ${err}`)
      show([`${what}: ${err instanceof Error ? err.message : String(err)}`], true)
    }
  const bind = String(config.values['models.bind'] ?? '127.0.0.1')
  const settingRows = rowsOf(DECK_LIST, config.values, 'models')
  const choices = [
    { key: 'metric', label: 'Metric', hint: 'per task: cost, time or output tokens' },
    { key: 'range', label: 'Range', hint: '7, 30 or 90 days, or all time' },
    { key: 'kind', label: 'Kind', hint: 'all, main, subagent or claude -p sessions' },
  ] as const
  // One grid for the tab: the chart's choices, the outputs and the setting rows.
  const width = labelWidth([...choices.map(one => one.label), 'Refresh', 'HTML file', 'HTTP server', 'Artifact', ...settingRows.map(one => one.label)])
  const refresh = (): void => void startJob($, true).then(() => show(['the job started: choose the tab again for its result']), failed('the model economics job'))
  const html = (): void =>
    void openHtml($).then(path => {
      $.ui.toast(`deck: the page: ${path}`)
      show([path])
    }, failed('the page'))
  const server = (): void =>
    void serveLines($, bind).then(lines => {
      $.ui.toast(`deck: the page server: ${lines.join('  ')}`)
      show(lines)
    }, failed('the page server'))
  // Publishing sends the page to claude.ai: the first press asks, the Confirm writes the copy and runs the skill.
  const artifact = (): void => {
    modelsConfirm = !modelsConfirm
    bump($, 'panel')
    if (!modelsConfirm) void publishCopy($).then(() => runSkill($, PANE.id, ARTIFACT_COMMAND), failed('the publish copy'))
  }
  body.push(heading('head-models-actions', 'Actions'))
  body.push(gridRow('models-row-refresh', 'Refresh', width, action('models-refresh', 'Run', width, refresh), "the job now, past this hour's stamp"))
  body.push(gridRow('models-row-html', 'HTML file', width, action('models-html', 'Open', width, html), 'model-econ.html; opened with a display'))
  body.push(gridRow('models-row-server', 'HTTP server', width, action('models-server', 'Start', width, server), `on ${bind}; stops after 30 min idle`))
  body.push(gridRow('models-row-artifact', 'Artifact', width, action('models-artifact', modelsConfirm ? 'Confirm' : 'Publish', width, artifact), 'publishes a copy to claude.ai'))
  if (modelsConfirm)
    body.push(
      <Text key="models-confirm" color="yellow" wrap="truncate-end">
        {ARTIFACT_ASK}
      </Text>,
    )
  for (const [at, line] of (modelsOut?.lines ?? []).entries())
    body.push(
      modelsOut?.problem ? (
        problemRow(`models-out-${at}`, line)
      ) : (
        <Text key={`models-out-${at}`} dimColor wrap="truncate-end">
          {cut(line, NOTE_MAX)}
        </Text>
      ),
    )
  const status = modelsInfo === undefined ? '…' : statusText(modelsInfo.status, keyCommandOf(config.values) !== '', modelsInfo.now)
  body.push(
    // A run's error or the last grade error (statusText) is a problem.
    status.includes(' · last error: ') ? (
      problemRow('models-status', status)
    ) : (
      <Text key="models-status" dimColor wrap="truncate-end">
        {cut(status, NOTE_MAX)}
      </Text>
    ),
  )
  const metric = modelsView.metric as ChartMetric
  // The key's rows, drawn under the legend.
  let keyRows: typeof body = []
  body.push(heading('head-models', 'Chart'))
  if (modelsInfo?.extract === undefined) {
    body.push(
      <Text key="models-none" dimColor wrap="truncate-end">
        {modelsInfo === undefined ? '…' : 'no extract.json yet: press Refresh, then choose the tab again'}
      </Text>,
    )
  } else {
    const shownKind = modelsInfo.extract.ranges[modelsView.range]?.[modelsView.kind]
    // A point with no AA score is the page table's only; brailleChart drops a point with no positive x.
    const points = (shownKind?.points ?? []).flatMap(one => (one.y === null ? [] : [{ id: one.id, family: one.family, name: one.name, label: one.label, n: one.n, x: one[`${metric}_mean`], y: one.y }]))
    const corner = shownKind?.quadrant?.[metric]
    const chart = brailleChart(points, shownKind?.pareto?.[metric] ?? [], { x: corner?.x ?? 0, y: corner?.y ?? 0 }, NOTE_MAX, MODELS_ROWS, metric)
    // One Text per run of cells in one colour.
    const colorRow = (key: string, line: string, colors: (string | undefined)[] | undefined) => {
      const runs: { color: string | undefined; text: string }[] = []
      Array.from(line).forEach((char, col) => {
        const color = colors?.[col]
        const last = runs[runs.length - 1]
        if (last !== undefined && last.color === color) last.text += char
        else runs.push({ color, text: char })
      })
      return (
        <Text key={key} wrap="truncate-end">
          {runs.map((run, at) =>
            run.color === undefined ? (
              run.text
            ) : (
              <Text key={`${key}-${at}`} color={run.color}>
                {run.text}
              </Text>
            ),
          )}
        </Text>
      )
    }
    chart.lines.forEach((line, row) => body.push(colorRow(`models-chart-${row}`, line, chart.colors[row])))
    // The key under the legend, two entries a row read down the left column, then the right: the letter in its
    // family colour, then model, effort, x, index score and tasks.
    const half = Math.floor(NOTE_MAX / 2)
    const entries = chart.key.map(({ letter, id }) => {
      const one = points.find(p => p.id === id)!
      const text = fit(`${letter} ${one.name} ${one.label}  ${tickText(one.x, metric)}  ${one.y}  n=${one.n}`, half)
      return { text, colors: [FAMILY_COLORS[one.family], ...new Array<undefined>(half - 1).fill(undefined)] }
    })
    keyRows = columnMajor(entries).map((pair, row) => {
      const shown = pair.filter(one => one !== undefined)
      return colorRow(`models-key-${row}`, shown.map(one => one.text).join(''), shown.flatMap(one => one.colors))
    })
  }
  body.push(
    <Text key="models-legend" wrap="truncate-end">
      {MODELS_LEGEND.map((one, at) => (
        <Text key={`models-legend-${at}`} color={one.color}>
          {`${at === 0 ? '' : '  '}${one.text}`}
        </Text>
      ))}
    </Text>,
  )
  body.push(...keyRows)
  body.push(heading('head-models-settings', 'Settings'))
  // A choice opens its list under its row; a pick sets the chart's view.
  for (const one of choices) {
    const value = modelsView[one.key]
    body.push(gridRow(`models-row-${one.key}`, one.label, width, pick(`models-${one.key}`, value, width, `models-${one.key}`), one.hint))
    optionRows(`models-${one.key}`, marked(MODELS_CHOICES[one.key], value), width, choice => {
      modelsView = { ...modelsView, [one.key]: choice }
      bump($, 'panel')
    })
  }
  drawRows(settingRows, width)
}
