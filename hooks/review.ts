import type { CommandRecord, LogEntry, RefusalRecord, SessionRecord } from './log'
import { parseReading } from './reading'
import type { TimelineEvent } from './timeline'
import { clock } from './timing'

/**
 * A tool call Claude made, as a transcript has it; `agent` is the subagent
 * that made it.
 */
export type Call = { id: string; at: number; tool: string; input: Record<string, unknown>; agent?: string }

/**
 * One thing that happened in a session, for the timeline: who it came from, and
 * its text; `isCapped` for a result, which is cut short unless asked for whole,
 * and `context` for context Claude Code attached, named by its kind, which is
 * shown as its size unless asked for whole.
 */
export type Item = { at: number; source: string; text: string; agent?: string; isCapped?: boolean; context?: string }

/**
 * What a review reads from a session's transcripts: everything in time order as
 * items, Claude's calls, their results, the eta notes that rode on them, the
 * plugin's own prompts, and the subagents with their type and model.
 */
export type Transcript = {
  items: Item[]
  calls: Call[]
  results: Map<string, string>
  notes: Map<string, string[]>
  wakes: { at: number; text: string }[]
  agents: Map<string, { type?: string; model?: string }>
  cwd?: string
  model?: string
}

export type ReviewOptions = { isSummaryOnly?: boolean; isFull?: boolean; longS?: number }

const WIDTH = 160
const SKETCH_POINTS = 5
const UNTITLED = 'Shell command'
const RESULT_LINES = 40
const RESULT_CHARS = 3_000
const SOURCE_WIDTH = 8
// where a prompt that comes from these is the person's
const PERSON = new Set(['human', 'composer', 'sdk', 'bridge', 'slack-ping'])
const PERSON_SOURCES = new Set(['typed', 'sdk'])
// words in a person's message that are about the plugin
const ABOUT_PLUGIN = /\b(monitor\w*|progress|bar|eta|stuck|frozen|freez\w*)\b/i
// flags from the most serious, by how they start
const SEVERITY = ['its monitor never read', 'read over its total', 'went back', 'took', 'sat at', 'its monitor first read', 'ended with the bar', 'jumped', 'reached 100%']

function cut(text: string, width = WIDTH): string {
  const line = text.replace(/\s+/g, ' ').trim()

  return [...line].length > width ? `${[...line].slice(0, width - 1).join('')}…` : line
}

function textOf(content: unknown): string {
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => (typeof part === 'object' && part !== null && 'text' in part ? String(part.text) : '')).join('\n') : ''
}

export function emptyTranscript(): Transcript {
  return { items: [], calls: [], results: new Map(), notes: new Map(), wakes: [], agents: new Map() }
}

function inputText(tool: string, input: Record<string, unknown>): string {
  if (tool === 'Bash') {
    return `Bash${input['run_in_background'] === true ? ' (background)' : ''}: ${String(input['description'] ?? '')}\n${String(input['command'] ?? '')}`
  }

  return `${tool}: ${JSON.stringify(input, null, 1).replace(/\n\s*/g, ' ')}`
}

/**
 * Reads a transcript's lines into `into`, thinking left out; a line that is not
 * JSON, or is Claude Code's own bookkeeping, is skipped.
 *
 * :param agent: the subagent whose transcript it is, with its type and model
 */
