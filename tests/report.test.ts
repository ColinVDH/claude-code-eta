import { expect, test } from 'claude-code/testing'

import type { CommandRecord, LogEntry, RefusalRecord } from '../hooks/log'
import { bias, isLogInReport, reportText } from '../hooks/report'
import { settingsOf } from '../hooks/settings'

const NOW = Date.parse('2026-12-17T12:00:00.000Z')
const OPTIONS = { days: 7, now: NOW, thresholdS: 120 }

function record(fields: Partial<CommandRecord> & { id: string }): CommandRecord {
  const progress = fields.progress ?? estimate(60)

  return {
    kind: 'command',
    v: 3,
    session: 's',
    cwd: '/repo',
    description: fields.id,
    commandHash: 'h',
    progress,
    launchEstimate: progress,
    monitor: null,
    monitorReading: null,
    monitorCheck: null,
    corrections: { count: 0, kinds: [] },
    notes: [],
    background: false,
    startedAt: '2026-12-16T10:00:00.000Z',
    endedAt: '2026-12-16T10:01:00.000Z',
    durationS: 60,
    exitCode: 0,
    status: 'done',
    ...fields,
  }
}

function estimate(estimateS: number): CommandRecord['progress'] {
  return { kind: 'estimate', estimateS }
}

function refusal(id: string, at: string, codes: RefusalRecord['codes']): RefusalRecord {
  return { kind: 'refusal', v: 3, id, session: 's', at, codes }
}

const SNIPPET = { kind: 'snippet', snippet: 'tail -1 "$OUTPUT"' } as const

const ENTRIES: LogEntry[] = [
  record({ id: 'Run the tests', durationS: 45 }),
  record({ id: 'Run the eval', progress: estimate(90), durationS: 200, monitor: { kind: 'none', reason: 'One blocking API call' }, notes: ['overrun'] }),
  record({
    id: 'Build the index',
    background: true,
    progress: estimate(150),
    durationS: 150,
    monitor: SNIPPET,
    monitorReading: true,
    monitorCheck: { result: 'passed', by: 'auto mode', ms: 700 },
    corrections: { count: 1, kinds: ['monitor replaced'] },
    notes: ['stuck', 'broken-reading'],
  }),
  record({ id: 'Train', durationS: 130, monitor: { kind: 'none', reason: 'one blocking API call ' }, progress: estimate(300) }),
  record({ id: 'Score', durationS: 30, monitor: { kind: 'none', reason: '' } }),
  record({ id: 'Dev server', progress: { kind: 'indefinite', reason: 'dev server' }, durationS: null, endedAt: null, status: 'open', background: true }),
  record({ id: 'Silent', background: true, monitor: SNIPPET, monitorReading: false, durationS: 70 }),
  record({ id: 'Refused', background: true, monitor: SNIPPET, monitorCheck: { result: 'dropped', reason: 'refused by the permission check: denied', by: 'call', ms: 20 }, durationS: 61 }),
  record({ id: 'Broken', background: true, monitorCheck: { result: 'dropped', reason: 'its shell syntax is wrong', ms: 0 }, durationS: 60 }),
  record({ id: 'Unfinished', status: 'open', durationS: null, endedAt: null }),
  record({ id: 'Stopped', status: 'stopped', exitCode: null, durationS: 5 }),
  record({ id: 'Interrupted', status: 'interrupted', exitCode: null, durationS: 300 }),
  record({ id: 'Last month', startedAt: '2026-11-01T10:00:00.000Z' }),
  refusal('r1', '2026-12-16T09:00:00.000Z', ['missing-eta']),
  refusal('r2', '2026-12-16T09:01:00.000Z', ['missing-eta']),
  refusal('r3', '2026-12-16T09:02:00.000Z', ['missing-monitor', 'malformed-eta']),
  refusal('r4', '2026-12-16T09:03:00.000Z', ['not-background']),
  refusal('r5', '2026-11-01T09:00:00.000Z', ['missing-monitor']),
]

test('the report covers counts, estimate error (stopped commands left out), overruns, none and indefinite, monitors, readings told as stuck or broken, and refusals', () => {
  expect(reportText(ENTRIES, OPTIONS).split('\n')).toEqual([
    'ETA report, last 7 days: 12 commands, 4 ran over 2:00, 2 unfinished, 2 stopped',
    'Estimates: bias ×0.87 over 8 commands (above 1, runs take longer than estimated) · 1 over twice their estimate · 1 under half',
    '  by estimate: 10s to 2:00 ×1.2 (6) · over 2:00 ×0.57 (2)',
    '  largest misses:',
    '    Train: 2:10 (estimated 5:00), ×0.43',
    '    Run the eval: 3:20 (estimated 1:30), ×2.2',
    '    Score: 0:30 (estimated 1:00), ×0.5',
    'Estimated under 2:00 but ran past it: 1',
    '  Run the eval: 3:20 (estimated 1:30)',
    'monitor: none: 3',
    '  2× one blocking api call',
    '  1× (no reason)',
    'eta: indefinite: 1',
    '  1× dev server',
    'Monitors: 4 declared · 1 never gave a reading · 1 refused by the permission check · 1 dropped as unusable',
    'Corrected: 1 command · 0 monitor added · 1 monitor replaced · 0 estimate changed',
    'Overran with no monitor reading, Claude told: 1',
    'Monitor reading stuck, Claude told: 1',
    'Monitor reading broken, Claude told: 1',
    'Refusals: 4 calls · missing eta 2 · malformed eta 1 · missing monitor 1 · not in background 1',
  ])
})

