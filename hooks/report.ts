import type { RefusalCode } from './annotation'
import type { CommandRecord, CorrectionKind, LogEntry } from './log'
import { clock } from './timing'

const DAY_MS = 86_400_000
const LISTED = 3
// durations under a second count as a second, so a command that took 0s has a finite ratio
const FLOOR_S = 1
const QUICK_S = 10
// a miss is listed only when off by at least this factor either way
const MISS_FACTOR = 2
const TITLE_WIDTH = 40
const UNTITLED = 'Shell command'
const CODES: readonly [RefusalCode, string][] = [
  ['missing-eta', 'missing eta'],
  ['malformed-eta', 'malformed eta'],
  ['missing-monitor', 'missing monitor'],
  ['not-background', 'not in background'],
  ['long-timeout', 'foreground timeout over the threshold'],
]
const CORRECTIONS: readonly CorrectionKind[] = ['monitor added', 'monitor replaced', 'estimate changed']

export type ReportOptions = { days: number; now: number; thresholdS: number }

/**
 * Whether a file is a log last written within the report's days. Its session
 * may have begun before them.
 */
export function isLogInReport(name: string, writtenAt: number, options: ReportOptions): boolean {
  return /^\d{4}-\d{2}-\d{2}-.+\.jsonl$/.test(name) && writtenAt >= options.now - options.days * DAY_MS
}

type Timed = { record: CommandRecord; estimate: number; actual: number }

function logRatio(one: Timed): number {
  return Math.log(Math.max(FLOOR_S, one.actual) / Math.max(FLOOR_S, one.estimate))
}

function weight(one: Timed): number {
  return Math.max(FLOOR_S, one.actual, one.estimate)
}

/**
 * How long runs take against their estimates, as a factor: exp(Σ w·r / Σ w) with
 * r = ln(actual / estimate) and w = max(actual, estimate). Above 1, runs take
 * longer than estimated; ×2 and ×½ cancel, and longer runs count for more.
 */
export function bias(timed: readonly Timed[]): number | undefined {
  const total = timed.reduce((sum, one) => sum + weight(one), 0)

  return total === 0 ? undefined : Math.exp(timed.reduce((sum, one) => sum + weight(one) * logRatio(one), 0) / total)
}

function factor(value: number): string {
  return `×${Number(value.toPrecision(2))}`
}

function title(record: CommandRecord): string {
  const text = record.description ?? UNTITLED

  return [...text].length > TITLE_WIDTH ? `${[...text].slice(0, TITLE_WIDTH - 1).join('')}…` : text
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/**
 * Each reason given, most used first, as `2× dev server`.
 */
function reasons(texts: readonly string[]): string[] {
  const counts = new Map<string, number>()
  for (const text of texts) {
    const reason = text.trim().toLowerCase() || '(no reason)'
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }

  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([reason, count]) => `  ${count}× ${reason}`)
}

function estimateOf(record: CommandRecord): number | undefined {
  const launch = record.launchEstimate

  return launch.kind === 'estimate' && launch.estimateS > 0 ? launch.estimateS : undefined
}

/**
 * The report on the log entries of the last `days` days, as plain lines for a
 * terminal. Errors are against the estimate given at launch, not a corrected
 * one. A command still open is counted as unfinished, and one stopped or
 * interrupted as stopped; neither has an error.
 */
