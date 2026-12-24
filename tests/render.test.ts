import { expect, test } from 'claude-code/testing'

import type { Row } from '../types'
import { clip, isShown, renderLines, rowsFor, textOf } from '../hooks/render'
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

function lines(...args: Parameters<typeof renderLines>): string[] {
  return renderLines(...args).map(textOf)
}

function drawn(one: Row, afterS: number): string {
  return lines([{ ...one, title: 'Test' }], T0 + afterS * S, 80).join('\n')
}

test('before any figure the bar is all light fill, and the time left is what the estimate leaves', () => {
  expect(drawn(row({}), 24)).toBe('Test  ▓▓▓▓▓▓░░░░  0:24  0:16 left')
  // nothing to count yet leaves it as it was
  expect(drawn(row({ reading: { at: T0 + 5 * S } }), 10)).toBe('Test  ▓▓▓░░░░░░░  0:10  0:30 left')
})

test('a prediction never fills the last cell: over its estimate the bar holds one short and says how far over', () => {
  expect(drawn(row({}), 39.8)).toBe('Test  ▓▓▓▓▓▓▓▓▓░  0:40  0:00 left')
  expect(drawn(row({}), 40.4)).toBe('Test  ▓▓▓▓▓▓▓▓▓░  0:40  0:00 left')
  expect(drawn(row({}), 55)).toBe('Test  ▓▓▓▓▓▓▓▓▓░  0:55  0:15 over')
})

const EVAL = row({ estimateS: 600, reading: { count: { done: 3100, total: 5000 }, fraction: 0.62, at: T0 + 730 * S } })

test('a figure fills the bar solid; between figures the light fill runs on at the pace so far, where that is slower than the estimate, and the text keeps the measured figure', () => {
  // 62% in 730s: the other 38% at that pace take 447s
  expect(drawn(EVAL, 730)).toBe('Test  ██████░░░░  3100/5000  12:10  7:27 left')
  // 120s on, the prediction is at 72%
  expect(drawn(EVAL, 850)).toBe('Test  ██████▓░░░  3100/5000  14:10  5:27 left')
})

test('after a coarse monitor jumps early, the light fill runs no faster than the estimate, and once it would have ended the time left is unknown', () => {
  // half done after 100s of an estimated 600s: the estimate's pace is the slower
  const jumped = row({ estimateS: 600, reading: { count: { done: 1, total: 2 }, fraction: 0.5, at: T0 + 100 * S } })
  expect(drawn(jumped, 110)).toBe('Test  █████░░░░░  1/2  1:50  4:50 left')
  expect(drawn(jumped, 160)).toBe('Test  █████▓░░░░  1/2  2:40  4:00 left')
  expect(drawn(jumped, 399)).toBe('Test  █████▓▓▓▓░  1/2  6:39  0:01 left')
  expect(drawn(jumped, 500)).toBe('Test  █████▓▓▓▓░  1/2  8:20  ? left')
})

test('a command measured as complete has no time left, however long it takes to end', () => {
  const complete = row({ reading: { count: { done: 2, total: 2 }, fraction: 1, at: T0 + 30 * S } })
  expect(drawn(complete, 30)).toBe('Test  ██████████  2/2  0:30  0:00 left')
  expect(drawn(complete, 90)).toBe('Test  ██████████  2/2  1:30  0:00 left')
})

test('the last cell stays empty until the command is measured as complete', () => {
  const nearly = (done: number) => row({ estimateS: 150, reading: { count: { done, total: 140 }, fraction: done / 140, at: T0 + 136 * S } })
  expect(drawn(nearly(133), 136)).toBe('Test  █████████░  133/140  2:16  0:08 left')
  expect(drawn(nearly(139), 136)).toContain('█████████░')
  expect(drawn(nearly(140), 136)).toContain('██████████')
})

test('a new figure moves the solid part; a prediction that ran ahead of it shrinks back', () => {
  const ahead = row({ estimateS: 200, reading: { count: { done: 1, total: 2 }, fraction: 0.5, at: T0 + 100 * S } })
  expect(drawn(ahead, 180)).toContain('█████▓▓▓▓░')
  expect(drawn({ ...ahead, reading: { count: { done: 6, total: 10 }, fraction: 0.6, at: T0 + 180 * S } }, 180)).toContain('██████░░░░')
})

test('a monitor that reads every second shows no light fill', () => {
  expect(drawn(row({ estimateS: 100, reading: { count: { done: 42, total: 100 }, fraction: 0.42, at: T0 + 99 * S } }), 100)).toContain('████░░░░░░')
})

