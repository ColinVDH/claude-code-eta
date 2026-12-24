import type { Monitor, Progress, RefusalCode } from './annotation'
import type { Command, NoteKind } from './command'
import { type OutputSample, type TimelineEvent, runSummary } from './timeline'

export const LOG_VERSION = 3
// the plugin's version, as its plugin.json gives it
export const PLUGIN_VERSION = '0.7.2'

/**
 * `open` is a command whose end has not been seen; `ended` is one whose end was
 * seen without its exit code. `stopped` is a background command stopped before
 * it ended, and `interrupted` a foreground one.
 */
export type Status = 'open' | 'done' | 'failed' | 'stopped' | 'interrupted' | 'ended'

/**
 * How a monitor fared before it first ran: passed, or dropped with why, who
 * judged it (auto mode, the person's prompt for the command, or its own real
 * call) and how long that took. A monitor dropped for its syntax has no judge.
 */
export type MonitorCheck = { result: 'passed' | 'dropped'; reason?: string; by?: 'auto mode' | 'prompt' | 'call'; ms: number }

/**
 * What a correction changed on a running command.
 */
export type CorrectionKind = 'monitor added' | 'monitor replaced' | 'estimate changed'

export type Corrections = { count: number; kinds: CorrectionKind[] }

/**
 * One command's line in the log, written when it starts and again when it ends.
 */
export type CommandRecord = {
  kind: 'command'
  v: number
  id: string
  session: string
  agentId?: string
  cwd: string
  description: string | null
  commandHash: string
  // the estimate as corrected
  progress: Progress
  // the estimate as given at launch
  launchEstimate: Progress
  monitor: Monitor | null
  // whether a monitor ever gave a reading; null for a command with no monitor that ran
  monitorReading: boolean | null
  monitorCheck: MonitorCheck | null
  corrections: Corrections
  // what Claude was told about the command while it ran
  notes: NoteKind[]
  // set where a rewind took back the call that started it
  rewound?: true
  // the model of the loop that ran it, or for a subagent its type
  model?: string
  agentType?: string
  // what happened to it while it ran, by seconds from its start, and its output where it had trouble
  timeline?: { events: TimelineEvent[]; thinned?: number; monitorRuns?: { count: number; medianMs: number; maxMs: number }; outputSamples?: OutputSample[] }
  background: boolean
  startedAt: string
  endedAt: string | null
  durationS: number | null
  exitCode: number | null
  status: Status
}

/**
 * A call the hook refused, and why.
 */
export type RefusalRecord = { kind: 'refusal'; v: number; id: string; session: string; agentId?: string; at: string; codes: RefusalCode[] }

/**
 * The session's setup, logged once: the plugin's and Claude Code's versions,
 * the settings in effect and the permission mode.
 */
export type SessionRecord = { kind: 'session'; v: number; id: string; at: string; plugin: string; claudeCode: string | null; model: string | null; settings: Record<string, unknown>; mode: string | null }

export type LogEntry = CommandRecord | RefusalRecord | SessionRecord

/**
 * How a command ended. `endedAt` is null where the end was never seen.
 */
/**
 * How a command ended, and for a stopped one who stopped it where that is known:
 * Claude's TaskStop, the person, or a notice of it (the person in the tasks
 * panel, or a limit of Claude Code's); `killed line` when only the output says so.
 */
export type Ending = { endedAt: number | null; exitCode: number | null; status: Status; by?: 'claude' | 'person' | 'notice' | 'killed line' }

/**
 * The folder the log is kept in: the one `ETA_DIR` names, else `claude-eta`
 * under the XDG state folder.
 */
export function dataDir(env: { dir?: string; xdgState?: string; home?: string }): string | undefined {
  if (env.dir !== undefined && env.dir !== '') {
    return env.dir.replace(/\/+$/, '')
  }
  const state = env.xdgState !== undefined && env.xdgState !== '' ? env.xdgState : env.home === undefined ? undefined : `${env.home}/.local/state`

  return state === undefined ? undefined : `${state.replace(/\/+$/, '')}/claude-eta`
}

/**
 * A session's log file, named by the day (UTC) the session started.
 */
export function logFile(dir: string, session: string, at: number): string {
  return `${dir}/${new Date(at).toISOString().slice(0, 10)}-${session}.jsonl`
}

