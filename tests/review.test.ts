import { expect, test } from 'claude-code/testing'

import type { CommandRecord, LogEntry } from '../hooks/log'
import { emptyTranscript, flagsOf, readTranscript, reviewText, sessionDigest, sessionsText, timelineText } from '../hooks/review'
import { MAX_EVENTS, addEvent, addRun, newTimeline, runSummary } from '../hooks/timeline'

const T0 = Date.parse('2026-12-18T10:00:00.000Z')

test('a timeline keeps each new reading, counts repeats of a run with no reading as one event, and cuts long lines', () => {
  const timeline = newTimeline()
  addEvent(timeline, { t: 1, kind: 'reading', line: '1/10', fraction: 0.1 })
  addEvent(timeline, { t: 2, kind: 'reading', line: '1/10', fraction: 0.1 })
  addEvent(timeline, { t: 3, kind: 'no-reading', line: 'tr: Illegal byte sequence', count: 1 })
  addEvent(timeline, { t: 4, kind: 'no-reading', line: 'tr: Illegal byte sequence', count: 1 })
  addEvent(timeline, { t: 5, kind: 'reading', line: `2/10 ${'x'.repeat(200)}`, fraction: 0.2 })
  expect(timeline.events.map(event => [event.t, event.kind, 'count' in event ? event.count : undefined])).toEqual([
    [1, 'reading', undefined],
    [3, 'no-reading', 2],
    [5, 'reading', undefined],
  ])
  expect(timeline.events[2]?.kind === 'reading' && [...timeline.events[2].line].length).toBe(120)
})

test('past the cap every other monitor event goes, the first and last kept, and the rest stay', () => {
  const timeline = newTimeline()
  addEvent(timeline, { t: 0, kind: 'check', result: 'passed', ms: 700 })
  for (let i = 1; i <= MAX_EVENTS; i++) {
    addEvent(timeline, { t: i, kind: 'reading', line: `${i}/${MAX_EVENTS}`, fraction: i / MAX_EVENTS })
  }
  // the check, and of the readings the 1st, 3rd and so on, and the last
  expect(timeline.events).toHaveLength(1 + MAX_EVENTS / 2 + 1)
  expect(timeline.thinned).toBe(MAX_EVENTS / 2 - 1)
  expect(timeline.events[0]?.kind).toBe('check')
  expect(timeline.events.map(event => event.t).slice(1, 4)).toEqual([1, 3, 5])
  expect(timeline.events[timeline.events.length - 1]?.t).toBe(MAX_EVENTS)
})

test('monitor runs are summed up as a count, a median and the longest', () => {
  const timeline = newTimeline()
  expect(runSummary(timeline)).toBeUndefined()
  for (const ms of [12, 8, 30_000, 10, 9]) {
    addRun(timeline, ms)
  }
  expect(runSummary(timeline)).toEqual({ count: 5, medianMs: 10, maxMs: 30_000 })
})

function record(fields: Partial<CommandRecord> & { id: string }): CommandRecord {
  return {
    kind: 'command',
    v: 3,
    session: 's1',
    cwd: '/repo',
    description: fields.id,
    commandHash: 'h',
    progress: { kind: 'estimate', estimateS: 60 },
    launchEstimate: { kind: 'estimate', estimateS: 60 },
    monitor: null,
    monitorReading: null,
    monitorCheck: null,
    corrections: { count: 0, kinds: [] },
    notes: [],
    background: false,
    startedAt: new Date(T0 + 10_000).toISOString(),
    endedAt: new Date(T0 + 70_000).toISOString(),
    durationS: 60,
    exitCode: 0,
    status: 'done',
    ...fields,
  }
}

const SNIPPET = { kind: 'snippet', snippet: 'grep -oE "[0-9]+/[0-9]+" "$OUTPUT" | tail -1' } as const