export function reportText(entries: readonly LogEntry[], options: ReportOptions): string {
  const from = options.now - options.days * DAY_MS
  const commands = entries.filter((entry): entry is CommandRecord => entry.kind === 'command' && Date.parse(entry.startedAt) >= from)
  const refused = entries.filter(entry => entry.kind === 'refusal' && Date.parse(entry.at) >= from)
  const limit = clock(options.thresholdS)
  const unfinished = commands.filter(record => record.status === 'open').length
  const stopped = commands.filter(record => record.status === 'stopped' || record.status === 'interrupted').length
  const lines = [
    `ETA report, last ${plural(options.days, 'day')}: ${plural(commands.length, 'command')}, ${commands.filter(record => (record.durationS ?? 0) > options.thresholdS).length} ran over ${limit}${unfinished > 0 ? `, ${unfinished} unfinished` : ''}${stopped > 0 ? `, ${stopped} stopped` : ''}`,
  ]

  const timed: Timed[] = commands.flatMap(record => {
    const estimate = estimateOf(record)
    const isTimed = record.status === 'done' || record.status === 'failed' || record.status === 'ended'

    return estimate === undefined || record.durationS === null || !isTimed ? [] : [{ record, estimate, actual: record.durationS }]
  })
  const overall = bias(timed)
  if (overall === undefined) {
    lines.push('Estimates: none timed')
  } else {
    const over = timed.filter(one => one.actual > MISS_FACTOR * one.estimate).length
    const under = timed.filter(one => one.actual * MISS_FACTOR < one.estimate).length
    lines.push(`Estimates: bias ${factor(overall)} over ${plural(timed.length, 'command')} (above 1, runs take longer than estimated) · ${over} over twice their estimate · ${under} under half`)
    const sizes: readonly [string, (estimate: number) => boolean][] = [
      [`under ${QUICK_S}s`, estimate => estimate < QUICK_S],
      [`${QUICK_S}s to ${limit}`, estimate => estimate >= QUICK_S && estimate <= options.thresholdS],
      [`over ${limit}`, estimate => estimate > options.thresholdS],
    ]
    const bySize = sizes.flatMap(([label, isIn]) => {
      const group = timed.filter(one => isIn(one.estimate))
      const value = bias(group)

      return value === undefined ? [] : [`${label} ${factor(value)} (${group.length})`]
    })
    lines.push(`  by estimate: ${bySize.join(' · ')}`)
    const misses = timed
      .filter(one => Math.abs(logRatio(one)) >= Math.log(MISS_FACTOR))
      .sort((a, b) => weight(b) * Math.abs(logRatio(b)) - weight(a) * Math.abs(logRatio(a)))
      .slice(0, LISTED)
    if (misses.length > 0) {
      lines.push('  largest misses:')
      for (const one of misses) {
        lines.push(`    ${title(one.record)}: ${clock(one.actual)} (estimated ${clock(one.estimate)}), ${factor(Math.exp(logRatio(one)))}`)
      }
    }
  }

  const late = timed.filter(one => one.estimate <= options.thresholdS && one.actual > options.thresholdS)
  lines.push(`Estimated under ${limit} but ran past it: ${late.length}`)
  for (const { record, estimate, actual } of late.slice(-LISTED)) {
    lines.push(`  ${title(record)}: ${clock(actual)} (estimated ${clock(estimate)})`)
  }

  const none = commands.flatMap(record => (record.monitor?.kind === 'none' ? [record.monitor.reason] : []))
  const indefinite = commands.flatMap(record => (record.progress.kind === 'indefinite' ? [record.progress.reason] : []))
  lines.push(`monitor: none: ${none.length}`, ...reasons(none))
  lines.push(`eta: indefinite: ${indefinite.length}`, ...reasons(indefinite))
  const skipped = commands.filter(record => record.launchEstimate.kind === 'none')
  if (skipped.length > 0) {
    lines.push(`No estimate given: ${skipped.length} · ${skipped.filter(record => record.background).length} moved to the background`)
  }

  // a monitor dropped before its check is not in its command's annotation
  const declared = commands.filter(record => record.monitor?.kind === 'snippet' || record.monitorCheck !== null)
  const unread = commands.filter(record => record.status !== 'open' && record.monitorReading === false)
  const checked = declared.filter(record => record.monitorCheck?.result === 'dropped' && record.monitorCheck.by !== undefined)
  const broken = declared.filter(record => record.monitorCheck?.result === 'dropped' && record.monitorCheck.by === undefined)
  lines.push(`Monitors: ${declared.length} declared · ${unread.length} never gave a reading · ${checked.length} refused by the permission check · ${broken.length} dropped as unusable`)

  const corrected = commands.filter(record => record.corrections.count > 0)
  const kinds = CORRECTIONS.map(kind => ` · ${corrected.filter(record => record.corrections.kinds.includes(kind)).length} ${kind}`)
  lines.push(`Corrected: ${plural(corrected.length, 'command')}${corrected.length > 0 ? kinds.join('') : ''}`)
  lines.push(`Overran with no monitor reading, Claude told: ${commands.filter(record => record.notes.includes('overrun')).length}`)
  lines.push(`Monitor reading stuck, Claude told: ${commands.filter(record => record.notes.includes('stuck')).length}`)
  lines.push(`Monitor reading broken, Claude told: ${commands.filter(record => record.notes.includes('broken-reading')).length}`)

  const counts = CODES.map(([code, label]) => [label, refused.filter(record => record.kind === 'refusal' && record.codes.includes(code)).length] as const).filter(([, count]) => count > 0)
  lines.push(`Refusals: ${plural(refused.length, 'call')}${counts.map(([label, count]) => ` · ${label} ${count}`).join('')}`)

  return lines.join('\n')
}
