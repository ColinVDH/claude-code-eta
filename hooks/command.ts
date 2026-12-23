import type { SessionMessage } from 'claude-code'

import type { Outcome } from '../types'
import type { Annotation, Progress } from './annotation'
import type { Corrections, Ending, MonitorCheck } from './log'
import type { Count } from './reading'
import type { Timeline } from './timeline'

/**
 * What Claude is told about a running command, each at most once per monitor:
 * its monitor was dropped, has given no reading, has read the same for long, or
 * reads in a way that cannot be right; it has none and runs long; with no
 * reading from a monitor, it has overrun its estimate; or it was moved to the
 * background with no estimate.
 */
export type NoteKind = 'dropped' | 'no-reading' | 'stuck' | 'broken-reading' | 'no-monitor' | 'overrun' | 'no-estimate'

/**
 * What is wrong with a reading: a figure over its total; or a figure that,
 * against one read before, says less of the command is done or has another
 * total. Figures are as `figureOf` gives them.
 */
export type Fault = { kind: 'over-total'; figure: string } | { kind: 'shifted'; from: string; to: string; isBackwards: boolean; totals?: { from: number; to: number } }

/**
 * A command from the moment the hook lets it through until its row goes.
 */
export type Command = {
  id: string
  // as Claude wrote it; a correction replaces it
  annotation: Annotation
  // the estimate as given at launch
  launch: Progress
  title: string | null
  commandHash: string
  // the folder the command started from, where its monitor runs
  cwd: string
  agentId?: string
  startedAt?: number
  // a background command's output file, and its task as Claude knows it
  output?: string
  taskId?: string
  // the monitor that runs, once checked, and since when
  monitor?: string
  monitorSince?: number
  check?: MonitorCheck
  // why the monitor was dropped, told to Claude with the task id
  dropped?: string
  // the notes not to be given again until a correction, and every one given
  notes: Set<NoteKind>
  told: Set<NoteKind>
  // whether Claude was woken for this command, which happens once at most
  isWoken: boolean
  // the monitor's last line when it was no reading
  lastPrinted?: string
  corrections: Corrections
  nextRunAt: number
  // whether the monitor that runs now has read, and whether any has
  hasReading: boolean
  hasEverRead: boolean
  // the last reading's figure, if it had one, and how much of the command that says is done
  reading?: { count?: Count; fraction?: number; at: number }
  // kept to tell a stuck or broken monitor: the figure or word last read and since when, with whether it
  // reads the whole command done or more; the most read as done; the last n/N read; since when the whole
  // has read done
  said?: { text: string; at: number; isAtEnd: boolean }
  peak?: { fraction: number; figure: string }
  lastTotal?: { total: number; figure: string }
  fullAt?: number
  outputSize: number
  missingChecks: number
  ended?: { at: number; outcome: Outcome }
  // how it ended, as its record gives it
  ending?: Ending
  // stops the monitor run under way; set while there is one
  stopMonitor?: () => void
  // the conversation it started in, the only one its notes and duration line go to
  session?: string
  // when a rewind took back the call that started it, after which Claude is told nothing more of it
  rewoundAt?: number
  // kept with logging on alone: what happened to it, the model of the loop that ran it or the subagent's
  // type, and the log file of the session it started in, which keeps its records after a resume
  timeline?: Timeline
  model?: string
  agentType?: string
  logPath?: string
}

/**
 * A command as the session's state keeps it across a reload of the hooks module.
 */
export type SavedCommand = Omit<Command, 'notes' | 'told' | 'stopMonitor'> & { notes: NoteKind[]; told: NoteKind[] }

/**
 * A duration line not yet sent, for the conversation its command started in.
 */
export type EndLine = { line: string; session?: string }

/**
 * What a reload of the hooks module must not lose: the background commands
 * running, the notes not yet given, and the duration lines not yet sent, which
 * a copy of the module from before the line kept its conversation kept bare.
 */
export type Running = {
  commands: SavedCommand[]
  notes: { id: string; loop: string; kind: NoteKind; text: string }[]
  endLines: [string, EndLine | string][]
  isTurnRunning: boolean
}

export function newCommand(fields: Pick<Command, 'id' | 'annotation' | 'title' | 'commandHash' | 'cwd' | 'agentId'>): Command {
  return { ...fields, launch: fields.annotation.progress, notes: new Set(), told: new Set(), isWoken: false, corrections: { count: 0, kinds: [] }, nextRunAt: 0, hasReading: false, hasEverRead: false, outputSize: -1, missingChecks: 0 }
}