test('a bar that never read, read over its total, sat still, went back, jumped, or came to its end early or never is flagged', () => {
  const reading = (t: number, fraction: number) => ({ t, kind: 'reading' as const, line: `${Math.round(fraction * 100)}%`, fraction })
  expect(flagsOf(record({ id: 'a', monitor: SNIPPET, timeline: { events: [] } }), 60)).toEqual(['its monitor never read'])
  const bumpy = record({ id: 'b', monitor: SNIPPET, durationS: 300, timeline: { events: [reading(5, 0.1), reading(10, 0.6), reading(20, 0.5), reading(200, 1)] } })
  expect(flagsOf(bumpy, 300)).toEqual([
    'jumped from 10% to 60% at 0:10',
    'went back from 60% to 50% at 0:20',
    'jumped from 50% to 100% at 3:20',
    'sat at 50% for 3:00 from 0:20',
    'reached 100% at 3:20, 1:40 before the end',
    'took 5.0× its estimate',
  ])
  expect(flagsOf(record({ id: 'c', monitor: SNIPPET, timeline: { events: [reading(5, 0.2), reading(50, 0.5)] } }), 60)).toEqual(['ended with the bar at 50%'])
  const frozen = record({ id: 'f', monitor: SNIPPET, durationS: 300, progress: { kind: 'estimate', estimateS: 300 }, launchEstimate: { kind: 'estimate', estimateS: 300 }, timeline: { events: [reading(5, 0.5), reading(20, 0.8)] } })
  expect(flagsOf(frozen, 300)).toEqual(['sat at 80% for 4:40 from 0:20'])
  expect(flagsOf(record({ id: 'd', monitor: SNIPPET, durationS: 76, timeline: { events: [reading(63, 0.84), reading(75, 1)] } }), 76)).toEqual(['its monitor first read at 1:03'])
  const over = record({ id: 'e', monitor: SNIPPET, timeline: { events: [{ t: 1, kind: 'reading', line: '2/2', fraction: 1 }, { t: 20, kind: 'reading', line: '3/2' }] } })
  expect(flagsOf(over, 60)).toEqual(['read over its total at 0:20 (3/2)', 'reached 100% at 0:01, 0:59 before the end'])
})

const TRANSCRIPT = [
  { type: 'user', timestamp: '2026-12-18T10:00:05.000Z', origin: { kind: 'human' }, message: { content: 'Build the index, please' } },
  { type: 'assistant', timestamp: '2026-12-18T10:00:09.000Z', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: '# eta: 60s\n# monitor: grep -oE "[0-9]+/[0-9]+" "$OUTPUT" | tail -1\n./build.sh', description: 'Build the index', run_in_background: true } }] } },
  { type: 'user', timestamp: '2026-12-18T10:00:20.000Z', origin: { kind: 'human' }, message: { content: 'is the bar stuck?' } },
  { type: 'assistant', timestamp: '2026-12-18T10:00:21.000Z', message: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'It is still starting.' }] } },
  { type: 'user', timestamp: '2026-12-18T10:00:40.000Z', origin: { kind: 'plugin', name: 'eta' }, message: { content: 'The eta plugin sent a message: eta: the monitor for task b1 has given no reading in 1:00' } },
  { type: 'assistant', timestamp: '2026-12-18T10:00:42.000Z', message: { content: [{ type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: '# eta update b1\n# monitor: tail -1 "$OUTPUT"', description: 'Replace the monitor' } }] } },
  { type: 'assistant', timestamp: '2026-12-18T10:01:30.000Z', message: { content: [{ type: 'tool_use', id: 'toolu_3', name: 'Bash', input: { command: 'ls -la', description: 'List files' } }] } },
  { type: 'user', timestamp: '2026-12-18T10:01:30.100Z', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_3', content: 'Not run (eta annotation): Start the command with a comment line' }] } },
  { type: 'attachment', timestamp: '2026-12-18T10:00:43.000Z', attachment: { type: 'hook_additional_context', toolUseID: 'toolu_2-context', content: ['eta: task b1: it now has a new monitor.'] } },
]
  .map(line => JSON.stringify(line))
  .join('\n')

const ENTRIES: LogEntry[] = [
  { kind: 'session', v: 3, id: 's1', at: '2026-12-18T10:00:00.000Z', plugin: '0.6.0', claudeCode: '2.1.352', model: 'claude-opus-5-5', settings: { display: 'statusline', showAfterS: 30, longS: 120, isEnforced: true }, mode: 'auto' },
  record({
    id: 'toolu_1',
    description: 'Build the index',
    background: true,
    monitor: SNIPPET,
    monitorReading: true,
    notes: ['no-reading'],
    corrections: { count: 1, kinds: ['monitor replaced'] },
    timeline: {
      events: [
        { t: 0, kind: 'check', result: 'passed', by: 'auto mode', ms: 650 },
        { t: 1, kind: 'no-reading', line: '(nothing)', count: 30 },
        { t: 30, kind: 'note', note: 'no-reading', delivery: 'wake', text: 'eta: the monitor for task b1 has given no reading in 1:00' },
        { t: 33, kind: 'correction', answer: 'eta: task b1: it now has a new monitor.\nThe output ends:\n  4/10' },
        { t: 34, kind: 'reading', line: '4/10', fraction: 0.4 },
        { t: 46, kind: 'reading', line: '7/10', fraction: 0.7 },
        { t: 59, kind: 'reading', line: '10/10', fraction: 1 },
        { t: 60, kind: 'end', status: 'done', exitCode: 0 },
      ],
      monitorRuns: { count: 58, medianMs: 11, maxMs: 40 },
    },
  }),
  record({ id: 'toolu_9', description: 'Show the diff', durationS: 1, progress: { kind: 'estimate', estimateS: 2 }, launchEstimate: { kind: 'estimate', estimateS: 2 } }),
  { kind: 'refusal', v: 3, id: 'toolu_3', session: 's1', at: '2026-12-18T10:01:30.000Z', codes: ['missing-eta'] },
]

