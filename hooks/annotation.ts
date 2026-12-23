// the default estimate above which a command needs a monitor
export const LONG_THRESHOLD_S = 120

/**
 * A command's estimate in seconds, no end at all, or `none`: a foreground
 * command left without an estimate where the settings let it.
 */
export type Progress = { kind: 'estimate'; estimateS: number } | { kind: 'indefinite'; reason: string } | { kind: 'none' }

export type Monitor = { kind: 'snippet'; snippet: string } | { kind: 'none'; reason: string }

export type Annotation = { progress: Progress; monitor?: Monitor }

/**
 * A command's annotation as read, before any rule is applied. A line that could
 * not be read leaves its problem, worded for the model; `update` is the task a
 * correction names, and `isCommentOnly` says the command holds nothing else.
 */
export type Parsed = {
  progress?: Progress
  progressProblem?: string
  monitor?: Monitor
  monitorProblem?: string
  hasMonitorLine: boolean
  update?: string
  isCommentOnly: boolean
}

/**
 * Why the hook refused a call, as the log counts it.
 */
export type RefusalCode = 'missing-eta' | 'malformed-eta' | 'missing-monitor' | 'not-background' | 'long-timeout'

/**
 * What the hook does with a call: refuse it, run it with a bar (its monitor
 * dropped where it has a problem), run it with none, or apply a correction.
 */
export type Verdict =
  | { kind: 'refuse'; reason: string; codes: RefusalCode[] }
  | { kind: 'run'; annotation: Annotation; dropped?: string }
  | { kind: 'untracked' }
  | { kind: 'update'; taskId: string; progress?: Progress; progressProblem?: string; monitor?: Monitor; dropped?: string }

export type Rules = { longS: number; isEnforced: boolean; isShortSkipped?: boolean }

/**
 * Checks a monitor snippet's shell syntax.
 *
 * :return: why it fails, or undefined when it passes
 */
export type SyntaxCheck = (snippet: string) => Promise<string | undefined>

const KEY = /^#\s*(eta|monitor)\s*:(.*)$/i
const UPDATE = /^#\s*eta\s+update\s+(\S+)\s*$/i
// a monitor snippet continues over comment lines indented under it
const CONTINUATION = /^#(?: {2,}|\t)/
const REASON_LEAD = /^(?:[,:;]|-+|—)/
const UNIT_S: Record<string, number> = { h: 3600, m: 60, s: 1 }
const DURATION_BODY = String.raw`(?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+|\d+(?:\.\d+)?`
const DURATION = new RegExp(String.raw`^(?:${DURATION_BODY})$`, 'i')
const DURATION_PART = /(\d+(?:\.\d+)?)\s*([a-z]*)/gi

function seconds(text: string): number | undefined {
  const trimmed = text.trim()
  if (!DURATION.test(trimmed)) {
    return undefined
  }
  let total = 0
  for (const [, amount = '0', unit = ''] of trimmed.matchAll(DURATION_PART)) {
    total += Number(amount) * (UNIT_S[unit.charAt(0).toLowerCase()] ?? 1)
  }

  return total
}

/**
 * The reason after a keyword such as `none` or `indefinite`: `none, <reason>`,
 * with a colon, dash or parentheses taken as well.
 */
function reasonAfter(rest: string): string {
  const text = rest.trim()

  return (text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1) : text.replace(REASON_LEAD, '')).trim()
}

export function parseProgress(text: string): Progress | string {
  const value = text.trim()
  const indefinite = /^indefinite\b(.*)$/i.exec(value)
  if (indefinite !== null) {
    return { kind: 'indefinite', reason: reasonAfter(indefinite[1] ?? '') }
  }
  const estimateS = seconds(value)

  return estimateS === undefined
    ? `"# eta: ${value}" is not an estimate; give the whole command one time, as "# eta: 900s" (its monitor counts its parts), or write "# eta: indefinite, <reason>"`
    : { kind: 'estimate', estimateS }
}

function parseMonitor(first: string, continued: readonly string[]): Monitor | string {
  const head = first.trim()
  const none = /^none\b(.*)$/i.exec(head)
  if (none !== null) {
    return { kind: 'none', reason: reasonAfter(none[1] ?? '') }
  }
  const snippet = [head, ...dedent(continued)].filter(line => line.trim() !== '').join('\n')

  return snippet === '' ? '"# monitor:" is empty' : { kind: 'snippet', snippet }
}

function dedent(lines: readonly string[]): string[] {
  const indent = Math.min(...lines.filter(line => line.trim() !== '').map(line => /^\s*/.exec(line)?.[0].length ?? 0))

  return lines.map(line => line.slice(Number.isFinite(indent) ? indent : 0).trimEnd())
}