/**
 * A reading's figure, as `140/500` or `45%`.
 */
export function figureOf(count: Count): string {
  return count.isPercent === true ? `${count.done}%` : `${count.done}/${count.total}`
}

/**
 * Takes a monitor's reading into the command and returns what is wrong with it,
 * if anything. A word, a figure over its total, or one out of a total of 0, is
 * left out of the bar. A share lower than the most read before, or an n/N whose total is not
 * the last n/N's, is shown, as a command can find more work along the way. A
 * reading that says the same again keeps the time its share was first read,
 * which the bar's pace rests on.
 *
 * :param line: the line the monitor printed, which for a word is the word
 */
export function applyReading(command: Command, reading: { count?: Count }, line: string, at: number): Fault | undefined {
  const { count } = reading
  const text = count === undefined ? line : figureOf(count)
  const isOver = count !== undefined && (count.total <= 0 || count.done > count.total)
  if (command.said?.text !== text) {
    command.said = { text, at, isAtEnd: count !== undefined && (isOver || count.done === count.total) }
  }
  command.hasReading = true
  command.hasEverRead = true
  if (count === undefined) {
    // a word keeps the last figure on the bar
    command.reading = command.reading?.count === undefined ? { at } : command.reading
    return undefined
  }
  if (isOver) {
    return { kind: 'over-total', figure: text }
  }
  const fraction = count.done / count.total
  const { peak, lastTotal } = command
  command.reading = { count, fraction, at: fraction === command.reading?.fraction ? (command.reading?.at ?? at) : at }
  command.fullAt = fraction === 1 ? (command.fullAt ?? at) : undefined
  if (peak === undefined || fraction > peak.fraction) {
    command.peak = { fraction, figure: text }
  }
  if (count.isPercent !== true) {
    command.lastTotal = { total: count.total, figure: text }
  }
  const isBackwards = peak !== undefined && fraction < peak.fraction
  if (count.isPercent !== true && lastTotal !== undefined && count.total !== lastTotal.total) {
    return { kind: 'shifted', from: lastTotal.figure, to: text, isBackwards, totals: { from: lastTotal.total, to: count.total } }
  }

  return isBackwards ? { kind: 'shifted', from: peak.figure, to: text, isBackwards } : undefined
}

/**
 * What a rewind takes back: the calls in the conversation's rows after the last
 * row it keeps, and the subagents those calls started. The rows kept are the
 * conversation's first ones, matched by handle; with none kept every row goes,
 * and where none of them can be found nothing does.
 *
 * :param rows: the conversation before the rewind, each row with its handle
 * :param kept: the rows the rewind keeps
 */
export function takenBack(rows: readonly SessionMessage[], kept: readonly SessionMessage[]): { calls: Set<string>; agents: Set<string> } {
  const handles = new Set(kept.flatMap(row => row.handle ?? []))
  const last = rows.findLastIndex(row => row.handle !== undefined && handles.has(row.handle))
  const uses = handles.size > 0 && last === -1 ? [] : rows.slice(last + 1).flatMap(row => row.toolUses)

  return { calls: new Set(uses.map(use => use.tool_use_id)), agents: new Set(uses.flatMap(use => use.agentId ?? [])) }
}

/**
 * Forgets what the monitor before read, once another or none takes its place.
 */
export function clearReadings(command: Command): void {
  command.hasReading = false
  command.reading = undefined
  command.lastPrinted = undefined
  command.said = undefined
  command.peak = undefined
  command.lastTotal = undefined
  command.fullAt = undefined
}

/**
 * Judges a command's readings afresh after a correction, and lets its notes
 * about them be told again: a new monitor's from nothing, and after a new
 * estimate, the reading as it stands from now on, with an overrun of the new
 * estimate told too.
 */
export function rejudge(command: Command, isNewMonitor: boolean, at: number): void {
  const kinds: NoteKind[] = isNewMonitor ? ['stuck', 'broken-reading', 'no-reading'] : ['stuck', 'broken-reading', 'overrun']
  for (const kind of kinds) {
    command.notes.delete(kind)
  }
  command.isWoken = false
  if (isNewMonitor) {
    clearReadings(command)
    return
  }
  const { said, fullAt, reading } = command
  command.said = said === undefined ? undefined : { ...said, at }
  command.fullAt = fullAt === undefined ? undefined : at
  command.peak = reading?.count === undefined || reading.fraction === undefined ? command.peak : { fraction: reading.fraction, figure: figureOf(reading.count) }
}