test('a review tells each command worth a look as a story, sums up the rest, and lists what stood out and the refusals', () => {
  expect(reviewText('s1', ENTRIES, readTranscript(TRANSCRIPT), { isSummaryOnly: true }).split('\n')).toEqual([
    'ETA review of session s1',
    'Plugin 0.6.0 on Claude Code 2.1.352, claude-opus-5-5, auto mode; display statusline, monitor needed over 120s, bars after 30s, enforcement on.',
    '',
    '[0:10] Build the index (background)',
    '  # eta: 60s',
    '  # monitor: grep -oE "[0-9]+/[0-9]+" "$OUTPUT" | tail -1',
    '  check: passed by auto mode in 650ms',
    '  bar: 0:00 — · 0:15 — · 0:30 — · 0:45 40% · 1:00 100%',
    '  monitor runs: 58, median 11ms, longest 40ms',
    '  no reading 30× from 0:01: (nothing)',
    '  note 0:30 no-reading, woke Claude → Bash "Replace the monitor" (a correction), then Bash "List files"',
    '  0:33 correction: eta: task b1: it now has a new monitor.',
    '  done (exit 0), took 1:00 against 1:00 (+0%)',
    '',
    '1 short command with nothing to note.',
    '',
    'Flagged: nothing',
    'Refusals: 1',
    '- missing-eta: ls -la',
    'The person wrote 1 message while a monitored command ran:',
    '- [0:20] ! about the plugin: is the bar stuck?',
  ])
})

test('the timeline puts the transcript and the log in time order, each line marked with its time and source, thinking left out', () => {
  const lines = timelineText(ENTRIES, readTranscript(TRANSCRIPT), Date.parse('2026-12-18T10:00:00.000Z'))
  // at the same moment the transcript's line comes before the log's
  expect(lines.flatMap(line => /^\[(\S+)\] (\S+) +(\S+ ?\S*)/.exec(line)?.slice(1).join(' ') ?? [])).toEqual([
    '0:00 eta session: plugin',
    '0:05 person Build the',
    '0:09 tool Bash (background):',
    '0:10 eta "Build the',
    '0:10 eta "Build the',
    '0:10 eta "Show the',
    '0:11 eta "Build the',
    '0:20 person is the',
    '0:21 Claude It is',
    '0:40 eta→ The eta',
    '0:40 eta "Build the',
    '0:42 tool Bash: Replace',
    '0:43 context eta: task',
    '0:43 eta "Build the',
    '0:44 eta "Build the',
    '0:56 eta "Build the',
    '1:09 eta "Build the',
    '1:10 eta "Build the',
    '1:30 tool Bash: List',
    '1:30 eta refused a',
    '1:30 result Not run',
  ])
  expect(lines).toContain('                # eta: 60s')
  expect(lines.join('\n')).not.toContain('hidden')
})

test('a long result is cut in the timeline with a marker saying how much, unless the whole is asked for', () => {
  const long = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n')
  const transcript = readTranscript(JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: long }] } }))
  const cut = timelineText([], transcript, Date.parse('2026-12-18T10:00:00.000Z'))
  expect(cut).toHaveLength(41)
  expect(cut[40]?.trim()).toBe('… cut: 60 more lines, 481 more characters (--full shows them)')
  expect(timelineText([], transcript, Date.parse('2026-12-18T10:00:00.000Z'), true)).toHaveLength(100)
})

