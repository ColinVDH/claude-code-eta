import { atom, read } from 'claude-code'
import type { EngineInterface, Register, Timer, ToolCallResult } from 'claude-code'

import type { Outcome } from '../types'
import { type Monitor, type Progress, type RefusalCode, judge, shortReason, totalS, unmeasurable } from './annotation'
import { type Command, type EndLine, type Fault, type NoteKind, type Running, applyReading, clearReadings, figureOf, newCommand, rejudge, takenBack } from './command'
import { clearDisplay, configureDisplay, loadPaneClosed, publish, registerDisplays } from './display'
import { guidance } from './guidance'
import { type CorrectionKind, type Ending, type LogEntry, type MonitorCheck, type Status, LOG_VERSION, PLUGIN_VERSION, closingOf, commandHash, dataDir, logFile, noticeOf, outcomeOf, parseLog, recordOf } from './log'
import { lastLine, outputHead, outputTail, parseReading } from './reading'
import { type TimelineEvent, addEvent, addRun, newTimeline } from './timeline'
import { rowOf } from './render'
import { type Settings, settingsOf } from './settings'
import { RUN_LIMIT_MS, clock, durationLine, nextRunAt, tellsDuration } from './timing'

const TICK_MS = 500
const SECOND_MS = 1_000
const SYNTAX_TIMEOUT_MS = 5_000
const TAIL_BYTES = 256
// a background output file missing this many checks in a row has gone with its command
const MISSING_CHECKS = 3
// a finished command's row stays this long
const ENDED_ROW_MS = 2_000
// a monitor that has given no reading is reported after this share of its command's estimate, and no sooner than the minimum
const NO_READING_SHARE = 0.1
const NO_READING_MIN_MS = 60_000
// a monitor whose reading has not changed for this share of its command's estimate, and at least the minimum, is reported
const STUCK_SHARE = 0.5
const STUCK_MIN_MS = 60_000
// a monitor that has read the whole command done for this share of its estimate, and at least the minimum, while it runs on is reported
const FULL_SHARE = 0.1
const FULL_MIN_MS = 60_000
// a command whose monitor has given no reading that runs this many times its estimate, and a minute past it, is told
const OVERRUN_FACTOR = 2
const OVERRUN_MIN_MS = 60_000
// duration lines kept for notices not yet arrived
const KEPT_LINES = 50
// how often, with logging on, running commands' records are written with their timelines
const TIMELINE_LOG_MS = 10_000
// how often a log write starts over when another process has changed the file
const LOG_TRIES = 5
// how much of the end of a command's output a note may quote from
const EVIDENCE_BYTES = 4_096
// with logging on, a troubled command's output is kept as this many first and last lines, each cut to the width
const SAMPLE_LINES = 20
const SAMPLE_WIDTH = 200
const SAMPLE_BYTES = 16_384
// how long a correction's result waits for its new monitor's first run
const FIRST_RUN_MS = 2_000

type BashResult = { backgroundOutputPath?: string; backgroundTaskId?: string }

/**
 * A correction of a running command, from its call until its result: what it
 * carries, and what Claude is told of it.
 */
type Correction = { taskId: string; progress?: Progress; progressProblem?: string; monitor?: Monitor; dropped?: string; check?: MonitorCheck; answer?: string }

const RUNNING = { plugin: 'eta', key: 'running' } as const
const running = atom(RUNNING, undefined as unknown)

const commands = new Map<string, Command>()
const corrections = new Map<string, Correction>()
// the commands of monitor checks under way, which are answered once allowed and never run
const checks = new Set<string>()
// the duration line of each background command that has ended, until its notice takes it
const endLines = new Map<string, EndLine>()
// notes for each loop, the main one under '', until a result it sees carries them
const notes = new Map<string, { command: Command; kind: NoteKind; text: string }[]>()
// the entries this copy of the module has for each log file, by id
const logs = new Map<string, Map<string, LogEntry>>()
let settings: Settings = settingsOf({})
let timer: Timer | undefined
let isTicking = false
// whether a turn of the main conversation is under way, so Claude is not woken
let isTurnRunning = false
let publishedSecond: number | undefined
let session = ''
// where a monitor check's $OUTPUT seems to point; nothing is written there
let checkDir = '/tmp'
let isSandboxed = false
let isDurationLineOn = true
// the plugin's data folder, and with logging on the folder of the logs and the current session's file
let dataFolder: string | undefined
let logDir: string | undefined
let logPath: string | undefined
let writes: Promise<void> = Promise.resolve()
// names this copy's temporary files, apart from another process's
const writer = crypto.randomUUID().slice(0, 8)
let timelineLoggedAt = 0

function debug($: EngineInterface, line: string): void {
  $.ui.log(line, { to: 'debug' })
}

/**
 * Whether the person has the sandbox on now, or as last known where the setting
 * cannot be read.
 */
async function readSandbox($: EngineInterface): Promise<boolean> {
  try {
    const sandbox = await $.settings.read({ key: 'sandbox' })

    return typeof sandbox === 'object' && sandbox !== null && 'enabled' in sandbox && sandbox.enabled === true
  } catch {
    return isSandboxed
  }
}

async function setUp($: EngineInterface): Promise<void> {
  const [named, xdgState, home, logged, durationSwitch, sandboxed] = await Promise.all([
    $.env.get('ETA_DIR').catch(() => undefined),
    $.env.get('XDG_STATE_HOME').catch(() => undefined),
    $.env.get('HOME').catch(() => undefined),
    $.env.get('ETA_LOG').catch(() => undefined),
    $.env.get('ETA_DURATION_LINE').catch(() => undefined),
    readSandbox($),
  ])
  isDurationLineOn = !/^(?:0|false|off|no)$/i.test(durationSwitch ?? '')
  isSandboxed = sandboxed
  dataFolder = dataDir({ dir: named, xdgState, home })
  logDir = dataFolder !== undefined && /^(?:1|true|on|yes)$/i.test(logged ?? '') ? dataFolder : undefined
  await bindSession($, true)
}

/**
 * Takes the session the engine is on now: its id, the scratchpad a monitor
 * check's $OUTPUT seems to point into, and with logging on its log file, which
 * gets the session's record. A session already bound is left as it is, unless
 * the module has just started.
 */
async function bindSession($: EngineInterface, isStart: boolean): Promise<void> {
  const [info, now] = await Promise.all([$.session.info().catch(() => undefined), $.clock.now()])
  const id = /([^/]+)\.jsonl$/.exec(info?.transcriptPath ?? '')?.[1] ?? ''
  if (!isStart && (info === undefined || id === session)) {
    return
  }
  session = id
  checkDir = info?.scratchpadDir ?? dataFolder ?? '/tmp'
  logPath = logDir === undefined ? undefined : logFile(logDir, session, now)
  debug($, `session ${session}, log ${logPath ?? 'off'}`)
  if (logPath === undefined) {
    return
  }
  const [version, mode, model] = await Promise.all([
    $.session.version().catch(() => undefined),
    $.state.get({ plugin: 'engine', key: 'mode' }).catch(() => undefined),
    $.session.model().catch(() => undefined),
  ])
  log($, {
    kind: 'session',
    v: LOG_VERSION,
    id: session,
    at: new Date(now).toISOString(),
    plugin: PLUGIN_VERSION,
    claudeCode: version?.version ?? null,
    model: model ?? null,
    settings: { ...settings, durationLine: isDurationLineOn, sandbox: isSandboxed },
    mode: typeof mode?.value === 'string' ? mode.value : null,
  })
}

