/**
 * What happened to a running command, kept with logging on for reviewing a
 * session afterwards. `t` is seconds from the command's start.
 */
export type TimelineEvent =
  | { t: number; kind: 'reading'; line: string; fraction?: number }
  | { t: number; kind: 'no-reading'; line: string; count: number }
  | { t: number; kind: 'monitor-failed'; ms: number; reason: string }
  | { t: number; kind: 'check'; result: string; ms: number; by?: string; reason?: string }
  // held while another conversation was current, and given on a result once its own was again
  | { t: number; kind: 'note'; note: string; delivery: 'result' | 'wake' | 'held'; text: string; deliveredT?: number }
  | { t: number; kind: 'correction'; answer: string }
  | { t: number; kind: 'moved' }
  | { t: number; kind: 'rewound' }
  | { t: number; kind: 'end'; status: string; exitCode: number | null; by?: string }

/**
 * The first and last lines of a command's output, at some moment.
 */
export type OutputSample = { t: number; first: string[]; last: string[] }

/**
 * A command's events, how many were dropped to keep them under MAX_EVENTS, how
 * long its monitor's runs took, and samples of its output where it had trouble.
 */
export type Timeline = { events: TimelineEvent[]; thinned: number; runs: number; runMs: number[]; samples: OutputSample[] }

export const MAX_EVENTS = 300
const LINE_WIDTH = 120

export function newTimeline(): Timeline {
  return { events: [], thinned: 0, runs: 0, runMs: [], samples: [] }
}

function cut(line: string): string {
  return [...line].length > LINE_WIDTH ? `${[...line].slice(0, LINE_WIDTH - 1).join('')}…` : line
}

/**
 * Adds an event. A reading whose line is the one last read, or a run with no
 * reading that printed what the last such run did, adds nothing new; past
 * MAX_EVENTS every other monitor run's event goes, the first and last kept.
 */
export function addEvent(timeline: Timeline, event: TimelineEvent): void {
  const last = timeline.events[timeline.events.length - 1]
  if (event.kind === 'no-reading' && last?.kind === 'no-reading' && last.line === cut(event.line)) {
    last.count += event.count
    return
  }
  if (event.kind === 'reading' && timeline.events.findLast(one => one.kind === 'reading')?.line === cut(event.line)) {
    return
  }
  timeline.events.push('line' in event ? { ...event, line: cut(event.line) } : event)
  if (timeline.events.length <= MAX_EVENTS) {
    return
  }
  const runs = timeline.events.filter(one => one.kind === 'reading' || one.kind === 'no-reading' || one.kind === 'monitor-failed')
  const dropped = new Set<TimelineEvent>(runs.filter((_, i) => i % 2 === 1 && i < runs.length - 1))
  timeline.events = timeline.events.filter(one => !dropped.has(one))
  timeline.thinned += dropped.size
}

/**
 * Counts a monitor run, keeping enough run times for their median and maximum.
 */
export function addRun(timeline: Timeline, ms: number): void {
  timeline.runs++
  timeline.runMs.push(Math.round(ms))
  if (timeline.runMs.length > MAX_EVENTS) {
    const longest = Math.max(...timeline.runMs)
    timeline.runMs = [...timeline.runMs.filter((_, i) => i % 2 === 0), longest]
  }
}

/**
 * How many times the monitor ran, and the median and longest run in milliseconds.
 */
export function runSummary(timeline: Timeline): { count: number; medianMs: number; maxMs: number } | undefined {
  const sorted = [...timeline.runMs].sort((a, b) => a - b)

  return sorted.length === 0 ? undefined : { count: timeline.runs, medianMs: sorted[Math.floor(sorted.length / 2)]!, maxMs: sorted[sorted.length - 1]! }
}
