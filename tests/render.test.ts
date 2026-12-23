import { expect, test } from 'claude-code/testing'

import type { Row } from '../types'
import { clip, isShown, partsOf, renderLines, rowsFor } from '../hooks/render'
import { clock } from '../hooks/timing'

const T0 = Date.parse('2026-12-17T10:00:00.000Z')
const S = 1_000

function row(fields: Partial<Row>): Row {
  return {
    id: 'r1',
    title: 'Run the topic API tests',
    startedAt: T0,
    estimateS: 40,
    reading: null,
    ...fields,
  }
}


test('elapsed and estimated times read as m:ss', () => {
  expect(clock(24)).toBe('0:24')
  expect(clock(730)).toBe('12:10')
  expect(clock(3725)).toBe('1:02:05')
})

test('before any figure the bar is all light fill, on elapsed time against the estimate, with ~', () => {
  expect(partsOf(row({}), T0 + 24 * S)).toEqual({ title: 'Run the topic API tests', bar: '▓▓▓▓▓▓░░░░', detail: '0:24 / ~0:40' })
  // nothing to count yet leaves it as it was
  expect(partsOf(row({ reading: { at: T0 + 5 * S } }), T0 + 10 * S)).toEqual({ title: 'Run the topic API tests', bar: '▓▓▓░░░░░░░', detail: '0:10 / ~0:40' })
})

test('a prediction never fills the last cell: over its estimate the bar holds one short and says how far over', () => {
  expect(partsOf(row({}), T0 + 55 * S)).toEqual({ title: 'Run the topic API tests', bar: '▓▓▓▓▓▓▓▓▓░', detail: '0:55 / ~0:40 · 0:15 over' })
})

const EVAL = row({ title: 'Run the baseline eval', estimateS: 600, reading: { count: { done: 3100, total: 5000 }, fraction: 0.62, at: T0 + 730 * S } })

test('a figure fills the bar solid; between figures the light fill runs on at the pace so far, where that is slower than the estimate, and the text keeps the measured figure', () => {
  // 62% in 730s: the other 38% at that pace take 447s
  expect(partsOf(EVAL, T0 + 730 * S)).toEqual({ title: 'Run the baseline eval', bar: '██████░░░░', detail: '3100/5000 · 12:10, 7:27 left' })
  // 120s on, the prediction is at 72%
  expect(partsOf(EVAL, T0 + 850 * S)).toEqual({ title: 'Run the baseline eval', bar: '██████▓░░░', detail: '3100/5000 · 14:10, 5:27 left' })
})

test('after a coarse monitor jumps early, the light fill runs no faster than the estimate, and stops one cell short without a time left', () => {
  // half done after 100s of an estimated 600s: the estimate's pace is the slower
  const jumped = row({ estimateS: 600, reading: { count: { done: 1, total: 2 }, fraction: 0.5, at: T0 + 100 * S } })
  expect(partsOf(jumped, T0 + 110 * S)).toEqual({ title: 'Run the topic API tests', bar: '█████░░░░░', detail: '1/2 · 1:50, ~4:50 left' })
  expect(partsOf(jumped, T0 + 160 * S).bar).toBe('█████▓░░░░')
  expect(partsOf(jumped, T0 + 500 * S)).toEqual({ title: 'Run the topic API tests', bar: '█████▓▓▓▓░', detail: '1/2 · 8:20' })
})

test('a new figure moves the solid part; a prediction that ran ahead of it shrinks back', () => {
  const ahead = row({ estimateS: 200, reading: { count: { done: 1, total: 2 }, fraction: 0.5, at: T0 + 100 * S } })
  expect(partsOf(ahead, T0 + 180 * S).bar).toBe('█████▓▓▓▓░')
  const caught = { ...ahead, reading: { count: { done: 6, total: 10 }, fraction: 0.6, at: T0 + 180 * S } }
  expect(partsOf(caught, T0 + 180 * S).bar).toBe('██████░░░░')
})

test('a monitor that reads every second shows no light fill', () => {
  const fast = row({ estimateS: 100, reading: { count: { done: 42, total: 100 }, fraction: 0.42, at: T0 + 99 * S } })
  expect(partsOf(fast, T0 + 100 * S).bar).toBe('████░░░░░░')
})

