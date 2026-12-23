import type { SessionMessage } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import type { Annotation } from '../hooks/annotation'
import { applyReading, newCommand, takenBack } from '../hooks/command'
import { closingOf, dataDir, logFile, noticeOf, outcomeOf, parseLog, recordOf } from '../hooks/log'
import { lastLine, outputTail, parseReading } from '../hooks/reading'
import { rowOf } from '../hooks/render'
import { clock, durationLine, nextRunAt, tellsDuration } from '../hooks/timing'

const BUILD: Annotation = {
  progress: { kind: 'estimate', estimateS: 900 },
  monitor: { kind: 'snippet', snippet: "grep -oE '[0-9]+/[0-9]+.*' \"$OUTPUT\" | tail -1" },
}
const T0 = Date.parse('2026-12-17T10:00:00.000Z')

test("a monitor's last line is the last one it printed, as a terminal would show it", () => {
  expect(lastLine('1/3\n2/3\n')).toBe('2/3')
  expect(lastLine('  10%\r 20%\r 30%  \n\n')).toBe('30%')
  expect(lastLine('\x1b[32membed 4/9\x1b[0m\n')).toBe('embed 4/9')
  expect(lastLine('')).toBe('')
})

test("a note quotes the last non-empty lines of a command's output, a carriage return breaking a line, escapes and control characters dropped, each cut short", () => {
  const output = ['one', 'two', '', '\x1b[32mthree\x1b[0m', 'four\x07', 'progress 10%\rprogress 20%', `${'x'.repeat(200)}`, ''].join('\n')
  expect(outputTail(output)).toEqual(['three', 'four', 'progress 10%', 'progress 20%', `${'x'.repeat(159)}…`])
  expect(outputTail(output, 2, 10)).toEqual(['progress 20%'.slice(0, 9) + '…', `${'x'.repeat(9)}…`])
  expect(outputTail('\n\r\n')).toEqual([])
})

test('a reading is one figure, n/N or NN%, any words beside it ignored', () => {
  expect(parseReading('140/500')).toEqual({ count: { done: 140, total: 500 } })
  expect(parseReading('3,100 / 5,000')).toEqual({ count: { done: 3100, total: 5000 } })
  expect(parseReading('12.5 %')).toEqual({ count: { done: 12.5, total: 100, isPercent: true } })
  expect(parseReading('step 140/500 files')).toEqual({ count: { done: 140, total: 500 } })
  expect(parseReading('tests/a.py ...  [ 45%]')).toEqual({ count: { done: 45, total: 100, isPercent: true } })
})

test('one word alone, or 0/0, says there is nothing to count yet; a line with no figure or several is no reading; a figure over its total is read as printed', () => {
  expect(parseReading('starting')).toEqual({})
  expect(parseReading('0/0 files')).toEqual({})
  expect(parseReading('3/0')).toEqual({ count: { done: 3, total: 0 } })
  expect(parseReading('8/2')).toEqual({ count: { done: 8, total: 2 } })
  expect(parseReading('Epoch 3/10 step 140/500')).toBeUndefined()
  expect(parseReading(' 28%|███       | 140/500 [00:10<00:25]')).toBeUndefined()
  expect(parseReading('collecting tests')).toBeUndefined()
  expect(parseReading('0')).toBeUndefined()
  expect(parseReading('')).toBeUndefined()
  expect(parseReading('2026/12/17 build')).toBeUndefined()
  expect(parseReading('Traceback (most recent call last):')).toBeUndefined()
})

test('a monitor runs again no sooner than 1s after it finished, or 10 times its last run', () => {
  expect(nextRunAt(10_000, 50)).toBe(11_000)
  expect(nextRunAt(10_000, 100)).toBe(11_000)
  expect(nextRunAt(10_000, 500)).toBe(15_000)
  expect(nextRunAt(10_000, 30_000)).toBe(310_000)
})

test('durations are m:ss, h:mm:ss from an hour up, and in short form seconds under a minute', () => {
  expect(clock(24)).toBe('0:24')
  expect(clock(40, true)).toBe('40s')
  expect(clock(59.6, true)).toBe('1:00')
  expect(clock(95, true)).toBe('1:35')
  expect(clock(900)).toBe('15:00')
  expect(clock(3725)).toBe('1:02:05')
})

const EST_5 = { kind: 'estimate', estimateS: 5 } as const
const EST_90 = { kind: 'estimate', estimateS: 90 } as const
const SERVER = { kind: 'indefinite', reason: 'dev server' } as const