/**
 * Reads the annotation from the comment lines at the top of a command. Comment
 * lines there that are not part of it are left alone.
 */
export function parseAnnotation(command: string): Parsed {
  const lines = command.split('\n').map(line => line.replace(/\r$/, '').trimStart())
  const etaLines: string[] = []
  const monitors: { first: string; continued: string[] }[] = []
  let update: string | undefined
  let continuing: { continued: string[] } | undefined

  for (const line of lines) {
    if (line === '') {
      continuing = undefined
      continue
    }
    if (!line.startsWith('#')) {
      break
    }
    const key = KEY.exec(line)
    const named = UPDATE.exec(line)
    if (named !== null && update === undefined && etaLines.length === 0 && monitors.length === 0) {
      update = named[1]
    }
    if (key === null) {
      if (continuing !== undefined && CONTINUATION.test(line)) {
        continuing.continued.push(line.slice(1))
      } else {
        continuing = undefined
      }
      continue
    }
    continuing = undefined
    if ((key[1] ?? '').toLowerCase() === 'eta') {
      etaLines.push(key[2] ?? '')
    } else {
      const monitor = { first: key[2] ?? '', continued: [] as string[] }
      monitors.push(monitor)
      // `none` takes no lines after it
      continuing = /^\s*none\b/i.test(monitor.first) ? undefined : monitor
    }
  }

  const parsed: Parsed = { hasMonitorLine: monitors.length > 0, isCommentOnly: lines.every(line => line === '' || line.startsWith('#')) }
  if (update !== undefined) {
    parsed.update = update
  }
  if (etaLines.length > 1) {
    parsed.progressProblem = 'the command has two "# eta:" lines; keep one'
  } else if (etaLines[0] !== undefined) {
    const progress = parseProgress(etaLines[0])
    if (typeof progress === 'string') {
      parsed.progressProblem = progress
    } else {
      parsed.progress = progress
    }
  }
  if (monitors.length > 1) {
    parsed.monitorProblem = 'the command has two "# monitor:" lines'
  } else if (monitors[0] !== undefined) {
    const monitor = parseMonitor(monitors[0].first, monitors[0].continued)
    if (typeof monitor === 'string') {
      parsed.monitorProblem = monitor
    } else {
      parsed.monitor = monitor
    }
  }

  return parsed
}

/**
 * The whole estimate in seconds; undefined for a command with no end or none given.
 */
export function totalS(progress: Progress): number | undefined {
  return progress.kind === 'estimate' ? progress.estimateS : undefined
}

/**
 * Why a command gets no monitor, as its progress has no whole to be a share of;
 * undefined for one with an estimate.
 */
export function unmeasurable(progress: Progress | undefined): string | undefined {
  if (progress === undefined || progress.kind === 'estimate') {
    return undefined
  }

  return progress.kind === 'none' ? 'the command has no estimate; give it one too' : 'a command with no end has no progress to measure; if it does end, give it an estimate too'
}

/**
 * What to add for a monitor, in one sentence: the line, its contract and the
 * background flag, or `none` where nothing can be measured.
 */
export function monitorAdvice(): string {
  return 'add a "# monitor: <shell snippet>" line whose last printed line holds one figure, n/N or NN%, for how much of the whole command is done ($OUTPUT holds the path of the command\'s output file), and set run_in_background: true; write "# monitor: none, <reason>" only if progress truly cannot be measured'
}

async function snippetProblem(snippet: string, progress: Progress | undefined, checkSyntax: SyntaxCheck): Promise<string | undefined> {
  const reason = unmeasurable(progress)
  if (reason !== undefined) {
    return reason
  }
  const problem = await checkSyntax(snippet)

  return problem === undefined ? undefined : `its shell syntax is wrong: ${problem}`
}

/**
 * Decides what becomes of a Bash call. With enforcement on, a call is refused
 * that has no readable `# eta:` line, is estimated over the long threshold with
 * no `# monitor:` line, does not run in the background though it is estimated
 * over the threshold, has no end or has a monitor snippet, or runs in the
 * foreground with a timeout over the threshold. A problem with the monitor
 * itself, or one given to a command with no end, only drops it, and is named where the call is refused anyway; with
 * enforcement off nothing is refused, and a call with no estimate runs with no
 * bar. Where short commands are skipped, a foreground call with no annotation at
 * all runs as one with no estimate.
 *
 * :param command: the command as the model wrote it
 * :param isBackground: whether the call sets `run_in_background`
 * :param checkSyntax: checks a monitor snippet's shell syntax
 * :param rules: the long threshold, whether the rules are enforced, and whether short commands need no estimate
 * :param timeoutMs: the call's own timeout, where it gives one
 */