test('a figure of zero, or one read at the start, leaves the pace to the estimate, and the time left says so with ~', () => {
  const zero = row({ estimateS: 1200, reading: { count: { done: 0, total: 500 }, fraction: 0, at: T0 + 10 * S } })
  expect(partsOf(zero, T0 + 120 * S)).toEqual({ title: 'Run the topic API tests', bar: '▓░░░░░░░░░', detail: '0/500 · 2:00, ~18:00 left' })
  expect(partsOf(row({ estimateS: 1200, reading: { count: { done: 45, total: 100, isPercent: true }, fraction: 0.45, at: T0 } }), T0 + 60 * S).detail).toBe('45% · 1:00, ~10:00 left')
})

test('a command estimated under 30s shows only once it has run 30s; a longer one from the start', () => {
  const quick = row({ estimateS: 5 })
  expect(isShown(quick, T0 + 29 * S)).toBe(false)
  expect(isShown(quick, T0 + 30 * S)).toBe(true)
  expect(isShown(row({ estimateS: 30 }), T0)).toBe(true)
})

test("each view draws its own rows: the main conversation's, or one subagent's", () => {
  const rows = [row({ id: 'main' }), row({ id: 'sub', agentId: 'a1' }), row({ id: 'quick', estimateS: 2 })]
  expect(rowsFor(rows, T0 + S).map(one => one.id)).toEqual(['main'])
  expect(rowsFor(rows, T0 + S, 'a1').map(one => one.id)).toEqual(['sub'])
})

test('rows line their bars up, as the spec draws them', () => {
  const rows = [
    row({}),
    row({ id: 'r2', title: 'Build the index', estimateS: 240 }),
  ]
  expect(renderLines(rows, T0 + 24 * S, 80)).toEqual(['Run the topic API tests  ▓▓▓▓▓▓░░░░  0:24 / ~0:40', 'Build the index          ▓░░░░░░░░░  0:24 / ~4:00'])
})

test('at most five rows, then +n more', () => {
  const rows = Array.from({ length: 8 }, (_, i) => row({ id: `r${i}`, title: `Command ${i}` }))
  const lines = renderLines(rows, T0 + S, 80)
  expect(lines).toHaveLength(6)
  expect(lines[4]).toMatch(/^Command 4/)
  expect(lines[5]).toBe('+3 more')
  expect(renderLines(rows, T0 + S, 80, 3)).toEqual([expect.stringMatching(/^Command 0/), expect.stringMatching(/^Command 1/), '+6 more'])
  expect(renderLines(rows.slice(0, 5), T0 + S, 80)).toHaveLength(5)
})

test('titles are cut first to fit the width, then the line itself', () => {
  const long = row({ title: 'Run every integration test against the staging database' })
  expect(renderLines([long], T0 + 24 * S, 50)).toEqual(['Run every integration t…  ▓▓▓▓▓▓░░░░  0:24 / ~0:40'])
  const [narrow = ''] = renderLines([long], T0 + 24 * S, 30)
  expect([...narrow]).toHaveLength(30)
  expect(narrow.endsWith('…')).toBe(true)
  expect(clip('abc', 5, true)).toBe('abc  ')
})

test('a finished row says how it went, and keeps its time', () => {
  expect(partsOf(row({ ended: { at: T0 + 42 * S, outcome: 'done' } }), T0 + 43 * S)).toEqual({ title: 'Run the topic API tests', bar: '██████████', detail: 'done · 0:42' })
  expect(partsOf(row({ ended: { at: T0 + 42 * S, outcome: 'failed' } }), T0 + 43 * S)).toEqual({ title: 'Run the topic API tests', detail: 'failed · 0:42' })
  expect(partsOf(row({ ended: { at: T0 + 42 * S, outcome: 'stopped' } }), T0 + 43 * S)).toEqual({ title: 'Run the topic API tests', detail: 'stopped · 0:42' })
  expect(isShown(row({ estimateS: 5, ended: { at: T0 + 3 * S, outcome: 'done' } }), T0 + 20 * S)).toBe(false)
})

test('never more lines than the room given: one line for several rows holds the first and the count', () => {
  const rows = Array.from({ length: 3 }, (_, i) => row({ id: `r${i}`, title: `Command ${i}` }))
  const [only, ...rest] = renderLines(rows, T0 + S, 60, 1)
  expect(rest).toEqual([])
  expect(only).toMatch(/^Command 0 .* · \+2 more$/)
  expect([...(only ?? '')].length).toBeLessThanOrEqual(60)
  expect(renderLines(rows, T0 + S, 60, 0)).toEqual([])
  expect(renderLines(rows, T0 + S, 60, 2)).toEqual([expect.stringMatching(/^Command 0/), '+2 more'])
  expect(renderLines([], T0, 60)).toEqual([])
})