test('the duration line gives the time against the estimate, and against the first and the last where a correction changed it', () => {
  expect(durationLine({ kind: 'estimate', estimateS: 40 }, { kind: 'estimate', estimateS: 40 }, 95)).toBe('took 1:35 (estimated 40s)')
  expect(durationLine(SERVER, SERVER, 760)).toBe('took 12:40 (indefinite)')
  expect(durationLine({ kind: 'estimate', estimateS: 60 }, { kind: 'estimate', estimateS: 480 }, 510)).toBe('took 8:30 (estimated 1:00, then 8:00)')
  expect(durationLine({ kind: 'estimate', estimateS: 60 }, SERVER, 510)).toBe('took 8:30 (estimated 1:00, then indefinite)')
  expect(durationLine(SERVER, { kind: 'estimate', estimateS: 480 }, 510)).toBe('took 8:30 (indefinite, then estimated 8:00)')
})

test('Claude is told the duration unless both estimates and the running time were all under 10s', () => {
  expect(tellsDuration(EST_5, EST_5, 2)).toBe(false)
  expect(tellsDuration(EST_90, EST_90, 0.4)).toBe(true)
  expect(tellsDuration(EST_5, EST_5, 24)).toBe(true)
  expect(tellsDuration(SERVER, SERVER, 3)).toBe(false)
  expect(tellsDuration(SERVER, SERVER, 760)).toBe(true)
  expect(tellsDuration(EST_90, EST_5, 2)).toBe(true)
  expect(tellsDuration(EST_5, EST_90, 2)).toBe(true)
})

test("a command's row through its life: estimated, then measured by its monitor's last figure", () => {
  const command = newCommand({ id: 't1', annotation: BUILD, title: 'Build the index', commandHash: 'h', cwd: '/repo' })
  expect(rowOf(command)).toBeUndefined()

  command.startedAt = T0
  expect(rowOf(command)).toEqual({ id: 't1', title: 'Build the index', startedAt: T0, estimateS: 900, reading: null })

  applyReading(command, {}, 'starting', T0 + 1_000)
  expect(rowOf(command)?.reading).toEqual({ at: T0 + 1_000 })
  applyReading(command, { count: { done: 50, total: 500 } }, '50/500', T0 + 9_000)
  expect(rowOf(command)?.reading).toEqual({ count: { done: 50, total: 500 }, fraction: 0.1, at: T0 + 9_000 })
  // the same figure again keeps the time it was first read, which the pace rests on
  applyReading(command, { count: { done: 50, total: 500 } }, '50/500', T0 + 12_000)
  expect(rowOf(command)?.reading?.at).toBe(T0 + 9_000)
})

test('a reading over its total is left out of the bar; one that goes back or changes its total is shown; each is returned as a fault', () => {
  const command = newCommand({ id: 't1', annotation: BUILD, title: 'Build', commandHash: 'h', cwd: '/repo' })
  command.startedAt = T0
  expect(applyReading(command, { count: { done: 3, total: 2 } }, '3/2', T0 + 1_000)).toEqual({ kind: 'over-total', figure: '3/2' })
  expect([rowOf(command)?.reading, command.hasReading]).toEqual([null, true])
  expect(applyReading(command, { count: { done: 30, total: 100 } }, '30/100', T0 + 2_000)).toBeUndefined()
  expect(applyReading(command, { count: { done: 120, total: 100, isPercent: true } }, '120%', T0 + 3_000)).toEqual({ kind: 'over-total', figure: '120%' })
  expect(applyReading(command, { count: { done: 4, total: 0 } }, '4/0', T0 + 3_500)).toEqual({ kind: 'over-total', figure: '4/0' })
  expect(rowOf(command)?.reading).toEqual({ count: { done: 30, total: 100 }, fraction: 0.3, at: T0 + 2_000 })
  // a percentage or a word between n/N readings is no change of total
  expect(applyReading(command, { count: { done: 40, total: 100, isPercent: true } }, '40%', T0 + 4_000)).toBeUndefined()
  expect(applyReading(command, {}, 'saving', T0 + 4_500)).toBeUndefined()
  // nor does the bar lose what was measured before a word
  expect(rowOf(command)?.reading).toEqual({ count: { done: 40, total: 100, isPercent: true }, fraction: 0.4, at: T0 + 4_000 })
  expect(applyReading(command, { count: { done: 50, total: 100 } }, '50/100', T0 + 5_000)).toBeUndefined()
  expect(applyReading(command, { count: { done: 60, total: 120 } }, '60/120', T0 + 6_000)).toEqual({ kind: 'shifted', from: '50/100', to: '60/120', isBackwards: false, totals: { from: 100, to: 120 } })
  expect(applyReading(command, { count: { done: 0, total: 500 } }, '0/500', T0 + 7_000)).toEqual({ kind: 'shifted', from: '60/120', to: '0/500', isBackwards: true, totals: { from: 120, to: 500 } })
  expect(rowOf(command)?.reading).toEqual({ count: { done: 0, total: 500 }, fraction: 0, at: T0 + 7_000 })
  expect(applyReading(command, { count: { done: 20, total: 100, isPercent: true } }, '20%', T0 + 8_000)).toEqual({ kind: 'shifted', from: '50/100', to: '20%', isBackwards: true })
})