export async function judge(command: string, isBackground: boolean, checkSyntax: SyntaxCheck, rules: Rules, timeoutMs?: number): Promise<Verdict> {
  const parsed = parseAnnotation(command)
  const { monitor } = parsed
  const isSkipped = rules.isShortSkipped === true && !isBackground && parsed.progressProblem === undefined && !parsed.hasMonitorLine && parsed.update === undefined
  const progress = parsed.progress ?? (isSkipped ? ({ kind: 'none' } as const) : undefined)
  const dropped = parsed.monitorProblem ?? (monitor?.kind === 'snippet' ? await snippetProblem(monitor.snippet, progress, checkSyntax) : undefined)
  const kept = dropped === undefined ? monitor : undefined
  if (parsed.update !== undefined && parsed.isCommentOnly) {
    return {
      kind: 'update',
      taskId: parsed.update,
      ...(progress === undefined ? {} : { progress }),
      ...(parsed.progressProblem === undefined ? {} : { progressProblem: parsed.progressProblem }),
      ...(kept === undefined ? {} : { monitor: kept }),
      ...(dropped === undefined ? {} : { dropped }),
    }
  }

  const problems: { code: RefusalCode; text: string }[] = []
  if (progress === undefined) {
    problems.push(
      parsed.progressProblem === undefined
        ? {
            code: 'missing-eta',
            text: `start the command with a comment line giving its estimate: "# eta: 20s", or "# eta: indefinite, <reason>" for a server, with run_in_background: true; if the estimate is over ${rules.longS}s, also ${monitorAdvice()}`,
          }
        : { code: 'malformed-eta', text: parsed.progressProblem },
    )
  }
  const total = progress === undefined ? undefined : totalS(progress)
  const isLong = total !== undefined && total > rules.longS
  // its advice asks for the background too
  const isMonitorMissing = isLong && !parsed.hasMonitorLine
  if (isMonitorMissing) {
    problems.push({ code: 'missing-monitor', text: `its estimate of ${total}s is over ${rules.longS}s, so under the eta line ${monitorAdvice()}` })
  }
  const whyBackground = isLong
    ? `estimated over ${rules.longS}s`
    : progress?.kind === 'indefinite'
      ? 'with no end'
      : kept?.kind === 'snippet'
        ? 'with a monitor'
        : undefined
  if (!isBackground && whyBackground !== undefined && !isMonitorMissing) {
    problems.push({ code: 'not-background', text: `a command ${whyBackground} must run in the background: set run_in_background: true` })
  }
  // a call told to run in the background needs no word on its foreground timeout
  if (!isBackground && whyBackground === undefined && timeoutMs !== undefined && timeoutMs > rules.longS * 1000) {
    problems.push({
      code: 'long-timeout',
      text: `a foreground timeout can be at most ${rules.longS * 1000} ms (${rules.longS}s), so that a command still running then moves to the background to be re-estimated; a longer command belongs in the background with a monitor`,
    })
  }
  if (rules.isEnforced && problems.length > 0) {
    const texts = [...problems.map(problem => problem.text), ...(dropped === undefined ? [] : [`the monitor also needs fixing: ${dropped}`])]

    return { kind: 'refuse', reason: refusal(texts), codes: [...new Set(problems.map(problem => problem.code))] }
  }
  if (progress === undefined) {
    return { kind: 'untracked' }
  }
  const why = dropped ?? (kept?.kind === 'snippet' && !isBackground ? 'the command does not run in the background' : undefined)

  return { kind: 'run', annotation: { progress, ...(why === undefined && kept !== undefined ? { monitor: kept } : {}) }, ...(why === undefined ? {} : { dropped: why }) }
}

/**
 * The part of a permission refusal worth passing on: the classifier's reason, or
 * the rule's sentence, without the advice that follows it.
 */
export function shortReason(text: string): string {
  const lead = text.split(/\.\s+(?:If you have other tasks|IMPORTANT)/)[0] ?? text
  const reason = /Reason:\s*(.+)$/s.exec(lead)?.[1] ?? lead

  return reason.replace(/\s+/g, ' ').trim().replace(/\.$/, '')
}

/**
 * The one-line refusal the model reads in place of the command's result.
 */
export function refusal(problems: readonly string[]): string {
  const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`

  return `Not run (eta annotation): ${problems.map(sentence).join(' ')}`.replace(/\s+/g, ' ')
}