export function readTranscript(text: string, into = emptyTranscript(), agent?: { id: string; type?: string; model?: string }): Transcript {
  const label = agent === undefined ? {} : { agent: agent.id }
  if (agent !== undefined) {
    into.agents.set(agent.id, { ...(agent.type === undefined ? {} : { type: agent.type }), ...(agent.model === undefined ? {} : { model: agent.model }) })
  }
  let at = Number.NaN
  for (const line of text.split('\n')) {
    let row: Record<string, any>
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    at = Number.isNaN(Date.parse(row['timestamp'] ?? '')) ? at : Date.parse(row['timestamp'])
    const content = row['message']?.content
    const item = (source: string, body: string, isCapped = false) => into.items.push({ at, source, text: body, ...label, ...(isCapped ? { isCapped } : {}) })
    if (agent === undefined && typeof row['cwd'] === 'string') {
      into.cwd ??= row['cwd']
    }
    if (row['type'] === 'assistant' && Array.isArray(content)) {
      if (agent === undefined && typeof row['message']?.model === 'string') {
        into.model ??= row['message'].model
      }
      for (const block of content) {
        if (block?.type === 'text' && String(block.text).trim() !== '') {
          item('Claude', String(block.text))
        } else if (block?.type === 'tool_use') {
          into.calls.push({ id: block.id, at, tool: block.name, input: block.input ?? {}, ...label })
          item('tool', inputText(block.name, block.input ?? {}))
        }
      }
    } else if (row['type'] === 'user') {
      const isPerson = PERSON.has(row['origin']?.kind) || PERSON_SOURCES.has(row['promptSource'])
      if (typeof content === 'string') {
        const isPlugin = row['origin']?.kind === 'plugin' || content.startsWith('The eta plugin sent a message')
        if (isPlugin) {
          into.wakes.push({ at, text: content })
        }
        item(agent !== undefined && !isPlugin ? 'prompt' : isPerson ? 'person' : isPlugin ? 'eta→' : 'system', content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_result') {
            into.results.set(block.tool_use_id, textOf(block.content))
            item('result', textOf(block.content), true)
          } else if (block?.type === 'text') {
            item(isPerson ? 'person' : 'system', String(block.text))
          }
        }
      }
    } else if (row['type'] === 'attachment' && row['attachment']?.type === 'hook_additional_context') {
      const id = String(row['attachment'].toolUseID ?? '').replace(/-context$/, '')
      const lines = (row['attachment'].content ?? []).map(String)
      into.notes.set(id, [...(into.notes.get(id) ?? []), ...lines.filter((one: string) => one.startsWith('eta:'))])
      item('context', lines.join('\n'))
    } else if (row['type'] === 'attachment' && row['attachment'] !== undefined) {
      const body = textOf(row['attachment'].text ?? row['attachment'].content)
      if (body.trim() !== '') {
        into.items.push({ at, source: 'system', text: body, context: String(row['attachment'].type), ...label })
      }
    } else if (row['type'] === 'system' && typeof row['subtype'] === 'string') {
      item('system', `${row['subtype']}${typeof row['content'] === 'string' ? `: ${row['content']}` : ''}`, true)
    }
  }

  return into
}

/**
 * Whether a call is a Bash call that starts with the plugin's annotation.
 */
function isAnnotated(call: Call): boolean {
  return call.tool === 'Bash' && /^\s*#\s*eta\b/.test(String(call.input['command'] ?? ''))
}

function isRefusal(result: string | undefined): boolean {
  return (result ?? '').trimStart().startsWith('Not run (eta annotation)')
}

/**
 * A call as one short line: the tool, and a Bash call's description or first
 * line that is not a comment.
 */
function callText(call: Call): string {
  if (call.tool !== 'Bash') {
    return call.tool
  }
  const command = String(call.input['command'] ?? '')
  const first = command.split('\n').find(line => !line.trim().startsWith('#')) ?? command.split('\n')[0] ?? ''

  return `Bash "${cut(String(call.input['description'] ?? first), 60)}"${command.trim().startsWith('# eta update') ? ' (a correction)' : ''}`
}

/**
 * The annotation lines of a Bash call, as Claude wrote them.
 */