export async function commandHash(command: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(command))

  return [...new Uint8Array(digest).slice(0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * A command's record as it stands: open until it has ended, then with its end,
 * its duration, how it ended and each part's actual time.
 */
export function recordOf(command: Command, session: string): CommandRecord {
  const { ending } = command
  const { progress, monitor } = command.annotation
  const startedAt = command.startedAt ?? 0
  const endedAt = ending?.endedAt ?? null

  return {
    kind: 'command',
    v: LOG_VERSION,
    id: command.id,
    session,
    ...(command.agentId === undefined ? {} : { agentId: command.agentId }),
    cwd: command.cwd,
    description: command.title,
    commandHash: command.commandHash,
    progress,
    launchEstimate: command.launch,
    monitor: monitor ?? null,
    monitorReading: command.monitor === undefined && !command.hasEverRead ? null : command.hasEverRead,
    monitorCheck: command.check ?? null,
    corrections: { count: command.corrections.count, kinds: [...command.corrections.kinds] },
    notes: [...command.told],
    ...(command.rewoundAt === undefined ? {} : { rewound: true }),
    ...(command.model === undefined ? {} : { model: command.model }),
    ...(command.agentType === undefined ? {} : { agentType: command.agentType }),
    ...(command.timeline === undefined ? {} : { timeline: timelineOf(command.timeline) }),
    background: command.output !== undefined,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: endedAt === null ? null : new Date(endedAt).toISOString(),
    durationS: endedAt === null ? null : Math.round(Math.max(0, endedAt - startedAt) / 100) / 10,
    exitCode: ending?.exitCode ?? null,
    status: ending?.status ?? 'open',
  }
}

function timelineOf(timeline: NonNullable<Command['timeline']>): NonNullable<CommandRecord['timeline']> {
  const monitorRuns = runSummary(timeline)

  return {
    events: [...timeline.events],
    ...(timeline.thinned > 0 ? { thinned: timeline.thinned } : {}),
    ...(monitorRuns === undefined ? {} : { monitorRuns }),
    ...(timeline.samples.length === 0 ? {} : { outputSamples: [...timeline.samples] }),
  }
}

/**
 * A log's entries, the last line of each id winning; a line that is no entry is
 * skipped.
 */
export function parseLog(text: string): LogEntry[] {
  const byId = new Map<string, LogEntry>()
  for (const line of text.split('\n')) {
    try {
      const value: unknown = JSON.parse(line)
      if (typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string' && 'kind' in value) {
        byId.set(value.id, value as LogEntry)
      }
    } catch {
      // a blank or cut-off line
    }
  }

  return [...byId.values()]
}

/**
 * Where a foreground command's result says it ended: its exit code where the
 * result gives one, and how it ended.
 */
export function outcomeOf(answer: { isError?: boolean; text?: string; result?: unknown }): Omit<Ending, 'endedAt'> {
  const result = (typeof answer.result === 'object' && answer.result !== null ? answer.result : {}) as { interrupted?: boolean }
  if (result.interrupted === true) {
    return { exitCode: null, status: 'interrupted', by: 'person' }
  }
  if (answer.isError !== true) {
    return { exitCode: 0, status: 'done' }
  }
  const code = /\bExit code (-?\d+)/.exec(answer.text ?? '')?.[1]
  const isInterrupted = code === undefined && /interrupt/i.test(answer.text ?? '')

  return isInterrupted ? { exitCode: null, status: 'interrupted', by: 'person' } : { exitCode: code === undefined ? null : Number(code), status: 'failed' }
}

/**
 * What the notice of a background command's end says: the call it ends, the
 * task, and the exit code its summary gives last.
 */
export function noticeOf(text: string): { toolUseId?: string; taskId?: string; exitCode?: number; isStopped: boolean } {
  const toolUseId = /<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/.exec(text)?.[1]
  const taskId = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(text)?.[1]
  const code = [...text.matchAll(/\bexit code (-?\d+)/gi)].pop()?.[1]

  return {
    ...(toolUseId === undefined ? {} : { toolUseId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(code === undefined ? {} : { exitCode: Number(code) }),
    isStopped: /<status>\s*(?:killed|stopped)\s*<\/status>/.test(text),
  }
}

const CLOSING = /(?:^|\n)\[(?:exited with code (-?\d+)|killed)\]\s*$/

/**
 * How a background command ended, from the line Claude Code closes its output
 * file with, a whole line read from the file's last bytes: `[exited with code N]`, or
 * `[killed]` for one that was stopped.
 */
export function closingOf(tail: string): Omit<Ending, 'endedAt'> | undefined {
  const match = CLOSING.exec(tail)
  if (match === null) {
    return undefined
  }
  if (match[1] === undefined) {
    return { exitCode: null, status: 'stopped', by: 'killed line' }
  }
  const exitCode = Number(match[1])

  return { exitCode, status: exitCode === 0 ? 'done' : 'failed' }
}