test('an empty log still reports every line', () => {
  expect(reportText([], { ...OPTIONS, days: 1, thresholdS: 60 }).split('\n')).toEqual([
    'ETA report, last 1 day: 0 commands, 0 ran over 1:00',
    'Estimates: none timed',
    'Estimated under 1:00 but ran past it: 0',
    'monitor: none: 0',
    'eta: indefinite: 0',
    'Monitors: 0 declared · 0 never gave a reading · 0 refused by the permission check · 0 dropped as unusable',
    'Corrected: 0 commands',
    'Overran with no monitor reading, Claude told: 0',
    'Monitor reading stuck, Claude told: 0',
    'Monitor reading broken, Claude told: 0',
    'Refusals: 0 calls',
  ])
})

test('errors are against the estimate given at launch, and corrected commands are counted by what changed', () => {
  const entries = [
    record({
      id: 'Export',
      progress: estimate(150),
      launchEstimate: estimate(20),
      durationS: 150,
      background: true,
      monitor: SNIPPET,
      monitorReading: true,
      corrections: { count: 1, kinds: ['estimate changed', 'monitor added'] },
    }),
    record({
      id: 'Ingest',
      progress: estimate(90),
      launchEstimate: estimate(40),
      durationS: 77,
      background: true,
      monitor: SNIPPET,
      monitorReading: true,
      corrections: { count: 2, kinds: ['monitor added', 'monitor replaced'] },
    }),
  ]
  expect(reportText(entries, OPTIONS).split('\n')).toEqual([
    'ETA report, last 7 days: 2 commands, 1 ran over 2:00',
    'Estimates: bias ×4.7 over 2 commands (above 1, runs take longer than estimated) · 1 over twice their estimate · 0 under half',
    '  by estimate: 10s to 2:00 ×4.7 (2)',
    '  largest misses:',
    '    Export: 2:30 (estimated 0:20), ×7.5',
    'Estimated under 2:00 but ran past it: 1',
    '  Export: 2:30 (estimated 0:20)',
    'monitor: none: 0',
    'eta: indefinite: 0',
    'Monitors: 2 declared · 0 never gave a reading · 0 refused by the permission check · 0 dropped as unusable',
    'Corrected: 2 commands · 2 monitor added · 1 monitor replaced · 1 estimate changed',
    'Overran with no monitor reading, Claude told: 0',
    'Monitor reading stuck, Claude told: 0',
    'Monitor reading broken, Claude told: 0',
    'Refusals: 0 calls',
  ])
})

test("only the logs written within the report's days are read, whenever their session began", () => {
  const from = OPTIONS.now - OPTIONS.days * 86_400_000
  expect(isLogInReport('2026-12-10-sess-1.jsonl', from, OPTIONS)).toBe(true)
  expect(isLogInReport('2026-11-02-sess-2.jsonl', from + 1, OPTIONS)).toBe(true)
  expect(isLogInReport('2026-12-10-sess-1.jsonl', from - 1, OPTIONS)).toBe(false)
  expect(isLogInReport('2026-12-10-sess-1.jsonl.tmp', from, OPTIONS)).toBe(false)
  expect(isLogInReport('settings.json', from, OPTIONS)).toBe(false)
})

test('settings come from the plugin options, a missing or bad one at its default', () => {
  expect(settingsOf({})).toEqual({ display: 'statusline', showAfterS: 30, longS: 120, isEnforced: true, isShortSkipped: false })
  expect(settingsOf({ display: 'band', showAfterSeconds: 30, monitorAfterSeconds: 60, enforce: false })).toEqual({ display: 'band', showAfterS: 30, longS: 60, isEnforced: false, isShortSkipped: false })
  expect(settingsOf({ skipShortEstimates: true })).toMatchObject({ isShortSkipped: true })
  expect(settingsOf({ display: 'sidebar', showAfterSeconds: -1, monitorAfterSeconds: '60' })).toEqual({ display: 'statusline', showAfterS: 30, longS: 120, isEnforced: true, isShortSkipped: false })
})

test('bias weights each run by its longer time, so ×2 and ×½ of the same size cancel, and a 0s run counts as 1s', () => {
  const one = record({ id: 'x' })
  expect(Math.abs(bias([{ record: one, estimate: 10, actual: 20 }, { record: one, estimate: 20, actual: 10 }])! - 1)).toBeLessThan(1e-9)
  expect(Math.abs(bias([{ record: one, estimate: 90, actual: 0 }])! - 1 / 90)).toBeLessThan(1e-9)
  expect(bias([{ record: one, estimate: 5, actual: 1 }, { record: one, estimate: 300, actual: 600 }])).toBeGreaterThan(1.9)
  expect(bias([])).toBeUndefined()
})