function annotationOf(call: Call | undefined, record: CommandRecord | undefined): string[] {
  const command = String(call?.input['command'] ?? '')
  const lines = command.split('\n').filter(line => /^#\s*(eta|monitor)\b|^#\s{2,}/.test(line.trim()))
  if (lines.length > 0 || record === undefined) {
    return lines.map(line => cut(line.trim()))
  }
  const eta = record.progress.kind === 'estimate' ? `${record.progress.estimateS}s` : record.progress.kind === 'none' ? undefined : `indefinite, ${record.progress.reason}`
  const monitor = record.monitor === null ? [] : [record.monitor.kind === 'none' ? `# monitor: none, ${record.monitor.reason}` : `# monitor: ${record.monitor.snippet}`]

  return [eta === undefined ? '(no estimate)' : `# eta: ${eta}`, ...monitor].map(line => cut(line))
}

function readingsOf(record: CommandRecord): { t: number; fraction: number }[] {
  return (record.timeline?.events ?? []).flatMap(event => (event.kind === 'reading' && event.fraction !== undefined ? [{ t: event.t, fraction: event.fraction }] : []))
}

function percent(fraction: number): string {
  return `${Math.round(fraction * 100)}%`
}

function durationOf(record: CommandRecord): number {
  const events = record.timeline?.events ?? []

  return record.durationS ?? events[events.length - 1]?.t ?? 0
}

/**
 * How the bar moved: the fraction last read at a few evenly spaced times.
 */
function sketchOf(record: CommandRecord, durationS: number): string {
  const readings = readingsOf(record)
  if (readings.length === 0) {
    return record.monitor?.kind === 'snippet' ? 'never read' : 'estimate bar only'
  }

  return Array.from({ length: SKETCH_POINTS }, (_, i) => {
    const t = (durationS * i) / (SKETCH_POINTS - 1)
    const read = readings.findLast(one => one.t <= t + 0.5)

    return `${clock(t)} ${read === undefined ? '—' : percent(read.fraction)}`
  }).join(' · ')
}

/**
 * What stands out in a command's run: a monitor that never read, read late or
 * read over its total, a bar that sat still for long, went back, jumped by more
 * than a third, reached its end well before the command did or never came near
 * it, and a run past twice its estimate.
 */
export function flagsOf(record: CommandRecord, durationS: number): string[] {
  const flags: string[] = []
  const readings = readingsOf(record)
  if (record.monitor?.kind === 'snippet' && readings.length === 0) {
    flags.push('its monitor never read')
  }
  const over = (record.timeline?.events ?? []).find(event => {
    const count = event.kind === 'reading' ? parseReading(event.line)?.count : undefined

    return count !== undefined && (count.total <= 0 || count.done > count.total)
  })
  if (over?.kind === 'reading') {
    flags.push(`read over its total at ${clock(over.t)} (${cut(over.line, 40)})`)
  }
  const first = readings[0]
  if (first !== undefined && first.t >= Math.max(60, durationS / 4)) {
    flags.push(`its monitor first read at ${clock(first.t)}`)
  }
  const flat = Math.max(60, durationS / 4)
  // a bar sits still from its first reading on; before it the monitor had not read
  let changed = first
  const flagStill = (until: number) => {
    if (changed !== undefined && until - changed.t >= flat && changed.fraction < 0.999) {
      flags.push(`sat at ${percent(changed.fraction)} for ${clock(until - changed.t)} from ${clock(changed.t)}`)
    }
  }
  for (const [i, read] of readings.entries()) {
    const before = readings[i - 1]
    if (before !== undefined && read.fraction < before.fraction - 0.001) {
      flags.push(`went back from ${percent(before.fraction)} to ${percent(read.fraction)} at ${clock(read.t)}`)
    } else if (before !== undefined && read.fraction - before.fraction > 1 / 3) {
      flags.push(`jumped from ${percent(before.fraction)} to ${percent(read.fraction)} at ${clock(read.t)}`)
    }
    if (read.fraction !== changed?.fraction) {
      flagStill(read.t)
      changed = read
    }
  }
  flagStill(durationS)
  const full = readings.find(one => one.fraction >= 0.999)
  if (full !== undefined && durationS - full.t >= Math.max(30, durationS / 5)) {
    flags.push(`reached 100% at ${clock(full.t)}, ${clock(durationS - full.t)} before the end`)
  }
  const last = readings[readings.length - 1]
  if (record.status === 'done' && last !== undefined && last.fraction < 0.8) {
    flags.push(`ended with the bar at ${percent(last.fraction)}`)
  }
  const estimateS = record.launchEstimate.kind === 'estimate' ? record.launchEstimate.estimateS : 0
  if (estimateS > 0 && durationS > 2 * estimateS) {
    flags.push(`took ${(durationS / estimateS).toFixed(1)}× its estimate`)
  }

  return flags
}

function severityOf(flag: string): number {
  const rank = SEVERITY.findIndex(start => flag.includes(`: ${start}`) || flag.startsWith(start))

  return rank < 0 ? SEVERITY.length : rank
}

function agentLabel(agent: string | undefined, transcript: Transcript | undefined): string {
  const known = agent === undefined ? undefined : transcript?.agents.get(agent)

  return agent === undefined ? '' : `subagent ${known?.type ?? agent}${known?.model === undefined ? '' : ` on ${known.model}`}`
}

/**
 * How a note reached Claude: by waking it, on its next result, or held while
 * another conversation was current and given once its own was again, if ever.
 */
function deliveryOf(event: Extract<TimelineEvent, { kind: 'note' }>, record: CommandRecord, isNext: boolean): string {
  if (event.delivery === 'held') {
    const given = event.deliveredT !== undefined ? `given at ${clock(event.deliveredT)}` : record.status === 'open' ? 'not given yet' : 'never given'

    return `held while another conversation was current, ${given}`
  }

  return event.delivery === 'wake' ? 'woke Claude' : isNext ? 'on the next result' : 'rides on the next result'
}

function noteLine(event: Extract<TimelineEvent, { kind: 'note' }>, record: CommandRecord, at: number, transcript: Transcript | undefined): string {
  const given = at + (event.deliveredT === undefined ? 0 : (event.deliveredT - event.t) * 1000)
  const next = (transcript?.calls ?? []).filter(call => call.at > given && call.agent === record.agentId).slice(0, 2)
  const then = transcript === undefined || (event.delivery === 'held' && event.deliveredT === undefined) ? '' : next.length === 0 ? ' → no call after it' : ` → ${next.map(callText).join(', then ')}`

  return `${clock(event.t)} ${event.note}, ${deliveryOf(event, record, true)}${then}`
}

function storyOf(record: CommandRecord, call: Call | undefined, transcript: Transcript | undefined, sessionAt: number): { lines: string[]; flags: string[] } {
  const startedAt = Date.parse(record.startedAt)
  const events = record.timeline?.events ?? []
  const durationS = durationOf(record)
  const flags = flagsOf(record, durationS)
  const check = events.find(event => event.kind === 'check')
  const end = events.find(event => event.kind === 'end')
  const failed = events.filter(event => event.kind === 'monitor-failed')
  const runs = record.timeline?.monitorRuns
  const estimate = record.launchEstimate.kind === 'estimate' ? record.launchEstimate.estimateS : undefined
  const where = [record.background ? 'background' : 'foreground', ...(events.some(event => event.kind === 'moved') ? ['moved there by its time limit'] : []), agentLabel(record.agentId, transcript) || record.model || ''].filter(one => one !== '')
  const lines = [
    `[${clock((startedAt - sessionAt) / 1000)}] ${record.description ?? UNTITLED} (${where.join(', ')})`,
    ...annotationOf(call, record).map(line => `  ${line}`),
    ...(check?.kind === 'check' ? [`  check: ${check.result}${check.by === undefined ? '' : ` by ${check.by}`} in ${check.ms}ms${check.reason === undefined ? '' : ` (${cut(check.reason, 80)})`}`] : []),
    `  bar: ${sketchOf(record, durationS)}`,
    ...(runs === undefined ? [] : [`  monitor runs: ${runs.count}, median ${runs.medianMs}ms, longest ${runs.maxMs}ms${failed.length === 0 ? '' : `, ${failed.length} stopped or failed`}`]),
    ...events.flatMap(event => (event.kind === 'no-reading' ? [`  no reading ${event.count}× from ${clock(event.t)}: ${cut(event.line, 80)}`] : [])).slice(0, 3),
    ...events.flatMap(event => (event.kind === 'note' ? [`  note ${noteLine(event, record, startedAt + event.t * 1000, transcript)}`] : [])),
    ...events.flatMap(event => (event.kind === 'correction' ? [`  ${clock(event.t)} correction: ${cut(event.answer.split('\n')[0] ?? '', 100)}`] : [])),
    `  ${record.status === 'open' ? 'still open' : record.status}${end?.kind === 'end' && end.by !== undefined ? ` by ${end.by}` : ''}${record.exitCode === null ? '' : ` (exit ${record.exitCode})`}${record.durationS === null ? '' : `, took ${clock(record.durationS)}`}${estimate === undefined ? '' : ` against ${clock(estimate)}`}${estimate === undefined || record.durationS === null ? '' : ` (${record.durationS >= estimate ? '+' : ''}${Math.round((record.durationS / estimate - 1) * 100)}%)`}`,
    ...(record.timeline?.thinned === undefined ? [] : [`  (${record.timeline.thinned} monitor events thinned out of the log)`]),
    ...flags.map(flag => `  ! ${flag}`),
  ]

  return { lines, flags: flags.map(flag => `${record.description ?? UNTITLED}: ${flag}`) }
}

function isNotable(record: CommandRecord, threshold: number): boolean {
  const durationS = durationOf(record)

  return record.monitor?.kind === 'snippet' || durationS > threshold || record.notes.length > 0 || record.corrections.count > 0 || record.status !== 'done' || flagsOf(record, durationS).length > 0
}

function eventText(event: TimelineEvent, record: CommandRecord): string {
  switch (event.kind) {
    case 'check':
      return `monitor check: ${event.result}${event.by === undefined ? '' : ` by ${event.by}`} in ${event.ms}ms${event.reason === undefined ? '' : `: ${event.reason}`}`
    case 'reading':
      return `reading "${event.line}"${event.fraction === undefined ? '' : ` → ${percent(event.fraction)}`}`
    case 'no-reading':
      return `no reading ${event.count}×: "${event.line}"`
    case 'monitor-failed':
      return `monitor run ${event.reason} after ${(event.ms / 1000).toFixed(1)}s`
    case 'note':
      return `note ${event.note}, ${deliveryOf(event, record, false)}:\n${event.text}`
    case 'correction':
      return `correction answered:\n${event.answer}`
    case 'moved':
      return 'moved to the background by its time limit'
    case 'rewound':
      return 'its call was taken back by a rewind; it runs on, and Claude is told nothing more of it'
    case 'end': {
      const estimate = record.progress.kind === 'estimate' ? ` against ${clock(record.progress.estimateS)}` : ''

      return `ended ${event.status}${event.by === undefined ? '' : ` by ${event.by}`}${event.exitCode === null ? '' : ` (exit ${event.exitCode})`}: took ${clock(event.t)}${estimate}`
    }
  }
}

/**
 * The plugin's own events as timeline items: the session's setup, refusals, and
 * each command's start, timeline and output samples.
 */
function logItems(entries: readonly LogEntry[]): Item[] {
  return entries.flatMap((entry): Item[] => {
    if (entry.kind === 'session') {
      return [{ at: Date.parse(entry.at), source: 'eta', text: `session: plugin ${entry.plugin} on Claude Code ${entry.claudeCode ?? '?'}, ${entry.model ?? '?'}, ${entry.mode ?? '?'} mode; ${JSON.stringify(entry.settings)}` }]
    }
    if (entry.kind === 'refusal') {
      return [{ at: Date.parse(entry.at), source: 'eta', text: `refused a call (${entry.codes.join(', ')})`, ...(entry.agentId === undefined ? {} : { agent: entry.agentId }) }]
    }
    const startedAt = Date.parse(entry.startedAt)
    const agent = entry.agentId === undefined ? {} : { agent: entry.agentId }
    const name = `"${entry.description ?? UNTITLED}"`
    const estimate = entry.progress.kind === 'estimate' ? `estimated ${clock(entry.progress.estimateS)}` : entry.progress.kind === 'none' ? 'no estimate' : 'indefinite'
    const events = (entry.timeline?.events ?? []).map((event): Item => ({ at: startedAt + event.t * 1000, source: 'eta', text: `${name} ${eventText(event, entry)}`, ...agent }))
    const samples = (entry.timeline?.outputSamples ?? []).map(sample => ({ at: startedAt + sample.t * 1000, source: 'eta', text: `${name} output so far, first lines:\n${sample.first.join('\n')}\n… last lines:\n${sample.last.join('\n')}`, ...agent }))

    return [{ at: startedAt, source: 'eta', text: `${name} started, ${estimate}${entry.model === undefined ? '' : `, on ${entry.model}`}`, ...agent }, ...events, ...samples]
  })
}

function capped(text: string, isFull: boolean): string {
  const lines = text.split('\n')
  if (isFull || (lines.length <= RESULT_LINES && text.length <= RESULT_CHARS)) {
    return text
  }
  const kept = lines.slice(0, RESULT_LINES).join('\n').slice(0, RESULT_CHARS)
  const keptLines = kept.split('\n').length

  return `${kept}\n… cut: ${lines.length - keptLines} more lines, ${text.length - kept.length} more characters (--full shows them)`
}

/**
 * The whole session in time order, from its transcripts and its log, each line
 * marked with its time and source; a subagent's part indented and labelled.
 */
export function timelineText(entries: readonly LogEntry[], transcript: Transcript | undefined, sessionAt: number, isFull = false): string[] {
  const items = [...(transcript?.items ?? []), ...logItems(entries)].filter(item => !Number.isNaN(item.at))
  items.sort((a, b) => a.at - b.at)

  return items.flatMap(item => {
    const indent = item.agent === undefined ? '' : '  '
    const source = item.agent === undefined ? item.source : `${item.source} [${agentLabel(item.agent, transcript).replace(/^subagent /, '')}]`
    const head = `${indent}[${clock((item.at - sessionAt) / 1000)}] ${source.padEnd(SOURCE_WIDTH)} `
    const text = item.context === undefined ? item.text : isFull ? `${item.context}: ${item.text}` : `${item.context} (${item.text.length} characters; --full shows it)`
    const [first = '', ...rest] = (item.isCapped === true ? capped(text, isFull) : text).split('\n')

    return [`${head}${first}`, ...rest.map(line => `${' '.repeat(head.length)}${line}`)]
  })
}

function sessionLine(record: SessionRecord): string {
  const settings = record.settings

  return `Plugin ${record.plugin} on Claude Code ${record.claudeCode ?? '?'}, ${record.model ?? 'model ?'}, ${record.mode ?? '?'} mode; display ${String(settings['display'])}, monitor needed over ${String(settings['longS'])}s, bars after ${String(settings['showAfterS'])}s, enforcement ${settings['isEnforced'] === false ? 'off' : 'on'}.`
}

/**
 * The session's record, or where its log has none, the record of the session
 * its commands were logged under.
 */
function setupOf(entries: readonly LogEntry[], session: string): SessionRecord | undefined {
  const records = entries.filter((entry): entry is SessionRecord => entry.kind === 'session')

  return records.find(record => record.id === session) ?? records[0]
}

/**
 * When the session started: the earliest of its own record, which a later start
 * of the plugin in it rewrites, its commands and its transcript.
 */
function startOf(entries: readonly LogEntry[], transcript: Transcript | undefined, session: string): number {
  const times = [
    ...entries.flatMap(entry => (entry.kind === 'command' ? [Date.parse(entry.startedAt)] : entry.kind === 'session' && entry.id === session ? [Date.parse(entry.at)] : [])),
    ...(transcript?.items ?? []).map(item => item.at),
  ].filter(at => !Number.isNaN(at))

  return Math.min(...times)
}

/**
 * The review of one session: a summary of each command worth a look (how it was
 * annotated, how its bar moved, what Claude was told and did next, its estimate
 * against its time), what stood out, the refusals and what the person wrote
 * while a monitored command ran; then, unless only the summary is asked for, the
 * whole session in time order. Without a log, what the transcript alone shows.
 */
export function reviewText(session: string, entries: readonly LogEntry[], transcript: Transcript | undefined, options: ReviewOptions = {}): string {
  const setup = setupOf(entries, session)
  const records = entries.filter((entry): entry is CommandRecord => entry.kind === 'command').sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  const refusals = entries.filter((entry): entry is RefusalRecord => entry.kind === 'refusal')
  const calls = new Map((transcript?.calls ?? []).map(call => [call.id, call]))
  const threshold = Number(setup?.settings['longS'] ?? options.longS ?? 120)
  const sessionAt = startOf(entries, transcript, session)
  const lines = [`ETA review of session ${session}`]
  lines.push(setup === undefined ? (records.length === 0 ? 'No eta log for this session; from the transcript alone.' : 'No session record in the log.') : sessionLine(setup))
  if (transcript === undefined) {
    lines.push('No transcript found; what Claude did next is not shown.')
  }
  const flagged: string[] = []
  let quiet = 0
  for (const record of records) {
    if (!isNotable(record, threshold)) {
      quiet++
      continue
    }
    const story = storyOf(record, calls.get(record.id), transcript, sessionAt)
    lines.push('', ...story.lines)
    flagged.push(...story.flags)
  }
  if (records.length === 0 && transcript !== undefined) {
    for (const call of transcript.calls.filter(isAnnotated)) {
      const notes = transcript.notes.get(call.id) ?? []
      lines.push('', `[${clock((call.at - sessionAt) / 1000)}] ${callText(call)} (${call.input['run_in_background'] === true ? 'background' : 'foreground'})`, ...annotationOf(call, undefined).map(line => `  ${line}`), ...notes.map(note => `  note: ${cut(note, 120)}`))
    }
    lines.push('', `Claude was woken by the plugin ${transcript.wakes.length} times.`)
  }
  lines.push('', `${quiet} short command${quiet === 1 ? '' : 's'} with nothing to note.`)
  lines.push('', flagged.length === 0 ? 'Flagged: nothing' : 'Flagged:', ...flagged.sort((a, b) => severityOf(a) - severityOf(b)).map(flag => `- ${flag}`))
  const refused = refusals.length > 0 ? refusals : (transcript?.calls ?? []).filter(call => isRefusal(transcript?.results.get(call.id))).map(call => ({ id: call.id, codes: [] as string[] }))
  lines.push(`Refusals: ${refused.length}`)
  for (const refusal of refused) {
    const call = calls.get(refusal.id)
    lines.push(`- ${refusal.codes.join(', ') || 'refused'}: ${call === undefined ? '(call not in the transcript)' : cut(String(call.input['command'] ?? ''), 100)}`)
  }
  const monitored = records.filter(record => record.monitor?.kind === 'snippet')
  const written = (transcript?.items ?? []).filter(
    item => item.source === 'person' && monitored.some(record => item.at >= Date.parse(record.startedAt) && item.at <= (record.endedAt === null ? Infinity : Date.parse(record.endedAt))),
  )
  lines.push(`The person wrote ${written.length} message${written.length === 1 ? '' : 's'} while a monitored command ran${written.length === 0 ? '.' : ':'}`)
  for (const item of written) {
    lines.push(`- [${clock((item.at - sessionAt) / 1000)}]${ABOUT_PLUGIN.test(item.text) ? ' ! about the plugin:' : ''} ${cut(item.text, 120)}`)
  }
  if (options.isSummaryOnly !== true) {
    lines.push('', 'Timeline', ...timelineText(entries, transcript, sessionAt, options.isFull === true))
  }

  return lines.join('\n')
}

/**
 * A session in one line, for a review of many, and what stood out in it with
 * the session's id.
 */
export function sessionDigest(session: string, entries: readonly LogEntry[], transcript: Transcript | undefined, isTest = false): { at: number; line: string; flags: string[]; isUsed: boolean } {
  const setup = setupOf(entries, session)
  const records = entries.filter((entry): entry is CommandRecord => entry.kind === 'command')
  const threshold = Number(setup?.settings['longS'] ?? 120)
  const at = startOf(entries, transcript, session)
  const annotated = (transcript?.calls ?? []).filter(isAnnotated)
  const hasLog = records.length > 0 || setup !== undefined
  const isCorrection = (call: Call) => /^\s*#\s*eta\s+update\b/.test(String(call.input['command'] ?? ''))
  const long = hasLog ? records.filter(record => isNotable(record, threshold)).length : annotated.filter(call => !isCorrection(call) && /^\s*#\s*monitor:/m.test(String(call.input['command'] ?? ''))).length
  const notes = hasLog ? records.reduce((sum, record) => sum + record.notes.length, 0) : [...(transcript?.notes.values() ?? [])].flat().length
  const corrections = hasLog ? records.reduce((sum, record) => sum + record.corrections.count, 0) : annotated.filter(isCorrection).length
  const refusals = hasLog ? entries.filter(entry => entry.kind === 'refusal').length : (transcript?.calls ?? []).filter(call => isRefusal(transcript?.results.get(call.id))).length
  const flags = records.flatMap(record => flagsOf(record, durationOf(record)).map(flag => `${session} ${record.description ?? UNTITLED}: ${flag}`))
  const model = setup?.model ?? transcript?.model ?? '?'
  const folder = transcript?.cwd ?? records[0]?.cwd ?? '?'
  const when = Number.isFinite(at) ? new Date(at).toISOString().slice(0, 16).replace('T', ' ') : '?'

  return {
    at,
    // a log with only the session's record is of a session that ran nothing, as when it was resumed away at once
    isUsed: records.length > 0 || refusals > 0 || annotated.length > 0,
    line: `${session}  ${when}  ${cut(folder.replace(/^\/Users\/[^/]+/, '~'), 40)}  ${model}  long ${long} · notes ${notes} · corrections ${corrections} · refusals ${refusals} · flags ${hasLog ? flags.length : '-'}  ${hasLog ? 'log' : 'no log'}${isTest ? '  (test)' : ''}`,
    flags,
  }
}

/**
 * A review of many sessions: one line each, oldest first, then everything they
 * flagged, the most serious first.
 */
export function sessionsText(digests: readonly { at: number; line: string; flags: string[] }[]): string {
  const sorted = [...digests].sort((a, b) => a.at - b.at)
  const flags = sorted.flatMap(digest => digest.flags).sort((a, b) => severityOf(a.slice(a.indexOf(' ') + 1)) - severityOf(b.slice(b.indexOf(' ') + 1)))

  return [`${sorted.length} session${sorted.length === 1 ? '' : 's'} with the plugin:`, ...sorted.map(digest => digest.line), '', flags.length === 0 ? 'Flagged: nothing' : 'Flagged:', ...flags.map(flag => `- ${flag}`)].join('\n')
}
