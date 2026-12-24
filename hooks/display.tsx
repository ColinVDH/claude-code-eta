import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { DisplayFrame, Row } from '../types'
import { SHOW_AFTER_S, renderLines, rowsFor } from './render'
import { DEFAULT_DISPLAY, type Display } from './settings'

const PANE = 'eta'
const PANE_TITLE = 'ETA'
const PANE_COLUMNS = 72
const PANE_IDLE_MS = 3_000

const DISPLAY = { plugin: 'eta', key: 'display' } as const
const display = atom(DISPLAY, { at: 0, rows: [] })
const paneClosed = atom({ plugin: 'eta', key: 'isPaneDismissed' } as const, false)

let chosen: Display = DEFAULT_DISPLAY
let showAfterS = SHOW_AFTER_S
let isPaneClosed = false
let wasShowing = false
let isPaneOpen = false
let idleSince: number | undefined

export function configureDisplay(display: Display, showAfter: number): void {
  chosen = display
  showAfterS = showAfter
}

/**
 * Hands the displays the commands to draw, once a second while any show and
 * once more as the last one goes, and opens the pane where it is the display.
 * Claude Code places the pane.
 *
 * :return: whether the pane is still open, to be closed by a later call
 */
export async function publish($: EngineInterface, now: number, rows: readonly Row[]): Promise<boolean> {
  const isShowing = rows.length > 0
  if (isShowing || wasShowing) {
    wasShowing = isShowing
    const frame: DisplayFrame = { at: now, rows: [...rows] }
    await $.state.set(DISPLAY, frame)
  }
  seatPane($, now, chosen === 'pane' && !isPaneClosed && rowsFor(rows, now, undefined, showAfterS).length > 0)

  return isPaneOpen
}

/**
 * Opens the pane once a command of the main conversation shows, and closes it a
 * few seconds after the last one goes.
 */
function seatPane($: EngineInterface, now: number, hasRows: boolean): void {
  idleSince = hasRows ? undefined : (idleSince ?? now)
  if (hasRows && !isPaneOpen) {
    isPaneOpen = true
    void $.ui.open({ id: PANE, title: PANE_TITLE, columns: PANE_COLUMNS }).catch(() => {
      isPaneOpen = false
    })
  } else if (isPaneOpen && idleSince !== undefined && now - idleSince >= PANE_IDLE_MS) {
    isPaneOpen = false
    void $.ui.close({ id: PANE }).catch(() => undefined)
  }
}

/**
 * Empties the rows drawn, which a copy of the module before a reload may have left.
 */
export async function clearDisplay($: EngineInterface, now: number): Promise<void> {
  wasShowing = false
  await $.state.set(DISPLAY, { at: now, rows: [] })
}

export async function loadPaneClosed($: EngineInterface): Promise<void> {
  isPaneClosed = await read($, paneClosed).catch(() => false)
}

export function registerDisplays(on: On): void {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (chosen !== 'band' || e.props.hasSurvey) {
      return next(e)
    }
    const frame = await read($, display)
    const lines = renderLines(rowsFor(frame.rows, frame.at, e.props.view.agentId, showAfterS), frame.at, e.props.bodyColumns, e.props.maxRows)
    if (lines.length === 0) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {lines.map(line => (
          <Text wrap="truncate">
            {line.map(({ text, color, isDim }) => (
              <Text color={color} dimColor={isDim}>
                {text}
              </Text>
            ))}
          </Text>
        ))}
      </Box>
    )
  })

  // the person's own status line keeps its rows, under the bars, which take only the rows left
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    if (chosen !== 'statusline') {
      return next(e)
    }
    const frame = await read($, display)
    const room = e.props.maxRows - (e.props.text === null ? 0 : e.props.text.split('\n').length)
    const lines = renderLines(rowsFor(frame.rows, frame.at, undefined, showAfterS), frame.at, e.props.columns, room)
    if (lines.length === 0) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {lines.map(line => (
          <Text wrap="truncate">
            {line.map(({ text, color, isDim }) => (
              <Text color={color} dimColor={isDim}>
                {text}
              </Text>
            ))}
          </Text>
        ))}
        {await next(e)}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const frame = await read($, display)
    const lines = renderLines(rowsFor(frame.rows, frame.at, e.props.view.agentId, showAfterS), frame.at, e.props.bodyColumns, e.props.placement === 'widget' ? 1 : e.props.scroll.bodyRows)
    if (lines.length === 0) {
      return (
        <Box>
          <Text dimColor>Nothing running</Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {lines.map(line => (
          <Text wrap="truncate">
            {line.map(({ text, color, isDim }) => (
              <Text color={color} dimColor={isDim}>
                {text}
              </Text>
            ))}
          </Text>
        ))}
      </Box>
    )
  })

  // a pane the person closed stays closed this session
  on('ui.close', { id: PANE }, async ($, e, next) => {
    const closed = await next(e)
    isPaneOpen = false
    if (e.origin.kind === 'person') {
      isPaneClosed = true
      await $.state.set({ plugin: 'eta', key: 'isPaneDismissed' }, true)
    }

    return closed
  }).catch(($, e, next) => next(e))
}