test('a subagent command that has finished, as a row; one with no end has none', () => {
  const server = newCommand({ id: 't2', annotation: { progress: { kind: 'indefinite', reason: 'dev server' } }, title: 'Dev server', commandHash: 'h', cwd: '/repo' })
  server.startedAt = T0
  expect(rowOf(server)).toBeUndefined()
  const tests = newCommand({ id: 't3', annotation: { progress: { kind: 'estimate', estimateS: 40 } }, title: null, commandHash: 'h', cwd: '/repo', agentId: 'a1' })
  tests.startedAt = T0 + 5
  tests.ended = { at: T0 + 40_000, outcome: 'failed' }
  expect(rowOf(tests)).toMatchObject({ agentId: 'a1', title: null, ended: { at: T0 + 40_000, outcome: 'failed' } })
})

test('a record is open until its command ends, then has its end, and keeps the estimate given at launch apart from a corrected one', () => {
  const command = newCommand({ id: 't1', annotation: BUILD, title: 'Build', commandHash: 'h', cwd: '/repo' })
  command.startedAt = T0
  command.output = '/tmp/t1.output'
  command.monitor = 'tail -1 "$OUTPUT"'
  const open = recordOf(command, 's1')
  expect(open).toMatchObject({ kind: 'command', status: 'open', endedAt: null, durationS: null, monitorReading: false, background: true, corrections: { count: 0, kinds: [] }, progress: { kind: 'estimate', estimateS: 900 } })
  command.hasEverRead = true
  command.annotation = { ...command.annotation, progress: { kind: 'estimate', estimateS: 1200 } }
  const closed = recordOf({ ...command, ending: { endedAt: T0 + 860_000, exitCode: 0, status: 'done' } }, 's1')
  expect(closed).toMatchObject({ status: 'done', durationS: 860, monitorReading: true, endedAt: '2026-12-17T10:14:20.000Z', exitCode: 0, progress: { estimateS: 1200 }, launchEstimate: { estimateS: 900 } })
  const plain = newCommand({ id: 't4', annotation: { progress: { kind: 'estimate', estimateS: 5 } }, title: 'ls', commandHash: 'h', cwd: '/repo' })
  plain.startedAt = T0
  expect(recordOf({ ...plain, ending: { endedAt: T0 + 1000, exitCode: 0, status: 'done' } }, 's1')).toMatchObject({ monitorReading: null, background: false, progress: { kind: 'estimate', estimateS: 5 } })
})

test("a log's entries are read with the last line of each id winning", () => {
  const text = '{"kind":"command","id":"a","status":"open"}\n{"kind":"refusal","id":"b"}\nnot json\n{"id":"c"}\n{"kind":"command","id":"a","status":"done"}\n'
  expect(parseLog(text)).toEqual([
    { kind: 'command', id: 'a', status: 'done' },
    { kind: 'refusal', id: 'b' },
  ])
})

test("a foreground result's exit code and status", () => {
  expect(outcomeOf({ result: { stdout: '', stderr: '', interrupted: false } })).toEqual({ exitCode: 0, status: 'done' })
  expect(outcomeOf({ isError: true, text: 'Exit code 3\nboom', result: 'Exit code 3' })).toEqual({ exitCode: 3, status: 'failed' })
  expect(outcomeOf({ result: { stdout: '', stderr: '', interrupted: true } })).toEqual({ exitCode: null, status: 'interrupted', by: 'person' })
  expect(outcomeOf({ isError: true, text: 'Command was interrupted' })).toEqual({ exitCode: null, status: 'interrupted', by: 'person' })
})