test("a subagent's part of the timeline is indented and labelled with its type and model, and its commands' notes look at its own calls", () => {
  const transcript = readTranscript(TRANSCRIPT)
  readTranscript(
    [
      { type: 'user', timestamp: '2026-12-18T10:00:30.000Z', message: { content: 'Run the tests' } },
      { type: 'assistant', timestamp: '2026-12-18T10:00:31.000Z', message: { content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Bash', input: { command: '# eta: 5s\nmake test', description: 'Run the tests' } }] } },
    ]
      .map(line => JSON.stringify(line))
      .join('\n'),
    transcript,
    { id: 'a1', type: 'general-purpose', model: 'haiku' },
  )
  const sub = record({ id: 'toolu_s1', description: 'Run the tests', agentId: 'a1', startedAt: '2026-12-18T10:00:31.500Z', durationS: 5, timeline: { events: [{ t: 5, kind: 'end', status: 'done', exitCode: 0 }] } })
  const lines = timelineText([sub], transcript, Date.parse('2026-12-18T10:00:00.000Z'))
  expect(lines.filter(line => line.startsWith('  [')).map(line => line.trim())).toEqual([
    '[0:30] prompt [general-purpose on haiku] Run the tests',
    '[0:31] tool [general-purpose on haiku] Bash: Run the tests',
    '[0:32] eta [general-purpose on haiku] "Run the tests" started, estimated 1:00',
    '[0:37] eta [general-purpose on haiku] "Run the tests" ended done (exit 0): took 0:05 against 1:00',
  ])
})

test('a review of many sessions gives one line each and what they flagged, the most serious first, with the session to open', () => {
  const quiet = sessionDigest('s2', [], readTranscript(TRANSCRIPT))
  const flagged = sessionDigest('s3', [record({ id: 'x', description: 'Train', monitor: SNIPPET, timeline: { events: [] } }), record({ id: 'y', description: 'Sync', durationS: 300, startedAt: '2026-12-18T11:00:00.000Z' })], emptyTranscript(), true)
  expect(quiet.line).toBe('s2  2026-12-18 10:00  ?  ?  long 1 · notes 1 · corrections 1 · refusals 1 · flags -  no log')
  expect([quiet.isUsed, sessionDigest('s4', [], emptyTranscript()).isUsed]).toEqual([true, false])
  expect(sessionsText([flagged, quiet]).split('\n')).toEqual([
    '2 sessions with the plugin:',
    's2  2026-12-18 10:00  ?  ?  long 1 · notes 1 · corrections 1 · refusals 1 · flags -  no log',
    's3  2026-12-18 10:00  /repo  ?  long 2 · notes 0 · corrections 0 · refusals 0 · flags 2  log  (test)',
    '',
    'Flagged:',
    '- s3 Train: its monitor never read',
    '- s3 Sync: took 5.0× its estimate',
  ])
})

test("a conversation's commands logged under another session borrow that session's settings, and its start is the earliest time known; a log with only a session's record is of a session not used", () => {
  const borrowed: LogEntry[] = [
    { ...(ENTRIES[0] as Extract<LogEntry, { kind: 'session' }>), id: 's0', at: '2026-12-18T11:00:00.000Z', settings: { display: 'pane', showAfterS: 30, longS: 60, isEnforced: true } },
    record({ id: 'toolu_1', session: 's0', description: 'Build the index', durationS: 90 }),
  ]
  const text = reviewText('s1', borrowed, readTranscript(TRANSCRIPT), { isSummaryOnly: true }).split('\n')
  expect(text.slice(1, 4)).toEqual(['Plugin 0.6.0 on Claude Code 2.1.352, claude-opus-5-5, auto mode; display pane, monitor needed over 60s, bars after 30s, enforcement on.', '', '[0:05] Build the index (foreground)'])
  expect(sessionDigest('s1', borrowed, readTranscript(TRANSCRIPT)).at).toBe(Date.parse('2026-12-18T10:00:05.000Z'))
  expect(sessionDigest('s0', [ENTRIES[0] as LogEntry], undefined).isUsed).toBe(false)
})

test('a note held while another conversation was current says when it was given, or that it never was', () => {
  const held = (deliveredT?: number): LogEntry[] => [
    ENTRIES[0] as LogEntry,
    record({
      id: 'toolu_1',
      description: 'Build the index',
      durationS: 90,
      notes: ['no-reading'],
      timeline: { events: [{ t: 60, kind: 'note', note: 'no-reading', delivery: 'held', text: 'eta: the monitor for task b1 has given no reading in 1:00', ...(deliveredT === undefined ? {} : { deliveredT }) }] },
    }),
  ]
  const noteOf = (entries: LogEntry[]): string | undefined => reviewText('s1', entries, undefined, { isSummaryOnly: true }).split('\n').find(line => line.startsWith('  note '))
  expect(noteOf(held(75))).toBe('  note 1:00 no-reading, held while another conversation was current, given at 1:15')
  expect(noteOf(held())).toBe('  note 1:00 no-reading, held while another conversation was current, never given')
})

test('without a log, a review shows the annotated calls, their notes and the refusals the transcript has', () => {
  const text = reviewText('s1', [], readTranscript(TRANSCRIPT))
  expect(text).toMatch(/^ETA review of session s1\nNo eta log for this session; from the transcript alone\.\n/)
  expect(text).toContain('[0:04] Bash "Build the index" (background)\n  # eta: 60s')
  expect(text).toContain('Bash "Replace the monitor" (a correction) (foreground)\n  # eta update b1\n  # monitor: tail -1 "$OUTPUT"\n  note: eta: task b1: it now has a new monitor.')
  expect(text).toContain('Claude was woken by the plugin 1 times.')
  expect(text).toContain('Refusals: 1\n- refused: ls -la')
})
