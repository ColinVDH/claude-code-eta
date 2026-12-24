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
 * A run of a line's text drawn in one style.
 */
export type Span = { text: string; color?: 'success' | 'warning' | 'error'; isDim?: true }
export type Line = readonly Span[]

/**
 * A row's columns: its title, its bar (none for one that failed or was stopped),
 * the measured count, the time run, and the time left or how it went.
 */
type Columns = { title: string; bar?: { solid: string; rest: string }; count: string; elapsed: string; status: Span }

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
 * A bar: solid up to what was measured, then light up to the prediction. Only a
 * command measured as complete fills the last cell.
 */
function bar(measured: number, predicted: number): { solid: string; rest: string } {
  const solid = measured >= 1 ? BAR_CELLS : Math.min(BAR_CELLS - 1, Math.round(Math.max(0, measured) * BAR_CELLS))
  const light = Math.max(0, Math.min(BAR_CELLS - 1, Math.round(predicted * BAR_CELLS)) - solid)

  return { solid: '█'.repeat(solid), rest: '▓'.repeat(light) + '░'.repeat(BAR_CELLS - solid - light) }
}

function countText(count: { done: number; total: number; isPercent?: true }): string {
  return count.isPercent === true ? `${Math.round(count.done)}%` : `${count.done}/${count.total}`
}

/**
 * Where a command is as best known now: what was last measured, and a prediction
 * from it at a pace no faster than either the pace so far (the measured share over
 * the time it took) or the estimate's, so a coarse monitor's early jump cannot
 * send it racing ahead. The prediction stops short of the end. Once the pace would
 * have reached the end and no reading says so, there is no time left to give.
 */
function progressOf(row: Row, now: number): { measured: number; predicted: number; leftS?: number } {
  const measured = row.reading?.fraction ?? 0
  const readAt = row.reading?.fraction === undefined ? row.startedAt : row.reading.at
  const tookS = (readAt - row.startedAt) / 1000
  const measuredPace = measured > 0 && tookS > 0 ? measured / tookS : Infinity
  const pace = Math.min(measuredPace, 1 / Math.max(1, row.estimateS))
  // with nothing measured yet, the estimate runs from the start
  const from = measured > 0 ? readAt : row.startedAt
  const reached = measured >= 1 ? 1 : measured + ((now - from) / 1000) * pace
  const predicted = Math.max(measured, Math.min(PREDICTION_CAP, reached))

  return { measured, predicted, ...(reached < 1 || measured >= 1 ? { leftS: (1 - reached) / pace } : {}) }
}

/**
 * How much longer a running command has: the time left, `?` where that is not
 * known, or how far it is over its estimate when nothing has been measured.
 */
function statusOf(row: Row, elapsedS: number, measured: number, leftS?: number): Span {
  const overS = elapsedS - row.estimateS
  if (measured === 0 && overS >= 1) {
    return { text: `${clock(overS)} over`, color: 'warning' }
  }

  return { text: `${leftS !== undefined ? clock(leftS) : measured === 0 ? clock(0) : '?'} left` }
}

/**
 * A row's columns. The bar is solid for what the monitor measured and light for
 * the best estimate since; the count is the measured one, never the predicted.
 */
function columnsOf(row: Row, now: number): Columns {
  const elapsedS = ((row.ended?.at ?? now) - row.startedAt) / 1000
  const title = row.title ?? UNTITLED
  const elapsed = clock(elapsedS)
  if (row.ended !== undefined) {
    const { outcome } = row.ended
    const color = outcome === 'done' ? 'success' : outcome === 'failed' ? 'error' : undefined

    return { title, ...(outcome === 'done' ? { bar: bar(1, 1) } : {}), count: '', elapsed, status: { text: outcome, ...(color === undefined ? {} : { color }) } }
  }
  const { measured, predicted, leftS } = progressOf(row, now)
  const count = row.reading?.count

  return { title, bar: bar(measured, predicted), count: count === undefined ? '' : countText(count), elapsed, status: statusOf(row, elapsedS, measured, leftS) }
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
 * Cuts a line to `width`, as `clip` does its text.
 */
function clipLine(line: Line, width: number): Line {
  const cut: Span[] = []
  let room = width
  for (const [i, span] of line.entries()) {
    const isLast = line.slice(i + 1).every(next => next.text === '')
    const size = [...span.text].length
    if (size < room || (size === room && isLast)) {
      cut.push(span)
      room -= size
      continue
    }
    // the ellipsis takes the last cell, whether this span or the next is cut
    cut.push({ ...span, text: `${[...span.text].slice(0, Math.max(0, room - 1)).join('')}…` })
    break
  }

  return cut
}

export function textOf(line: Line): string {
  return line.map(span => span.text).join('')
}

function widest(texts: readonly string[]): number {
  return Math.max(0, ...texts.map(text => [...text].length))
}

/**
 * The lines a display draws for its rows, at most `columns` wide and never more
 * than `maxLines`: in columns, with titles cut to one width and a column no row
 * fills left out, at most five rows, then `+n more` (on the last row's line where
 * there is room for one).
 */
export function renderLines(rows: readonly Row[], now: number, columns: number, maxLines = MAX_ROWS + 1): Line[] {
  if (maxLines < 1 || rows.length === 0) {
    return []
  }
  const isCut = rows.length > Math.min(MAX_ROWS, maxLines)
  const shown = isCut ? rows.slice(0, Math.max(1, Math.min(MAX_ROWS, maxLines - 1))) : rows
  const more = `+${rows.length - shown.length} more`
  const width = isCut && maxLines === 1 ? Math.max(1, columns - more.length - 2) : columns
  const cells = shown.map(row => columnsOf(row, now))
  const barWidth = cells.some(cell => cell.bar !== undefined) ? BAR_CELLS + 2 : 0
  const countWidth = widest(cells.map(cell => cell.count))
  const elapsedWidth = widest(cells.map(cell => cell.elapsed))
  const statusWidth = widest(cells.map(cell => cell.status.text))
  const restWidth = 2 + barWidth + (countWidth === 0 ? 0 : countWidth + 2) + elapsedWidth + 2 + statusWidth
  const longest = widest(cells.map(cell => cell.title))
  const titleWidth = Math.max(Math.min(longest, MIN_TITLE), Math.min(longest, width - restWidth))
  const lines = cells.map(({ title, bar, count, elapsed, status }) =>
    clipLine(
      [
        { text: `${clip(title, titleWidth, true)}  ` },
        ...(bar === undefined ? [{ text: ' '.repeat(barWidth) }] : [{ text: bar.solid }, { text: bar.rest, isDim: true } as const, { text: '  ' }]),
        { text: `${countWidth === 0 ? '' : `${count.padStart(countWidth)}  `}${elapsed.padStart(elapsedWidth)}  ` },
        { ...status, text: status.text.padStart(statusWidth) },
      ],
      width,
    ),
  )
  if (!isCut) {
    return lines
  }

  return maxLines === 1 ? [clipLine([...(lines[0] ?? []), { text: `  ${more}` }], columns)] : [...lines, [{ text: clip(more, columns) }]]
}