test('a figure of zero, or one read at the start, leaves the pace to the estimate', () => {
  const zero = row({ estimateS: 1200, reading: { count: { done: 0, total: 500 }, fraction: 0, at: T0 + 10 * S } })
  expect(drawn(zero, 120)).toBe('Test  ▓░░░░░░░░░  0/500  2:00  18:00 left')
  expect(drawn(zero, 1260)).toBe('Test  ▓▓▓▓▓▓▓▓▓░  0/500  21:00  1:00 over')
  expect(drawn(row({ estimateS: 1200, reading: { count: { done: 45, total: 100, isPercent: true }, fraction: 0.45, at: T0 } }), 60)).toMatch(/ {2}45% {2}1:00 {2}10:00 left$/)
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

test('rows line up in columns, with room for a count only where one has it', () => {
  const rows = [
    row({ title: 'Build the index', estimateS: 1200, reading: { count: { done: 140, total: 500 }, fraction: 0.28, at: T0 + 420 * S } }),
    row({ id: 'r2', startedAt: T0 + 446 * S }),
    row({ id: 'r3', title: 'Lint the project', startedAt: T0 + 415 * S }),
    row({ id: 'r4', title: 'Check the types', startedAt: T0 + 400 * S, ended: { at: T0 + 469 * S, outcome: 'failed' } }),
    row({ id: 'r5', title: 'Install', startedAt: T0 + 409 * S, ended: { at: T0 + 469 * S, outcome: 'done' } }),
  ]
  expect(lines(rows, T0 + 470 * S, 80)).toEqual([
    'Build the index          ███░░░░░░░  140/500  7:50  17:10 left',
    'Run the topic API tests  ▓▓▓▓▓▓░░░░           0:24   0:16 left',
    'Lint the project         ▓▓▓▓▓▓▓▓▓░           0:55   0:15 over',
    'Check the types                               1:09      failed',
    'Install                  ██████████           1:00        done',
  ])
  expect(lines(rows.slice(1, 3), T0 + 470 * S, 80)).toEqual(['Run the topic API tests  ▓▓▓▓▓▓░░░░  0:24  0:16 left', 'Lint the project         ▓▓▓▓▓▓▓▓▓░  0:55  0:15 over'])
})

test('the part of a bar not measured is dim, and a row over its estimate or finished is coloured', () => {
  const styled = (one: Row, afterS: number) => (renderLines([one], T0 + afterS * S, 80)[0] ?? []).filter(span => span.isDim || span.color)
  expect(styled(row({ estimateS: 100, reading: { count: { done: 1, total: 2 }, fraction: 0.5, at: T0 + 50 * S } }), 70)).toEqual([{ text: '▓▓░░░', isDim: true }])
  expect(styled(row({}), 55).at(-1)).toEqual({ text: '0:15 over', color: 'warning' })
  expect(styled(row({ ended: { at: T0 + 42 * S, outcome: 'done' } }), 43).at(-1)).toEqual({ text: 'done', color: 'success' })
  expect(styled(row({ ended: { at: T0 + 42 * S, outcome: 'failed' } }), 43)).toEqual([{ text: 'failed', color: 'error' }])
  expect(styled(row({ ended: { at: T0 + 42 * S, outcome: 'stopped' } }), 43)).toEqual([])
})

test('at most five rows, then +n more', () => {
  const rows = Array.from({ length: 8 }, (_, i) => row({ id: `r${i}`, title: `Command ${i}` }))
  const all = lines(rows, T0 + S, 80)
  expect(all).toHaveLength(6)
  expect(all[4]).toMatch(/^Command 4/)
  expect(all[5]).toBe('+3 more')
  expect(lines(rows, T0 + S, 80, 3)).toEqual([expect.stringMatching(/^Command 0/), expect.stringMatching(/^Command 1/), '+6 more'])
  expect(lines(rows.slice(0, 5), T0 + S, 80)).toHaveLength(5)
})

test('titles are cut first to fit the width, then the line itself', () => {
  const long = row({ title: 'Run every integration test against the staging database' })
  expect(lines([long], T0 + 24 * S, 50)).toEqual(['Run every integratio…  ▓▓▓▓▓▓░░░░  0:24  0:16 left'])
  for (let width = 1; width <= 60; width += 1) {
    const [text = ''] = lines([long], T0 + 24 * S, width)
    expect([...text].length).toBe(Math.min(width, 60))
    expect(text.endsWith(width < 41 ? '…' : 'left')).toBe(true)
  }
  expect(clip('abc', 5, true)).toBe('abc  ')
})

test('a finished row says how it went, and keeps its time', () => {
  expect(drawn(row({ ended: { at: T0 + 42 * S, outcome: 'done' } }), 43)).toBe('Test  ██████████  0:42  done')
  expect(drawn(row({ ended: { at: T0 + 42 * S, outcome: 'failed' } }), 43)).toBe('Test  0:42  failed')
  expect(drawn(row({ ended: { at: T0 + 42 * S, outcome: 'stopped' } }), 43)).toBe('Test  0:42  stopped')
  expect(isShown(row({ estimateS: 5, ended: { at: T0 + 3 * S, outcome: 'done' } }), T0 + 20 * S)).toBe(false)
})

test('never more lines than the room given: one line for several rows holds the first and the count', () => {
  const rows = Array.from({ length: 3 }, (_, i) => row({ id: `r${i}`, title: `Command ${i}` }))
  const [only, ...rest] = lines(rows, T0 + S, 60, 1)
  expect(rest).toEqual([])
  expect(only).toMatch(/^Command 0 .* left {2}\+2 more$/)
  expect([...(only ?? '')].length).toBeLessThanOrEqual(60)
  expect(lines(rows, T0 + S, 60, 0)).toEqual([])
  expect(lines(rows, T0 + S, 60, 2)).toEqual([expect.stringMatching(/^Command 0/), '+2 more'])
  expect(lines([], T0, 60)).toEqual([])
})
