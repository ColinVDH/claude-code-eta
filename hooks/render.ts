import type { Row } from '../types'
import type { Command } from './command'
import { clock } from './timing'

export const BAR_CELLS = 10
export const MAX_ROWS = 5
// the default: a command estimated under this shows only once it has run this long
export const SHOW_AFTER_S = 30
// a prediction stops short of the end, which only a measurement reaches
const PREDICTION_CAP = 0.99
// below this a title is cut no further, and the line is cut at the edge instead
const MIN_TITLE = 12
const UNTITLED = 'Shell command'

/**
 * A row's parts: its title, its bar (none for one that failed or was stopped) and
 * what follows the bar.
 */
export type RowParts = { title: string; bar?: string; detail: string }

/**
 * A command's row; none before it has started, or for one with no estimate, as
 * it has no progress to show.
 */
export function rowOf(command: Command): Row | undefined {
  const { progress } = command.annotation
  if (command.startedAt === undefined || progress.kind !== 'estimate') {
    return undefined
  }

  return {
    id: command.id,
    title: command.title,
    startedAt: command.startedAt,
    ...(command.agentId === undefined ? {} : { agentId: command.agentId }),
    estimateS: progress.estimateS,
    reading: command.reading ?? null,
    ...(command.ended === undefined ? {} : { ended: command.ended }),
  }
}

/**
 * Whether a row is drawn: a command estimated at `showAfterS` or more from its
 * start; a shorter one once it has run that long.
 */
export function isShown(row: Row, now: number, showAfterS = SHOW_AFTER_S): boolean {
  return row.estimateS >= showAfterS || (row.ended?.at ?? now) - row.startedAt >= showAfterS * 1000
}

/**
 * The rows one view draws: the main conversation's own, or one subagent's.
 */
export function rowsFor(rows: readonly Row[], now: number, agentId?: string, showAfterS = SHOW_AFTER_S): Row[] {
  return rows.filter(row => row.agentId === agentId && isShown(row, now, showAfterS))
}

/**
 * A bar: solid up to what was measured, then light up to the prediction, which
 * never fills the last cell.
 */
function bar(measured: number, predicted: number): string {
  const solid = Math.round(Math.min(1, Math.max(0, measured)) * BAR_CELLS)
  const light = Math.max(0, Math.min(BAR_CELLS - 1, Math.round(predicted * BAR_CELLS)) - solid)

  return '█'.repeat(solid) + '▓'.repeat(light) + '░'.repeat(BAR_CELLS - solid - light)
}

function countText(count: { done: number; total: number; isPercent?: true }): string {
  return count.isPercent === true ? `${Math.round(count.done)}%` : `${count.done}/${count.total}`
}

/**
 * Where a command is as best known now: what was last measured, and a prediction
 * from it at a pace no faster than either the pace so far (the measured share over
 * the time it took) or the estimate's, so a coarse monitor's early jump cannot
 * send it racing ahead. `isEstimated` says the estimate set the pace. The
 * prediction stops short of the end, and then gives no time left.
 */
export function progressOf(row: Row, now: number): { measured: number; predicted: number; leftS?: number; isEstimated: boolean } {
  const measured = row.reading?.fraction ?? 0
  const readAt = row.reading?.fraction === undefined ? row.startedAt : row.reading.at
  const tookS = (readAt - row.startedAt) / 1000
  const measuredPace = measured > 0 && tookS > 0 ? measured / tookS : undefined
  const pace = Math.min(measuredPace ?? Infinity, 1 / Math.max(1, row.estimateS))
  // with nothing measured yet, the estimate runs from the start
  const from = measured > 0 ? readAt : row.startedAt
  const predicted = Math.max(measured, Math.min(PREDICTION_CAP, measured + ((now - from) / 1000) * pace))

  return { measured, predicted, ...(predicted < PREDICTION_CAP ? { leftS: (1 - predicted) / pace } : {}), isEstimated: pace !== measuredPace }
}

/**
 * A row's parts: one bar, solid for what the monitor measured and light for the
 * best estimate since; before a figure, light alone, against the estimate. The
 * text gives the measured figure, never the predicted one, and the time left
 * at the same pace, with `~` while it rests on the estimate. A finished command
 * says how it went.
 */
export function partsOf(row: Row, now: number): RowParts {
  const elapsedS = ((row.ended?.at ?? now) - row.startedAt) / 1000
  const title = row.title ?? UNTITLED
  if (row.ended !== undefined) {
    const detail = `${row.ended.outcome} · ${clock(elapsedS)}`

    return row.ended.outcome === 'done' ? { title, bar: bar(1, 1), detail } : { title, detail }
  }
  const progress = progressOf(row, now)
  const count = row.reading?.count
  if (count === undefined) {
    const over = elapsedS - row.estimateS

    return { title, bar: bar(0, progress.predicted), detail: `${clock(elapsedS)} / ~${clock(row.estimateS)}${over >= 1 ? ` · ${clock(over)} over` : ''}` }
  }
  const fraction = row.reading?.fraction ?? 0
  const left = progress.leftS === undefined ? '' : `, ${progress.isEstimated ? '~' : ''}${clock(progress.leftS)} left`

  return { title, bar: bar(fraction, progress.predicted), detail: `${countText(count)} · ${clock(elapsedS)}${left}` }
}

/**
 * Cuts text to `width` with an ellipsis, and pads it out to `width` when asked.
 */
export function clip(text: string, width: number, isPadded = false): string {
  const chars = [...text]
  if (chars.length > width) {
    return `${chars.slice(0, Math.max(0, width - 1)).join('')}…`
  }

  return isPadded ? text + ' '.repeat(width - chars.length) : text
}

/**
 * The lines a display draws for its rows, at most `columns` wide and never more
 * than `maxLines`: titles cut to one width so the bars line up, at most five
 * rows, then `+n more` (on the last row's line where there is room for one).
 */
export function renderLines(rows: readonly Row[], now: number, columns: number, maxLines = MAX_ROWS + 1): string[] {
  if (maxLines < 1 || rows.length === 0) {
    return []
  }
  const isCut = rows.length > Math.min(MAX_ROWS, maxLines)
  const shown = isCut ? rows.slice(0, Math.max(1, Math.min(MAX_ROWS, maxLines - 1))) : rows
  const more = `+${rows.length - shown.length} more`
  const width = isCut && maxLines === 1 ? Math.max(1, columns - more.length - 3) : columns
  const parts = shown.map(row => partsOf(row, now))
  const widest = Math.max(0, ...parts.map(part => [...part.title].length))
  const detailWidth = Math.max(0, ...parts.map(part => (part.bar === undefined ? 0 : BAR_CELLS + 2) + [...part.detail].length))
  const titleWidth = Math.max(Math.min(widest, MIN_TITLE), Math.min(widest, width - 2 - detailWidth))
  const lines = parts.map(part => clip(`${clip(part.title, titleWidth, true)}  ${part.bar === undefined ? '' : `${part.bar}  `}${part.detail}`, width))
  if (!isCut) {
    return lines
  }

  return maxLines === 1 ? [clip(`${lines[0]} · ${more}`, columns)] : [...lines, clip(more, columns)]
}