/**
 * Adds an event to a command's timeline, which only logging keeps.
 */
function track(command: Command, event: TimelineEvent): void {
  if (command.timeline !== undefined) {
    addEvent(command.timeline, event)
  }
}

/**
 * Seconds from a command's start, to a tenth.
 */
function offsetS(command: Command, at: number): number {
  return Math.round((at - (command.startedAt ?? at)) / 100) / 10
}

/**
 * Puts an entry in a log file, the current session's unless another is named.
 * Does nothing with logging off. An entry whose write fails goes out with the
 * next one.
 */
function log($: EngineInterface, entry: LogEntry, to = logPath): void {
  if (to === undefined) {
    return
  }
  const own = logs.get(to) ?? new Map<string, LogEntry>()
  logs.set(to, own.set(entry.id, entry))
  writes = writes.then(() => writeLog($, to, own)).catch(error => debug($, `log not written: ${String(error)}`))
}

/**
 * Writes entries into a log file, whole and through a temporary file. The other
 * entries it holds stay, as another process may write the same log; one that
 * exists but cannot be read is left alone.
 */
async function writeLog($: EngineInterface, path: string, own: ReadonlyMap<string, LogEntry>): Promise<void> {
  const temporary = `${path}.${writer}.tmp`
  for (let i = 0; i < LOG_TRIES; i++) {
    const version = await versionOf($, path)
    const held = version === undefined ? [] : parseLog(await $.fs.read(path))
    const entries = new Map([...held.map(one => [one.id, one] as const), ...own])
    await $.fs.write(temporary, `${[...entries.values()].map(one => JSON.stringify(one)).join('\n')}\n`)
    if ((await versionOf($, path)) === version) {
      await $.fs.rename(temporary, path)
      return
    }
  }
  throw new Error(`${path} kept changing`)
}

/**
 * A file's version, undefined when there is no file.
 */
async function versionOf($: EngineInterface, path: string): Promise<number | undefined> {
  try {
    return (await $.fs.stat(path)).version ?? 0
  } catch (error) {
    if (/ENOENT$/.test(error instanceof Error ? error.message : String(error))) {
      return undefined
    }
    throw error
  }
}

/**
 * Logs a command's record as it stands, under the session it started in and in
 * that session's file, whatever session is on now. One not started, as its call
 * waits for permission, is left out.
 */
function logCommand($: EngineInterface, command: Command): void {
  if (command.startedAt === undefined) {
    return
  }
  log($, recordOf(command, command.session ?? session), command.logPath ?? logPath)
}

async function checkSyntax($: EngineInterface, snippet: string): Promise<string | undefined> {
  try {
    const ran = await $.process.run(['bash', '-n'], { stdin: snippet, timeoutMs: SYNTAX_TIMEOUT_MS })
    if (ran.exitCode === 0) {
      return undefined
    }
    const said = ran.stderr.split('\n').find(line => line.trim() !== '') ?? `exit code ${ran.exitCode}`

    return said.replace(/^bash: (?:line \d+: )?/, '').trim()
  } catch {
    // a check that cannot run leaves the permission check to judge the monitor
    return undefined
  }
}

function taskOf(command: Command): string {
  return command.taskId ?? command.id
}

/**
 * Keeps a note for the loop that runs the command, once per kind, until a
 * result that loop sees carries it.
 */
function note(command: Command, kind: NoteKind, text: string, at = command.startedAt ?? 0): void {
  if (command.notes.has(kind)) {
    return
  }
  command.notes.add(kind)
  command.told.add(kind)
  track(command, { t: offsetS(command, at), kind: 'note', note: kind, delivery: isOwnSession(command) ? 'result' : 'held', text })
  const loop = command.agentId ?? ''
  notes.set(loop, [...(notes.get(loop) ?? []), { command, kind, text }])
}

/**
 * Whether the conversation a command started in is the current one, the only
 * one its notes and duration line go to; a subagent's is its parent's. A
 * command whose call a rewind took back has none.
 */
function isOwnSession(command: Command): boolean {
  return command.rewoundAt === undefined && (command.session === undefined || command.session === session)
}

/**
 * The notes kept for a loop, less advice on a command that has since ended. A
 * note of a command from another conversation is held until that conversation
 * is current again.
 */
async function takeNotes($: EngineInterface, agentId: string | undefined): Promise<string[]> {
  const loop = agentId ?? ''
  // a dropped monitor's note rides on its own foreground command's result, which comes as it ends
  const kept = (notes.get(loop) ?? []).filter(one => one.command.ended === undefined || (one.kind === 'dropped' && isOwnSession(one.command)))
  const [due, held] = [kept.filter(one => isOwnSession(one.command)), kept.filter(one => !isOwnSession(one.command))]
  if (held.length === 0) {
    notes.delete(loop)
  } else {
    notes.set(loop, held)
  }
  const now = kept.length > 0 ? await $.clock.now() : 0
  for (const { command, kind } of kept) {
    const told = command.timeline?.events.findLast(one => one.kind === 'note' && one.note === kind)
    if (told?.kind !== 'note') {
      continue
    }
    if (!isOwnSession(command) && told.delivery === 'result') {
      told.delivery = 'held'
      logCommand($, command)
    } else if (isOwnSession(command) && told.delivery === 'held') {
      told.deliveredT = offsetS(command, now)
      logCommand($, command)
    }
  }

  return due.map(one => one.text)
}

/**
 * A result with these lines and the notes kept for its loop. A refused call
 * carries none, so its notes wait for the next result.
 */
async function withNotes($: EngineInterface, answer: ToolCallResult, agentId: string | undefined, lines: readonly string[] = []): Promise<ToolCallResult> {
  if (answer.deny !== undefined) {
    return answer
  }
  const context = [...lines, ...(await takeNotes($, agentId))]

  return context.length === 0 ? answer : { ...answer, context: [...(answer.context ?? []), ...context] }
}

/**
 * Starts a turn with a note while Claude is idle, at most once per command until
 * a correction: a note that rides on a result waits as long as Claude waits for
 * the command itself. A subagent cannot be woken, so its notes ride on its next
 * result; nor can the command's conversation while another is current.
 */
