import { type Progress, totalS } from './annotation'

export const MIN_GAP_MS = 1_000
export const RUN_FACTOR = 10
export const RUN_LIMIT_MS = 30_000
// a command whose estimate and running time were both under this gets no duration line
export const DURATION_LINE_MIN_S = 10

/**
 * When a monitor may run again: a second after its last run finished, or ten
 * times as long as that run took, whichever is later.
 */
export function nextRunAt(finishedAt: number, tookMs: number): number {
  return finishedAt + Math.max(MIN_GAP_MS, RUN_FACTOR * Math.max(0, tookMs))
}

/**
 * Seconds as `1:35`, or `1:02:05` from an hour up; `isShort` gives `40s` under a
 * minute.
 */
export function clock(seconds: number, isShort = false): string {
  const s = Math.max(0, Math.round(seconds))
  if (isShort && s < 60) {
    return `${s}s`
  }
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')

  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/**
 * Whether Claude is told how long a command took: always, unless its estimates,
 * as given at launch and as corrected last, and its running time were all under
 * `DURATION_LINE_MIN_S`.
 */
export function tellsDuration(launch: Progress, progress: Progress, elapsedS: number): boolean {
  return elapsedS >= DURATION_LINE_MIN_S || Math.max(totalS(launch) ?? 0, totalS(progress) ?? 0) >= DURATION_LINE_MIN_S
}

function estimateText(progress: Progress): string {
  const total = totalS(progress)

  return total !== undefined ? `estimated ${clock(total, true)}` : progress.kind === 'none' ? 'no estimate' : 'indefinite'
}

/**
 * The line Claude reads when a command ends, as in `took 1:35 (estimated 40s)`,
 * or `took 8:30 (estimated 1:00, then 8:00)` where a correction changed the
 * estimate given at launch.
 */
export function durationLine(launch: Progress, progress: Progress, elapsedS: number): string {
  const [first, last] = [estimateText(launch), estimateText(progress)]
  const then = first.startsWith('estimated ') ? last.replace(/^estimated /, '') : last

  return `took ${clock(elapsedS, true)} (${first === last ? first : `${first}, then ${then}`})`
}