test("a background command's closing line, and the notice of its end", () => {
  expect(closingOf('3/5\n4/5\n5/5\n[exited with code 0]\n')).toEqual({ exitCode: 0, status: 'done' })
  expect(closingOf('boom\n[exited with code 137]')).toEqual({ exitCode: 137, status: 'failed' })
  expect(closingOf('3/5\n\n[killed]\n')).toEqual({ exitCode: null, status: 'stopped', by: 'killed line' })
  expect(closingOf('[exited with code 1] and more')).toBeUndefined()
  expect(closingOf('[killed] by the test')).toBeUndefined()
  expect(closingOf('worker 3 [killed]\n')).toBeUndefined()
  expect(closingOf('job 2: [exited with code 1]\n')).toBeUndefined()
  const notice = [
    '<task-notification>',
    '<task-id>bc0i8ue39</task-id>',
    '<tool-use-id>toolu_01Nuv6</tool-use-id>',
    '<output-file>/tmp/tasks/bc0i8ue39.output</output-file>',
    '<status>completed</status>',
    '<summary>Background command "Run it" completed (exit code 2)</summary>',
    '</task-notification>',
  ].join('\n')
  expect(noticeOf(notice)).toEqual({ toolUseId: 'toolu_01Nuv6', taskId: 'bc0i8ue39', exitCode: 2, isStopped: false })
  expect(noticeOf(notice.replace('completed</status>', 'killed</status>')).isStopped).toBe(true)
  expect(noticeOf(notice.replace('completed</status>', 'stopped</status>')).isStopped).toBe(true)
  // a description can hold the words too; the summary's code comes last
  expect(noticeOf(notice.replace('"Run it"', '"Check the exit code 9 path"')).exitCode).toBe(2)
  expect(noticeOf('something else')).toEqual({ isStopped: false })
})

/**
 * A row of the conversation, with its handle and the calls it made.
 */
function row(handle: string | undefined, ...uses: { tool_use_id: string; agentId?: string }[]): SessionMessage {
  return {
    role: uses.length === 0 ? 'user' : 'assistant',
    text: '',
    toolUses: uses.map(use => ({ tool: use.agentId === undefined ? 'Bash' : 'Agent', input: {}, ...use })),
    ...(handle === undefined ? {} : { handle }),
  }
}

test('a rewind takes back the calls after the last row it keeps, and the subagents they started', () => {
  const rows = [row('h1'), row('h2', { tool_use_id: 'a' }), row('h3'), row('h4', { tool_use_id: 'b' }, { tool_use_id: 'c', agentId: 'agent-1' }), row('h5', { tool_use_id: 'd' })]
  const taken = (kept: SessionMessage[]) => {
    const { calls, agents } = takenBack(rows, kept)

    return { calls: [...calls].sort(), agents: [...agents].sort() }
  }
  expect(taken([row('h1'), row('h2'), row('h3')])).toEqual({ calls: ['b', 'c', 'd'], agents: ['agent-1'] })
  // a prompt the rewind puts back has no handle
  expect(taken([row('h1'), row('h2'), row('h3'), row('h4'), row(undefined)])).toEqual({ calls: ['d'], agents: [] })
  expect(taken(rows)).toEqual({ calls: [], agents: [] })
  // a rewind to the start keeps nothing
  expect(taken([row(undefined)])).toEqual({ calls: ['a', 'b', 'c', 'd'], agents: ['agent-1'] })
  // rows that cannot be matched take nothing back
  expect(taken([row('other')])).toEqual({ calls: [], agents: [] })
})

test('a command a rewind took back is marked in its record', () => {
  const command = newCommand({ id: 't1', annotation: BUILD, title: 'Build', commandHash: 'h', cwd: '/repo' })
  command.startedAt = T0
  expect(recordOf(command, 's1')).not.toHaveProperty('rewound')
  command.rewoundAt = T0 + 5_000
  expect(recordOf(command, 's1')).toMatchObject({ rewound: true })
})

test('the log folder comes from ETA_DIR, else the XDG state folder, with a file per session', () => {
  expect(dataDir({ dir: '/tmp/logs/', home: '/Users/me' })).toBe('/tmp/logs')
  expect(dataDir({ xdgState: '/xdg', home: '/Users/me' })).toBe('/xdg/claude-eta')
  expect(dataDir({ home: '/Users/me' })).toBe('/Users/me/.local/state/claude-eta')
  expect(dataDir({})).toBeUndefined()
  expect(logFile('/tmp/logs', 'sess-1', T0)).toBe('/tmp/logs/2026-12-17-sess-1.jsonl')
})