function wake($: EngineInterface, command: Command, kind: NoteKind, text: string, isRestartForbidden = true): void {
  if (command.isWoken || command.agentId !== undefined || isTurnRunning || !isOwnSession(command)) {
    return
  }
  command.isWoken = true
  const told = command.timeline?.events.findLast(one => one.kind === 'note' && one.note === kind)
  if (told?.kind === 'note') {
    told.delivery = 'wake'
  }
  const kept = notes.get('') ?? []
  notes.set('', kept.filter(one => one.command !== command || one.kind !== kind))
  debug($, `wake for ${command.id}: ${kind}`)
  const rest = isRestartForbidden ? 'Do nothing else, and do not stop or restart the command.' : 'Do nothing else.'
  $.prompt.submit({ text: `${text} ${rest}` }).catch(error => {
    debug($, `wake failed: ${String(error)}`)
    notes.set('', [...(notes.get('') ?? []), { command, kind, text }])
  })
}

/**
 * The end of a command's output as every note quotes it: its last lines, or in a
 * few words that there are none; `isEmpty` when there are none.
 */
async function outputLines($: EngineInterface, command: Command): Promise<{ shown: string[]; isEmpty: boolean }> {
  const stat = command.output === undefined ? undefined : await $.fs.stat(command.output).catch(() => undefined)
  if (command.output === undefined || stat === undefined) {
    return { shown: ['The output file is missing.'], isEmpty: true }
  }
  const offset = Math.max(0, stat.size - EVIDENCE_BYTES)
  const lines = outputTail(await $.fs.read(command.output, { offset, length: stat.size - offset }).catch(() => ''))

  return { shown: lines.length === 0 ? ['The output is empty so far.'] : ['The output ends:', ...lines.map(line => `  ${line}`)], isEmpty: lines.length === 0 }
}

/**
 * The end of a command's output for a note, or undefined where the note no
 * longer holds once it is read: the command has ended or been corrected
 * meanwhile, or `isStill` says so.
 */
async function linesForNote($: EngineInterface, command: Command, isStill: () => boolean): Promise<{ shown: string[]; isEmpty: boolean } | undefined> {
  const { annotation, monitor } = command
  const lines = await outputLines($, command)

  return command.ended === undefined && command.annotation === annotation && command.monitor === monitor && isStill() ? lines : undefined
}

/**
 * Whether a command had trouble worth keeping its output for: a monitor that
 * never read, was dropped or was corrected, or a note to Claude.
 */
function isTroubled(command: Command): boolean {
  const { monitor } = command.annotation

  return (monitor?.kind === 'snippet' && !command.hasReading) || command.dropped !== undefined || command.corrections.count > 0 || command.told.size > 0
}

/**
 * Keeps the first and last lines of a command's output on its timeline, with
 * logging on.
 */
async function sampleOutput($: EngineInterface, command: Command, at: number): Promise<void> {
  const stat = command.output === undefined ? undefined : await $.fs.stat(command.output).catch(() => undefined)
  if (command.timeline === undefined || command.output === undefined || stat === undefined) {
    return
  }
  const length = Math.min(stat.size, SAMPLE_BYTES)
  const [head, tail] = await Promise.all([
    $.fs.read(command.output, { offset: 0, length }).catch(() => ''),
    $.fs.read(command.output, { offset: stat.size - length, length }).catch(() => ''),
  ])
  command.timeline.samples.push({ t: offsetS(command, at), first: outputHead(head, SAMPLE_LINES, SAMPLE_WIDTH), last: outputTail(tail, SAMPLE_LINES, SAMPLE_WIDTH) })
}

/**
 * Keeps in the session's state what a reload of this module would otherwise lose.
 */
function save($: EngineInterface): void {
  const kept: Running = {
    commands: [...commands.values()].map(command => ({ ...command, notes: [...command.notes], told: [...command.told], stopMonitor: undefined })),
    notes: [...notes].flatMap(([loop, kept]) => kept.map(one => ({ id: one.command.id, loop, kind: one.kind, text: one.text }))),
    endLines: [...endLines],
    isTurnRunning,
  }
  $.state.set(RUNNING, kept).catch(error => debug($, `state not kept: ${String(error)}`))
}

/**
 * Carries on with the background commands a copy of this module before a reload
 * was following: their monitors were checked in this same session. A foreground
 * command's end reaches only the copy that ran it, so it is left behind.
 */
async function restore($: EngineInterface): Promise<void> {
  const kept = (await read($, running).catch(() => undefined)) as Running | undefined
  if (kept === undefined || commands.size > 0) {
    return
  }
  for (const saved of kept.commands) {
    if (saved.output !== undefined) {
      commands.set(saved.id, { ...saved, notes: new Set(saved.notes), told: new Set(saved.told) })
    }
  }
  for (const one of kept.notes) {
    const command = commands.get(one.id)
    if (command !== undefined) {
      notes.set(one.loop, [...(notes.get(one.loop) ?? []), { command, kind: one.kind, text: one.text }])
    }
  }
  for (const [id, line] of kept.endLines) {
    endLines.set(id, typeof line === 'string' ? { line } : line)
  }
  isTurnRunning = kept.isTurnRunning
  if (commands.size > 0) {
    debug($, `carried on with ${commands.size} commands after a reload`)
    ensureTimer($)
  }
}

function updateAdvice(taskId: string, what: string): string {
  return `run a Bash call made only of comments: "# eta update ${taskId}" then ${what}`
}

/**
 * :param output: the command's output so far, as a note quotes it, where it has any
 */
function noteDropped(command: Command, output: readonly string[] = []): void {
  if (command.dropped === undefined) {
    return
  }
  const lines = `${unmeasurable(command.annotation.progress) !== undefined ? '"# eta: <time>" and ' : ''}"# monitor: <snippet>"`
  const fix = command.output === undefined ? '' : ` To give it one, ${updateAdvice(taskOf(command), lines)}.`
  note(command, 'dropped', [`eta: the monitor${command.output === undefined ? '' : ` for task ${taskOf(command)}`} was dropped (${command.dropped}); the command runs without it.${fix}`, ...output].join('\n'))
}

function quoted(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * Checks a monitor before it first runs, as the spec's permission check says,
 * from the hook of the Bash call that carries it, before that call is decided.
 * In auto mode it goes through as a Bash call of Claude's own, so the rules
 * and the classifier judge it like any command. In other modes a monitor
 * whose call will ask the person passes, as the prompt shows it, unless a rule
 * denies the snippet; otherwise it
 * gets that call too, which asks the person unless a rule allows it. This
 * plugin's `tool.run` answers that call once allowed, so the snippet does not
 * run. A check that cannot be made drops the monitor.
 *
 * :param call: the Bash call that carries the monitor, a command's or a correction's
 */
async function checkMonitor($: EngineInterface, snippet: string, call: { id: string; command: string; agentId?: string }): Promise<MonitorCheck> {
  const began = await $.clock.now()
  const done = async (check: Omit<MonitorCheck, 'ms'>): Promise<MonitorCheck> => ({ ...check, ms: (await $.clock.now()) - began })
  const mode = (await $.state.get({ plugin: 'engine', key: 'mode' }).catch(() => undefined))?.value
  if (typeof mode !== 'string') {
    return done({ result: 'dropped', reason: 'the permission mode could not be read' })
  }
  const by = mode === 'auto' ? 'auto mode' : 'call'
  const agent = call.agentId === undefined ? {} : { agentId: call.agentId }
  const assignment = `OUTPUT=${quoted(`${checkDir}/eta-check-${call.id}.output`)}`
  const command = `${assignment}\n${snippet}`
  const refusedFor = (said: string) => `refused by the permission check: ${shortReason(said.replace(`${assignment}\n`, '').replace(assignment, ''))}`
  if (by === 'call') {
    const verdict = await $.tool.check({ tool: 'Bash', input: { command: call.command } }).catch(() => undefined)
    if (verdict?.decision === 'ask') {
      // deny rules skip the comment that holds the snippet, so it is checked by itself too
      const own = await $.tool.check({ tool: 'Bash', input: { command } }).catch(() => undefined)
      if (own === undefined) {
        return done({ result: 'dropped', reason: 'the permission check could not be made', by: 'prompt' })
      }

      return done(own.decision === 'deny' ? { result: 'dropped', reason: refusedFor(own.reason ?? 'a deny rule'), by: 'prompt' } : { result: 'passed', by: 'prompt' })
    }
  }
  checks.add(command)
  try {
    const ran = await $.agent.call({ tool: 'Bash', input: { command, description: 'Check the progress monitor' }, ...agent })

    return done(ran.deny === undefined ? { result: 'passed', by } : { result: 'dropped', reason: refusedFor(ran.deny), by })
  } catch (error) {
    return done({ result: 'dropped', reason: `the permission check could not be made: ${String(error)}`, by })
  } finally {
    checks.delete(command)
  }
}

function outcomeOfStatus(status: Status): Outcome {
  return status === 'done' || status === 'failed' || status === 'stopped' ? status : status === 'interrupted' ? 'stopped' : 'ended'
}

/**
 * Ends a command: its monitor stops, its row stays a moment marked with how it
 * went, its record is closed, and its duration line is returned when it ran to
 * its end long enough to get one, with the conversation it started in current.
 * A stopped command gets none.
 */
function finish($: EngineInterface, command: Command, ending: Ending, now: number): string | undefined {
  if (command.ended !== undefined || commands.get(command.id) !== command) {
    return undefined
  }
  const outcome = outcomeOfStatus(ending.status)
  command.ended = { at: ending.endedAt ?? now, outcome }
  command.ending = ending
  track(command, { t: offsetS(command, ending.endedAt ?? now), kind: 'end', status: ending.status, exitCode: ending.exitCode, ...(ending.by === undefined ? {} : { by: ending.by }) })
  command.stopMonitor?.()
  // the next tick draws the ended row, not waiting for the next second
  publishedSecond = undefined
  const { progress } = command.annotation
  const endedAt = ending.endedAt
  logCommand($, command)
  if (command.timeline !== undefined && isTroubled(command)) {
    void sampleOutput($, command, ending.endedAt ?? now).then(() => logCommand($, command))
  }
  const elapsedS = endedAt === null || command.startedAt === undefined ? 0 : (endedAt - command.startedAt) / 1000
  // an end while another conversation is current is told in that one, which gets no line
  const isTold = outcome !== 'stopped' && isOwnSession(command) && tellsDuration(command.launch, progress, elapsedS)
  const line = isTold ? durationLine(command.launch, progress, elapsedS) : undefined
  debug($, `end ${command.id}: ${ending.status}${line === undefined ? '' : `; ${line}`}${isOwnSession(command) ? '' : ', in another conversation'}`)
  if (line !== undefined && command.output !== undefined) {
    endLines.set(command.id, { line, ...(command.session === undefined ? {} : { session: command.session }) })
    for (const id of [...endLines.keys()].slice(0, Math.max(0, endLines.size - KEPT_LINES))) {
      endLines.delete(id)
    }
  }

  return line
}

function ensureTimer($: EngineInterface): void {
  timer ??= $.clock.every(TICK_MS, () => {
    void tick($)
  })
}

/**
 * Takes a call's result: a background command keeps running, watched through its
 * output file; a foreground one has ended, and its result gets its duration line.
 * Either way the result carries the notes kept for its loop.
 */
async function settleCall($: EngineInterface, command: Command, answer: ToolCallResult, agentId: string | undefined, isBackground: boolean): Promise<ToolCallResult> {
  if (answer.deny !== undefined || command.startedAt === undefined) {
    commands.delete(command.id)
    return answer
  }
  const result = (answer.result ?? {}) as BashResult
  const output = answer.isError === true ? undefined : result.backgroundOutputPath
  if (output !== undefined) {
    command.output = output
    command.taskId = result.backgroundTaskId
    save($)
    // at launch the output is quoted only where there is some
    const { shown, isEmpty } = await outputLines($, command)
    const lines = isEmpty ? [] : shown
    noteDropped(command, lines)
    if (!isBackground) {
      const now = await $.clock.now()
      track(command, { t: offsetS(command, now), kind: 'moved' })
      const elapsedMs = now - command.startedAt
      const estimateMs = (totalS(command.annotation.progress) ?? 0) * SECOND_MS
      // moved by its timeout past its estimate, it is asked for what it lacks on that same result
      if (estimateMs > 0 && elapsedMs > estimateMs && !command.hasReading) {
        await noteOverrun($, command, elapsedMs, true, now)
      }
      if (command.annotation.progress.kind === 'none') {
        await noteNoEstimate($, command, elapsedMs, now)
      }
    }
    logCommand($, command)
    debug($, `background ${command.id} as ${command.taskId ?? '?'}: ${output}`)

    return withNotes($, answer, agentId)
  }
  noteDropped(command)
  const now = await $.clock.now()
  const line = finish($, command, { endedAt: now, ...outcomeOf(answer) }, now)

  return withNotes($, answer, agentId, line === undefined || !isDurationLineOn ? [] : [line])
}

/**
 * Looks for the closing line at the end of a background command's output file,
 * and ends the command once it is there or the file is gone.
 */
async function checkEnd($: EngineInterface, command: Command, now: number): Promise<void> {
  const output = command.output!
  const stat = await $.fs.stat(output).catch(() => undefined)
  if (stat === undefined) {
    command.missingChecks++
    if (command.missingChecks >= MISSING_CHECKS) {
      finish($, command, { endedAt: null, exitCode: null, status: 'ended' }, now)
    }
    return
  }
  command.missingChecks = 0
  if (stat.size === command.outputSize) {
    return
  }
  command.outputSize = stat.size
  const offset = Math.max(0, stat.size - TAIL_BYTES)
  const closing = closingOf(await $.fs.read(output, { offset, length: stat.size - offset }).catch(() => ''))
  if (closing !== undefined) {
    finish($, command, { endedAt: stat.mtimeMs, ...closing }, now)
  }
}

/**
 * Ends at once the command of a task that a `TaskStop` call stopped.
 */
async function stopTask($: EngineInterface, taskId: string | undefined): Promise<void> {
  const command = [...commands.values()].find(one => one.ended === undefined && (one.taskId === taskId || one.id === taskId))
  if (command !== undefined) {
    const now = await $.clock.now()
    debug($, `stop ${command.id} by TaskStop`)
    finish($, command, { endedAt: now, exitCode: null, status: 'stopped', by: 'claude' }, now)
  }
}

/**
 * Marks the commands of the current conversation a rewind took back: those
 * whose calls, or whose subagents, it took. They run on with their rows, but
 * their notes are held for good, no wake is started for them, and a duration
 * line kept for one is dropped.
 */
async function takeBack($: EngineInterface, taken: { calls: Set<string>; agents: Set<string> }): Promise<void> {
  const now = await $.clock.now()
  const cut = [...commands.values()].filter(one => isOwnSession(one) && (taken.calls.has(one.id) || (one.agentId !== undefined && taken.agents.has(one.agentId))))
  for (const command of cut) {
    command.rewoundAt = now
    endLines.delete(command.id)
    track(command, { t: offsetS(command, now), kind: 'rewound' })
    logCommand($, command)
  }
  for (const id of taken.calls) {
    endLines.delete(id)
  }
  if (cut.length > 0) {
    debug($, `rewind took back ${cut.map(one => one.id).join(', ')}`)
    save($)
  }
}

/**
 * Tells Claude, once per command until a correction, that its monitor reads in a
 * way that cannot be right, quoting the end of the output between what was read
 * and what to do.
 *
 * :param isStill: whether the fault still stands once the output is read
 */
async function noteBroken($: EngineInterface, command: Command, said: string, advice: string, now: number, isStill = () => true): Promise<void> {
  if (command.notes.has('broken-reading')) {
    return
  }
  const lines = await linesForNote($, command, () => !command.notes.has('broken-reading') && isStill())
  if (lines === undefined) {
    return
  }
  const text = [said, ...lines.shown, advice].join('\n')
  note(command, 'broken-reading', text, now)
  wake($, command, 'broken-reading', text, false)
}

/**
 * Tells Claude a command has run past its estimate with no reading from a
 * monitor, asking it for a new estimate and a monitor, and returns the note, or
 * undefined where it no longer holds. The
 * monitor asked for counts as told, so no note of its own follows.
 *
 * :param isNoMonitorDue: whether the note for a command with no monitor is due as well, which this one
 *   then stands for, offering `none` too
 */
async function noteOverrun($: EngineInterface, command: Command, elapsedMs: number, isNoMonitorDue: boolean, now: number): Promise<string | undefined> {
  const task = taskOf(command)
  const snippet = command.monitor
  const estimateMs = (totalS(command.annotation.progress) ?? 0) * SECOND_MS
  const lines = await linesForNote($, command, () => !command.hasReading)
  if (lines === undefined) {
    return undefined
  }
  const why = snippet === undefined ? 'with no monitor to show its progress' : 'and its monitor has given no reading'
  const monitorAsk = isNoMonitorDue
    ? 'with "# monitor: <snippet>" if its output can show its progress, or "# monitor: none, <reason>" if it cannot'
    : `with a ${snippet === undefined ? '' : 'new '}"# monitor:" line too if its output can show its progress`
  const text = [
    `eta: task ${task} has run ${clock(elapsedMs / SECOND_MS, true)} against its estimate of ${clock(estimateMs / SECOND_MS, true)}, ${why}.`,
    ...lines.shown,
    `Check whether it is stuck. If it is not, give it a new estimate: ${updateAdvice(task, '"# eta: <time>"')}, ${monitorAsk}.`,
  ].join('\n')
  note(command, 'overrun', text, now)
  if (snippet === undefined && command.annotation.monitor?.kind !== 'none') {
    command.notes.add('no-monitor')
    command.told.add('no-monitor')
  }
  logCommand($, command)

  return text
}

/**
 * Asks Claude for the estimate, and a monitor, of a command that ran with none
 * and has moved to the background.
 */
async function noteNoEstimate($: EngineInterface, command: Command, elapsedMs: number, now: number): Promise<void> {
  const task = taskOf(command)
  const { shown } = await outputLines($, command)
  const text = [
    `eta: task ${task} was moved to the background after ${clock(elapsedMs / SECOND_MS, true)}, with no estimate.`,
    ...shown,
    `Give it one for the whole command: ${updateAdvice(task, '"# eta: <time>"')}, with "# monitor: <snippet>" if its output can show its progress, or "# monitor: none, <reason>" if it cannot.`,
  ].join('\n')
  note(command, 'no-estimate', text, now)
}

/**
 * A broken-reading note's first and last lines for a reading at fault.
 */
function faultLines(task: string, fault: Fault): [string, string] {
  const replace = updateAdvice(task, 'a new "# monitor:" line')
  if (fault.kind === 'over-total') {
    return [
      `eta: the monitor for task ${task} read ${fault.figure}, over its total, so the bar leaves it out. A reading says how much of the whole command is done: n/N with n at most N, or NN% up to 100%.`,
      `Replace the monitor: ${replace}.`,
    ]
  }
  const changes = [...(fault.isBackwards ? ['less of the command reads as done'] : []), ...(fault.totals === undefined ? [] : [`its total went from ${fault.totals.from} to ${fault.totals.to}`])]

  return [
    `eta: the monitor for task ${task} went from ${fault.from} to ${fault.to}: ${changes.join(', and ')}. A reading says how much of the whole command is done, so it should only grow, out of a total that stays the same.`,
    `If the command found more work along the way, do nothing. Otherwise replace the monitor: ${replace}.`,
  ]
}

/**
 * Runs a monitor through a shell, in the folder its command started from with
 * `$OUTPUT` set, in the sandbox where the person has it on. It is stopped, with
 * every process it started, once it ends, after 30 seconds or when `stopped`.
 */
async function runSnippet($: EngineInterface, command: Command, snippet: string, stopped: Promise<void>): Promise<string> {
  isSandboxed = await readSandbox($)
  const { token } = await $.process.open({
    argv: ['bash', '-c', `${snippet}\nwait`],
    ...(command.cwd === '' ? {} : { cwd: command.cwd }),
    env: { OUTPUT: command.output! },
    ...(isSandboxed ? { sandbox: true } : {}),
  })
  let stdout = ''
  let deadline: Timer | undefined
  const late = new Promise<'late'>(resolve => {
    deadline = $.clock.after(RUN_LIMIT_MS, () => resolve('late'))
    void stopped.then(() => resolve('late'))
  })
  try {
    for (;;) {
      const piece = await Promise.race([$.process.read({ token }), late])
      if (piece === 'late' || 'exit' in piece) {
        break
      }
      if (piece.stream === 'stdout' && 'text' in piece) {
        stdout += piece.text
      }
    }
  } finally {
    deadline?.cancel()
    await $.process.close({ token }).catch(() => undefined)
  }

  return stdout
}

/**
 * Runs a command's monitor once and takes its last line as a reading when it is one.
 */
async function runMonitor($: EngineInterface, command: Command, snippet: string): Promise<string | undefined> {
  let stop = () => {}
  const stopped = new Promise<void>(resolve => {
    stop = resolve
  })
  command.stopMonitor = stop
  const began = await $.clock.now()
  let failure: string | undefined
  const stdout = await runSnippet($, command, snippet, stopped).catch(error => {
    failure = String(error)
    debug($, `monitor ${command.id} failed: ${failure}`)
    return ''
  })
  const finished = await $.clock.now()
  // a correction has replaced the monitor, and may have started the new one's run
  if (command.stopMonitor !== stop) {
    return undefined
  }
  command.stopMonitor = undefined
  command.nextRunAt = nextRunAt(finished, finished - began)
  if (command.ended !== undefined) {
    return undefined
  }
  const t = offsetS(command, finished)
  if (command.timeline !== undefined) {
    addRun(command.timeline, finished - began)
  }
  failure ??= finished - began >= RUN_LIMIT_MS ? `stopped after ${RUN_LIMIT_MS / SECOND_MS}s` : undefined
  if (failure !== undefined) {
    track(command, { t, kind: 'monitor-failed', ms: finished - began, reason: failure })
  }
  const printed = lastLine(stdout)
  const reading = parseReading(printed)
  if (reading === undefined && printed !== '') {
    command.lastPrinted = printed
  }
  if (reading === undefined) {
    track(command, { t, kind: 'no-reading', line: printed === '' ? '(nothing)' : printed, count: 1 })
    return printed
  }
  const before = command.reading?.fraction
  const fault = applyReading(command, reading, printed, finished)
  // a word, or a reading over its total, has no share of its own
  const fraction = reading.count === undefined || fault?.kind === 'over-total' ? undefined : command.reading?.fraction
  track(command, { t, kind: 'reading', line: printed, ...(fraction === undefined ? {} : { fraction: Math.round(fraction * 1000) / 1000 }) })
  if (fraction !== before && fraction !== undefined) {
    debug($, `reading ${command.id}: "${printed}" is ${(fraction * 100).toFixed(1)}% done`)
  }
  if (fault !== undefined) {
    debug($, `reading ${command.id}: "${printed}" is ${fault.kind}`)
    const [said, advice] = faultLines(taskOf(command), fault)
    await noteBroken($, command, said, advice, finished)
  }

  return printed
}

/**
 * What a new monitor printed on its first run, where that run ends within
 * FIRST_RUN_MS; it runs on as usual otherwise.
 */
async function firstRun($: EngineInterface, command: Command, snippet: string): Promise<string[]> {
  let timer: Timer | undefined
  const late = new Promise<undefined>(resolve => {
    timer = $.clock.after(FIRST_RUN_MS, () => resolve(undefined))
  })
  const printed = await Promise.race([runMonitor($, command, snippet), late])
  timer?.cancel()
  if (printed === undefined) {
    return []
  }
  const line = outputTail(printed, 1)[0]

  return [line === undefined ? 'The new monitor printed nothing on its first run.' : `The new monitor's first run printed: ${line}${parseReading(printed) === undefined ? ', which is no reading' : ''}.`]
}

async function tick($: EngineInterface): Promise<void> {
  if (isTicking) {
    return
  }
  isTicking = true
  try {
    const now = await $.clock.now()
    for (const command of [...commands.values()]) {
      if (command.ended !== undefined) {
        if (now - command.ended.at >= ENDED_ROW_MS) {
          commands.delete(command.id)
        }
        continue
      }
      if (command.output === undefined || command.startedAt === undefined) {
        continue
      }
      await checkEnd($, command, now)
      if (command.ended !== undefined) {
        continue
      }
      const snippet = command.monitor
      if (snippet !== undefined && command.stopMonitor === undefined && now >= command.nextRunAt) {
        void runMonitor($, command, snippet)
      }
      const task = taskOf(command)
      const quietMs = Math.max(NO_READING_MIN_MS, NO_READING_SHARE * (totalS(command.annotation.progress) ?? 0) * SECOND_MS)
      if (snippet !== undefined && !command.hasReading && !command.notes.has('no-reading') && now - (command.monitorSince ?? now) >= quietMs) {
        const lines = await linesForNote($, command, () => !command.hasReading)
        const { shown, isEmpty } = lines ?? { shown: [], isEmpty: true }
        const printed = command.lastPrinted === undefined ? [] : [`The monitor's last line: ${outputTail(command.lastPrinted, 1)[0] ?? ''}`]
        const text = isEmpty
          ? [
              `eta: the monitor for task ${task} has given no reading in ${clock(quietMs / SECOND_MS, true)}, and the command's output file is still empty. Its output is likely piped through a filter such as tail or head, or redirected elsewhere, so $OUTPUT shows nothing until it ends.`,
              ...printed,
              `To fix it, relaunch the command without the filter, or give it a monitor that reads something other than $OUTPUT: ${updateAdvice(task, 'a new "# monitor:" line')}.`,
            ].join('\n')
          : [
              `eta: the monitor for task ${task} has given no reading in ${clock(quietMs / SECOND_MS, true)}; its last printed line must hold one figure, n/N or NN%, for how much of the whole command is done (combine nested counts into one), or be one word while there is nothing to count.`,
              ...printed,
              ...shown,
              `If the output shows the command is still starting up, do nothing. Otherwise replace the monitor: ${updateAdvice(task, 'a new "# monitor:" line')}.`,
            ].join('\n')
        if (lines !== undefined) {
          note(command, 'no-reading', text, now)
          wake($, command, 'no-reading', text, !isEmpty)
        }
      }
      const { progress, monitor } = command.annotation
      const elapsedMs = now - command.startedAt
      const estimateMs = (totalS(progress) ?? 0) * SECOND_MS
      const { said, fullAt, reading } = command
      const stillMs = said === undefined ? 0 : now - said.at
      // a reading of the whole command done, or more, is a broken-reading note's to tell
      if (snippet !== undefined && said !== undefined && !said.isAtEnd && estimateMs > 0 && stillMs >= Math.max(STUCK_MIN_MS, STUCK_SHARE * estimateMs) && !command.notes.has('stuck')) {
        const lines = await linesForNote($, command, () => command.said === said)
        const isFigure = reading?.count !== undefined && figureOf(reading.count) === said.text
        const text = [
          `eta: the monitor for task ${task} has read ${isFigure ? said.text : `"${said.text}"`} for ${clock(stillMs / SECOND_MS, true)} without a change; the command has run ${clock(elapsedMs / SECOND_MS, true)} against its estimate of ${clock(estimateMs / SECOND_MS, true)}.`,
          ...(lines?.shown ?? []),
          `Check whether the command is stuck or its monitor cannot see its progress. If it is progressing as expected, do nothing. If the monitor is at fault, replace it: ${updateAdvice(task, 'a new "# monitor:" line')}.`,
        ].join('\n')
        if (lines !== undefined) {
          note(command, 'stuck', text, now)
          wake($, command, 'stuck', text, false)
        }
      }
      if (snippet !== undefined && fullAt !== undefined && reading?.count !== undefined && estimateMs > 0 && now - fullAt >= Math.max(FULL_MIN_MS, FULL_SHARE * estimateMs)) {
        await noteBroken(
          $,
          command,
          `eta: the monitor for task ${task} has read ${figureOf(reading.count)}, the whole command done, for ${clock((now - fullAt) / SECOND_MS, true)}, but the command is still running.`,
          `Check whether the command is stuck at its end, or its monitor counts something that finishes before the command does. If it is finishing as expected, do nothing. If the monitor is at fault, replace it: ${updateAdvice(task, 'a new "# monitor:" line')}.`,
          now,
          () => command.fullAt === fullAt,
        )
      }
      const isLong = progress.kind === 'estimate' && elapsedMs > settings.longS * SECOND_MS
      const isMonitorAsked = snippet === undefined && monitor?.kind !== 'none'
      const isNoMonitorDue = isMonitorAsked && isLong && !command.notes.has('no-monitor')
      const isOverrun = estimateMs > 0 && elapsedMs >= OVERRUN_FACTOR * estimateMs && elapsedMs >= estimateMs + OVERRUN_MIN_MS
      if (!command.hasReading && isOverrun && !command.notes.has('overrun')) {
        const text = await noteOverrun($, command, elapsedMs, isNoMonitorDue, now)
        if (text !== undefined) {
          wake($, command, 'overrun', text, false)
        }
      } else if (isNoMonitorDue) {
        const lines = await linesForNote($, command, () => true)
        const text = [
          `eta: task ${task} has run past ${settings.longS}s with no monitor.`,
          ...(lines?.shown ?? []),
          `To show its progress, ${updateAdvice(task, '"# monitor: <snippet>", or "# monitor: none, <reason>"')}.`,
        ].join('\n')
        if (lines !== undefined) {
          note(command, 'no-monitor', text, now)
          wake($, command, 'no-monitor', text)
        }
      }
    }
    if (logPath !== undefined && now - timelineLoggedAt >= TIMELINE_LOG_MS) {
      timelineLoggedAt = now
      for (const command of commands.values()) {
        if (command.ended === undefined && command.timeline !== undefined) {
          logCommand($, command)
        }
      }
    }
    const second = Math.floor(now / SECOND_MS)
    if (second !== publishedSecond || commands.size === 0) {
      publishedSecond = second
      const isPaneOpen = await publish($, now, [...commands.values()].flatMap(command => rowOf(command) ?? []).sort((a, b) => a.startedAt - b.startedAt))
      save($)
      if (commands.size === 0 && !isPaneOpen) {
        timer?.cancel()
        timer = undefined
      }
    }
  } catch (error) {
    debug($, `tick failed: ${String(error)}`)
  } finally {
    isTicking = false
  }
}

function runningTask(taskId: string): Command | undefined {
  return [...commands.values()].find(one => one.ended === undefined && one.startedAt !== undefined && (one.taskId === taskId || one.id === taskId))
}

/**
 * Gives a command another monitor, or none, stopping a run of the one before.
 */
function replaceMonitor(command: Command, monitor: Monitor | undefined, at: number): void {
  command.stopMonitor?.()
  command.stopMonitor = undefined
  command.annotation = { progress: command.annotation.progress, ...(monitor === undefined ? {} : { monitor }) }
  command.monitor = monitor?.kind === 'snippet' ? monitor.snippet : undefined
  command.monitorSince = at
  command.nextRunAt = 0
  if (monitor?.kind === 'snippet') {
    rejudge(command, true, at)
  } else {
    clearReadings(command)
  }
}

/**
 * Applies a correction to the running command it names, once its call may run,
 * and says what became of it.
 */
async function correct($: EngineInterface, correction: Correction): Promise<string> {
  const { taskId } = correction
  const command = runningTask(taskId)
  if (command === undefined) {
    return `eta: no running command has task id ${taskId}; nothing changed. The task id is the one the background launch result gave.`
  }
  const changes: string[] = []
  const kinds: CorrectionKind[] = []
  if (correction.progress !== undefined) {
    command.annotation = { ...command.annotation, progress: correction.progress }
    rejudge(command, false, await $.clock.now())
    changes.push(correction.progress.kind === 'indefinite' ? 'no end' : 'a new estimate')
    kinds.push('estimate changed')
  }
  const why = unmeasurable(command.annotation.progress)
  if (why !== undefined && command.monitor !== undefined) {
    replaceMonitor(command, undefined, await $.clock.now())
    changes.push('no monitor')
  }
  let dropped = correction.dropped
  let printed: string[] = []
  if (correction.monitor?.kind === 'none') {
    replaceMonitor(command, correction.monitor, await $.clock.now())
    changes.push('no monitor')
  } else if (correction.monitor !== undefined && why !== undefined) {
    dropped = why
  } else if (correction.monitor !== undefined && command.output === undefined) {
    dropped = 'the command does not run in the background'
  } else if (correction.monitor !== undefined) {
    // the record keeps the check the monitor got at launch
    const check = correction.check ?? { result: 'dropped', reason: 'it was not checked', ms: 0 }
    if (check.result === 'passed') {
      kinds.push(command.monitor === undefined ? 'monitor added' : 'monitor replaced')
      replaceMonitor(command, correction.monitor, await $.clock.now())
      changes.push('a new monitor')
      printed = await firstRun($, command, correction.monitor.snippet)
    } else {
      dropped = check.reason
    }
  }
  command.corrections = { count: command.corrections.count + 1, kinds: [...new Set([...command.corrections.kinds, ...kinds])] }
  const done = changes.length === 0 ? 'nothing changed' : `it now has ${changes.join(' and ')}`
  const { shown } = await outputLines($, command)
  const answer = [`eta: task ${taskId}: ${done}.${correction.progressProblem === undefined ? '' : ` The new estimate was not taken (${correction.progressProblem}).`}${dropped === undefined ? '' : ` The new monitor was dropped (${dropped}).`}`, ...printed, ...shown].join('\n')
  const now = await $.clock.now()
  track(command, { t: offsetS(command, now), kind: 'correction', answer })
  await sampleOutput($, command, now)
  logCommand($, command)

  return answer
}

export const register: Register = (on, options) => {
  settings = settingsOf(options)
  configureDisplay(settings.display, settings.showAfterS)
  registerDisplays(on)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await setUp($)
    await loadPaneClosed($)
    // a reload starts the module afresh: the rows drawn go, and the commands kept carry on
    await clearDisplay($, await $.clock.now())
    await restore($)
    debug($, `session start: ${JSON.stringify(settings)}, log ${logPath ?? 'off'}, sandbox ${isSandboxed ? 'on' : 'off'}`)

    return started
  })

  // a resume, a /clear or a branch binds another conversation, and no session.start follows it; a rewind keeps
  // the conversation but takes back its last rows, read before it so the calls in them are known
  on('session.load', async ($, e, next) => {
    const isRewind = e.id !== undefined && e.messages !== undefined
    const rows = isRewind ? await $.session.messages({ id: e.id }).catch(() => undefined) : undefined
    if (isRewind && !Array.isArray(rows)) {
      debug($, `rewind not followed: the conversation could not be read${rows === undefined ? '' : ` (${rows.deny})`}`)
    }
    const loaded = await next(e)
    if (loaded.id !== undefined) {
      await bindSession($, false).catch(error => debug($, `session not followed: ${String(error)}`))
    }
    if (loaded.id !== undefined && Array.isArray(rows) && e.messages !== undefined) {
      await takeBack($, takenBack(rows, e.messages)).catch(error => debug($, `rewind not followed: ${String(error)}`))
    }

    return loaded
  }).catch(($, e, next) => next(e))

  // the built-in policy mod skips a user mod's system prompt hooks, so the guidance rides the Bash tool's
  // description, which subagents get too
  on('tool.describe', { tool: 'Bash' }, async ($, e, next) => {
    const described = await next(e)

    return { ...described, description: `${described.description}\n\n${guidance(settings)}` }
  })

  // a result Claude sees anyway carries the notes kept for its loop; a web fetch or search is left
  // alone, as a hook on it would stop Claude Code moving it to the background
  on('tool.call', { tool: /^(?!(?:WebFetch|WebSearch)$)/ }, async ($, e, next) => {
    if (e.tool !== 'Bash' || next.origin.plugin !== 'engine') {
      const answer = await next(e)
      if (e.tool === 'TaskStop' && answer.deny === undefined && answer.isError !== true) {
        await stopTask($, e.task_id ?? e.shell_id)
      }

      return next.origin.plugin === 'engine' ? withNotes($, answer, e.agentId) : answer
    }
    const id = e.tool_use_id
    const isBackground = e.run_in_background === true
    const [verdict, cwd] = await Promise.all([judge(e.command, isBackground, snippet => checkSyntax($, snippet), settings, e.timeout), $.session.cwd().catch(() => '')])
    debug($, `call ${id}${e.agentId === undefined ? '' : ` in ${e.agentId}`}: ${verdict.kind}`)
    if (verdict.kind === 'refuse') {
      log($, { kind: 'refusal', v: LOG_VERSION, id, session, ...(e.agentId === undefined ? {} : { agentId: e.agentId }), at: new Date(await $.clock.now()).toISOString(), codes: verdict.codes as RefusalCode[] })
      return { deny: verdict.reason }
    }
    if (verdict.kind === 'untracked') {
      return withNotes($, await next(e), e.agentId)
    }
    if (verdict.kind === 'update') {
      const correction: Correction = { ...verdict }
      const target = runningTask(verdict.taskId)
      const isMeasurable = unmeasurable(verdict.progress ?? target?.annotation.progress) === undefined
      if (verdict.monitor?.kind === 'snippet' && target?.output !== undefined && isMeasurable) {
        correction.check = await checkMonitor($, verdict.monitor.snippet, { id, command: e.command, ...(e.agentId === undefined ? {} : { agentId: e.agentId }) })
      }
      corrections.set(id, correction)
      const answer = await next(e)
      const answered = corrections.get(id)?.answer
      corrections.delete(id)

      return withNotes($, answer, e.agentId, answered === undefined ? [] : [answered])
    }
    const command = newCommand({ id, annotation: verdict.annotation, title: e.description?.trim() || null, commandHash: await commandHash(e.command), cwd, agentId: e.agentId })
    command.session = session
    if (logPath !== undefined) {
      command.timeline = newTimeline()
      command.logPath = logPath
      if (e.agentId === undefined) {
        command.model = await $.session.model().catch(() => undefined)
      } else {
        command.agentType = (await $.agent.list().catch(() => [])).find(agent => agent.id === e.agentId)?.type
      }
    }
    if (verdict.dropped !== undefined) {
      command.dropped = verdict.dropped
      command.check = { result: 'dropped', reason: verdict.dropped, ms: 0 }
    }
    commands.set(id, command)
    const monitor = verdict.annotation.monitor
    if (monitor?.kind === 'snippet' && command.dropped === undefined) {
      command.check = await checkMonitor($, monitor.snippet, { id, command: e.command, ...(e.agentId === undefined ? {} : { agentId: e.agentId }) })
      debug($, `check ${id}: ${command.check.result}${command.check.by === undefined ? '' : ` by ${command.check.by}`} in ${command.check.ms}ms${command.check.reason === undefined ? '' : `: ${command.check.reason}`}`)
      if (command.check.result !== 'passed') {
        command.dropped = command.check.reason
      }
    }
    if (command.check !== undefined) {
      track(command, { t: 0, kind: 'check', ...command.check })
    }
    let answer: ToolCallResult
    try {
      answer = await next(e)
    } catch (error) {
      commands.delete(id)
      throw error
    }

    return settleCall($, command, answer, e.agentId, isBackground)
  })

  // runs once the call is allowed, after any permission prompt, so waiting on the person is not counted
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    if (next.origin.plugin === 'eta' && checks.has(e.command)) {
      return { result: { stdout: '', stderr: '', interrupted: false } }
    }
    const id = e.tool_use_id
    const correction = corrections.get(id)
    if (correction !== undefined) {
      correction.answer = await correct($, correction)
      debug($, `correction ${id}: ${correction.answer}`)
      return next(e)
    }
    const command = commands.get(id)
    if (command !== undefined) {
      const monitor = command.annotation.monitor
      if (monitor?.kind === 'snippet' && command.check?.result === 'passed') {
        command.monitor = monitor.snippet
      }
      command.startedAt = await $.clock.now()
      command.monitorSince = command.startedAt
      ensureTimer($)
    }

    return next(e)
  })

  // the notice of a background command's end carries its duration line; any prompt carries the main loop's notes
  on('prompt.submit', async ($, e, next) => {
    const lines: string[] = []
    if (e.origin.kind === 'task-notification') {
      const notice = noticeOf(e.text)
      const command = [...commands.values()].find(one => one.id === notice.toolUseId || (one.taskId !== undefined && one.taskId === notice.taskId))
      if (command?.output !== undefined) {
        const now = await $.clock.now()
        await checkEnd($, command, now)
        const exitCode = notice.exitCode ?? null
        finish($, command, notice.isStopped ? { endedAt: now, exitCode, status: 'stopped', by: 'notice' } : { endedAt: now, exitCode, status: exitCode === null ? 'ended' : exitCode === 0 ? 'done' : 'failed' }, now)
      }
      const id = command?.id ?? notice.toolUseId
      const ended = id === undefined ? undefined : endLines.get(id)
      if (ended !== undefined && id !== undefined) {
        endLines.delete(id)
        // a notice that comes in another conversation than the command's gets no line
        const isOwn = ended.session === undefined || ended.session === session
        lines.push(...(isDurationLineOn && isOwn ? [ended.line] : []))
        debug($, `notice ${id}: ${ended.line}${isOwn ? '' : ', not told in another conversation'}`)
      }
    }
    lines.push(...(await takeNotes($, undefined)))

    return lines.length === 0 ? next(e) : next({ ...e, context: [...(e.context ?? []), ...lines] })
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      isTurnRunning = true
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      isTurnRunning = false
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await writes

    return next(e)
  })
}
