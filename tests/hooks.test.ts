import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'

import type { Annotation } from '../hooks/annotation'
import { type Running, newCommand } from '../hooks/command'

const DATA = '/data'
const TASKS = '/private/tmp/claude-501/p/s/tasks'
const START = Date.parse('2026-12-17T10:00:00.000Z')
const LOG = `${DATA}/2026-12-17-sess-1.jsonl`
const OK = { stdout: '', stderr: '', interrupted: false }
const SNIPPET = "grep -oE '[0-9]+/[0-9]+' \"$OUTPUT\" | tail -1"
const MONITOR = `# monitor: ${SNIPPET}`

type BashCall = { command: string; run_in_background?: boolean }
type MonitorRun = { argv: readonly string[]; cwd?: string; output?: string; sandbox?: true; at: number }
type CheckCall = { command: string; description?: string; agentId?: string }
type BashInput = { command: string; description?: string; run_in_background?: boolean; agentId?: string }

type World = {
  clock: MockClock
  // every file the plugin can read or write, by path, and those whose reads fail
  files: Map<string, string>
  unreadable: Set<string>
  // the commands that ran, as the tool received them
  ran: string[]
  // each monitor run, as the shell received it, and how many were stopped
  monitors: MonitorRun[]
  closed: { count: number }
  // each check of a monitor made as Claude's own Bash call
  checks: CheckCall[]
  // each prompt the plugin submitted to start a turn
  submitted: string[]
  // the conversation the engine is on, which a load swaps
  session: { transcriptPath: string; scratchpadDir: string }
}

type Options = {
  env?: Record<string, string>
  // the permission mode as the engine's state names it; undefined reads as unreadable
  mode?: string | null
  // the permission verdict on Claude's Bash calls, which an ask the person allows
  verdict?: 'allow' | 'ask' | ((command: string) => 'allow' | 'ask' | 'deny')
  isSandboxed?: boolean | (() => boolean)
  // runs before each read of a file
  onRead?: (path: string, clock: MockClock) => Promise<void> | void
  foreground?: (e: BashCall, clock: MockClock) => Promise<unknown>
  // what a monitor prints, by its run
  monitor?: (run: MonitorRun, clock: MockClock) => Promise<string> | string
  // the permission check's refusal of a monitor, none to pass it
  check?: (call: CheckCall, clock: MockClock) => Promise<string | undefined> | string | undefined
  // how long each read of a monitor's output takes, by its run
  readMs?: number | ((run: MonitorRun) => number)
  // what a background command has printed by the time its launch result comes
  launched?: string
}

/**
 * A file's version, which changes with its text.
 */
function versionOf(text: string): number {
  return [...text].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 1_000_000_007, 1) + 1
}

/**
 * The engine beneath the plugin: files in memory, a mocked clock, a shell whose
 * `bash -n` refuses snippets holding `if then` and whose monitors print what
 * `monitor` says, and a Bash tool that runs a foreground command as `foreground`
 * says and launches a background one as the next task, its output file in the
 * task folder.
 */
function beneath(on: On, options: Options = {}): World {
  const files = new Map<string, string>()
  const unreadable = new Set<string>()
  const mtimes = new Map<string, number>()
  const ran: string[] = []
  const monitors: MonitorRun[] = []
  const checks: CheckCall[] = []
  const submitted: string[] = []
  const closed = { count: 0 }
  const session = { transcriptPath: '/u/.claude/projects/p/sess-1.jsonl', scratchpadDir: '/scratch' }
  // what each opened monitor prints, taken by its first read, as the engine mints the tokens
  const opened: { run: MonitorRun; left: string[] }[] = []
  const reads = new Map<string, { run: MonitorRun; left: string[] }>()
  let tasks = 0
  mock.env(on, options.env ?? { ETA_DIR: DATA, ETA_LOG: '1' })
  const clock = mock.clock(on, { now: START })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.info', () => ({ value: { ...session } }) as never)
  on('session.load', (_, e) => {
    const id = e.id ?? 'sess-new'
    Object.assign(session, { transcriptPath: `/u/.claude/projects/p/${id}.jsonl`, scratchpadDir: `/scratch/${id}` })

    return { value: { id } } as never
  })
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.version', () => ({ value: { version: '2.1.352' } }) as never)
  on('session.model', () => ({ value: 'claude-opus-5-5' }) as never)
  on('settings.read', () => ({ value: { sandbox: { enabled: typeof options.isSandboxed === 'function' ? options.isSandboxed() : options.isSandboxed === true } } }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  if (options.mode !== null) {
    const mode = options.mode ?? 'auto'
    on('state.get', { plugin: 'engine', key: 'mode' }, () => ({ value: { value: mode, version: 1 } }) as never)
  }
  if (options.verdict !== undefined) {
    const decision = options.verdict
    on('tool.check', { tool: 'Bash' }, (_, e) => {
      const { command } = e.input as { command: string }

      return { decision: typeof decision === 'function' ? decision(command) : decision, reason: `Permission to use Bash with command ${command} has been denied` }
    })
    on('classic.PermissionRequest', () => ({ decision: { behavior: 'allow' } }) as never)
  }
  on('fs.stat', (_, e) => {
    const text = files.get(e.path)

    return text === undefined ? { deny: 'fs.stat failed: ENOENT' } : { value: { kind: 'file', size: text.length, mtimeMs: mtimes.get(e.path) ?? clock.now(), isLink: false, version: versionOf(text) } }
  })
  on('fs.read', async (_, e) => {
    await options.onRead?.(e.path, clock)
    const text = files.get(e.path)

    return text === undefined || unreadable.has(e.path) ? { deny: 'fs.read failed: EIO' } : { value: text.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? text.length)) }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    mtimes.set(e.path, clock.now())

    return { value: { isSet: true, version: 1 } }
  })
  on('fs.rename', (_, e) => {
    files.set(e.to, files.get(e.from) ?? '')
    files.delete(e.from)

    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    files.delete(e.path)

    return { value: undefined } as never
  })
  on('process.run', (_, e) => {
    const isBad = (e.init?.stdin ?? '').includes('if then')

    return { value: { exitCode: isBad ? 2 : 0, stdout: '', stderr: isBad ? "bash: line 1: syntax error near unexpected token `then'\n" : '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.open', async (_, e) => {
    const run: MonitorRun = { argv: e.argv, cwd: e.cwd, output: e.env?.['OUTPUT'], ...(e.sandbox === true ? { sandbox: true } : {}), at: clock.now() }
    monitors.push(run)
    opened.push({ run, left: [(await options.monitor?.(run, clock)) ?? ''] })

    return { value: { token: `c${monitors.length}` } } as never
  })
  on('process.read', async (_, e) => {
    const { readMs } = options
    const held = reads.get(e.token) ?? opened.shift()
    if (held === undefined) {
      return { value: { exit: { code: 0, signal: null } } } as never
    }
    reads.set(e.token, held)
    if (readMs !== undefined) {
      await clock.sleep(typeof readMs === 'number' ? readMs : readMs(held.run))
    }
    const text = held.left.shift()

    return { value: text === undefined ? { exit: { code: 0, signal: null } } : { stream: 'stdout', text } } as never
  })
  on('process.close', () => {
    closed.count++

    return { value: undefined } as never
  })
  on('prompt.submit', (_, e) => {
    if (e.origin.kind === 'plugin') {
      submitted.push(e.text)
    }

    return { text: e.text, context: e.context }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('agent.call', async (_, e) => {
    const command = String(e.input['command'] ?? '')
    const call = { command, description: e.input['description'] as string | undefined, agentId: e.agentId }
    checks.push(call)
    const deny = await options.check?.(call, clock)

    return { value: deny === undefined ? { result: OK, text: '' } : { deny } }
  })
  on('tool.run', { tool: 'Read' }, () => ({ result: 'read' }))
  on('tool.run', { tool: 'Bash' }, async (_, e) => {
    ran.push(e.command)
    if (e.run_in_background !== true) {
      return ((await options.foreground?.(e, clock)) ?? { result: OK }) as never
    }
    tasks++
    const output = `${TASKS}/b${tasks}.output`
    files.set(output, options.launched ?? '')

    return { result: { ...OK, backgroundTaskId: `b${tasks}`, backgroundOutputPath: output } }
  })

  return { clock, files, unreadable, ran, monitors, closed, checks, submitted, session }
}

/**
 * Starts a turn of the main conversation, as Claude does on a prompt, and ends it.
 */
async function turn($: Engine, isRunning: boolean): Promise<void> {
  if (isRunning) {
    await $.turn.start({ text: 'go', turnId: 't1' })
  } else {
    await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  }
}

async function start($: Engine): Promise<void> {
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
}

/**
 * Makes another conversation current. The test kit cannot raise session.load,
 * whose hook binds the conversation as a start of the module does.
 */
async function switchTo($: Engine, session: World['session'], id: string): Promise<void> {
  Object.assign(session, { transcriptPath: `/u/.claude/projects/p/${id}.jsonl`, scratchpadDir: `/scratch/${id}` })
  await start($)
}

type NoteEvent = { t: number; kind: string; note?: string; delivery?: string; deliveredT?: number }

function noteEvents(record: Record<string, unknown> | undefined): NoteEvent[] {
  return ((record?.['timeline'] as { events: NoteEvent[] } | undefined)?.events ?? []).filter(event => event.kind === 'note')
}

function entries(files: Map<string, string>, path = LOG): Record<string, unknown>[] {
  return (files.get(path) ?? '')
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function commands(files: Map<string, string>, path = LOG): Record<string, unknown>[] {
  return entries(files, path).filter(entry => entry['kind'] === 'command')
}

/**
 * A monitor that prints, for each command by its task, the line `lines` holds
 * for it when it runs.
 */
function byTask(lines: Record<string, string>): (run: MonitorRun) => string {
  return run => `${lines[/\/(b\d+)\.output$/.exec(run.output ?? '')?.[1] ?? ''] ?? ''}\n`
}

/**
 * Moves the clock on half a second at a time, so each tick of the timer settles.
 */
async function pass(clock: MockClock, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    await clock.advance(Math.min(500, left))
    await clock.settle()
  }
}

function notice(task: string, toolUseId: string, code = 0): string {
  return `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>Background command "x" completed (exit code ${code})</summary>\n</task-notification>`
}

async function notify($: Engine, task: string, toolUseId: string, code = 0): Promise<readonly string[] | undefined> {
  const entered = await $.prompt.submit({ text: notice(task, toolUseId, code), origin: { kind: 'task-notification' }, wait: false, isMeta: true })

  return 'context' in entered ? entered.context : undefined
}

/**
 * Makes a Bash call, letting the clock fire what a monitor check starts at once.
 */
async function bash($: Engine, clock: MockClock, input: BashInput): Promise<Awaited<ReturnType<Engine['tool']['call']>>> {
  const answer = $.tool.call({ tool: 'Bash', ...input })
  for (let i = 0; i < 3; i++) {
    await clock.settle()
    await clock.advance(0)
  }

  return answer
}

async function read($: Engine, agentId?: string): Promise<readonly string[] | undefined> {
  return (await $.tool.call({ tool: 'Read', file_path: '/repo/a.md', ...(agentId === undefined ? {} : { agentId }) })).context
}

test('a call without an annotation is refused with what to add, and the refusal is logged', async ($, on) => {
  const { ran, files, clock } = beneath(on)
  await start($)

  const answer = await $.tool.call({ tool: 'Bash', command: 'ls -la', description: 'List files' })
  expect(answer.deny).toMatch(/^Not run \(eta annotation\): Start the command with a comment line giving its estimate: "# eta: 20s"/)
  expect(ran).toEqual([])
  await clock.settle()
  expect(entries(files)).toEqual([
    {
      kind: 'session',
      v: 3,
      id: 'sess-1',
      at: '2026-12-17T10:00:00.000Z',
      plugin: '0.6.0',
      claudeCode: '2.1.352',
      model: 'claude-opus-5-5',
      settings: { display: 'statusline', showAfterS: 30, longS: 120, isEnforced: true, isShortSkipped: false, durationLine: true, sandbox: false },
      mode: 'auto',
    },
    { kind: 'refusal', v: 3, id: expect.any(String), session: 'sess-1', at: '2026-12-17T10:00:00.000Z', codes: ['missing-eta'] },
  ])
})

test('an annotated call runs as written and is logged with its estimate and duration, written whole through a temporary file', async ($, on) => {
  const { ran, files, clock } = beneath(on, {
    foreground: async (_, clock) => {
      await clock.sleep(12_500)

      return { result: OK }
    },
  })
  await start($)

  const call = $.tool.call({ tool: 'Bash', command: '# eta: 15s\npytest tests/test_api.py', description: 'Run the topic API tests' })
  await pass(clock, 13_000)
  expect((await call).context).toEqual(['took 13s (estimated 15s)'])
  await clock.settle()
  expect(ran).toEqual(['# eta: 15s\npytest tests/test_api.py'])
  expect(commands(files)).toEqual([
    {
      kind: 'command',
      v: 3,
      id: expect.any(String),
      session: 'sess-1',
      cwd: '/repo',
      description: 'Run the topic API tests',
      commandHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      progress: { kind: 'estimate', estimateS: 15 },
      launchEstimate: { kind: 'estimate', estimateS: 15 },
      monitor: null,
      monitorReading: null,
      monitorCheck: null,
      corrections: { count: 0, kinds: [] },
      notes: [],
      model: 'claude-opus-5-5',
      timeline: { events: [{ t: 12.5, kind: 'end', status: 'done', exitCode: 0 }] },
      background: false,
      startedAt: '2026-12-17T10:00:00.000Z',
      endedAt: '2026-12-17T10:00:12.500Z',
      durationS: 12.5,
      exitCode: 0,
      status: 'done',
    },
  ])
  expect(files.get(LOG)).not.toContain('test_api')
  expect([...files.keys()].filter(path => path.endsWith('.tmp'))).toEqual([])
})

test('logging is off unless ETA_LOG turns it on, and ETA_DURATION_LINE=0 turns the duration line off', async ($, on) => {
  const { files, clock } = beneath(on, {
    env: { ETA_DIR: DATA, ETA_DURATION_LINE: '0' },
    foreground: async (_, clock) => {
      await clock.sleep(20_000)

      return { result: OK }
    },
  })
  await start($)

  const call = $.tool.call({ tool: 'Bash', command: '# eta: 40s\nmake', description: 'Build' })
  await pass(clock, 21_000)
  expect((await call).context).toBeUndefined()
  expect([...files.keys()]).toEqual([])
})

test('with enforcement off nothing is refused, and a call with no estimate runs with no bar', { options: { enforce: false } }, async ($, on) => {
  const { ran, files, clock } = beneath(on)
  await start($)

  expect((await $.tool.call({ tool: 'Bash', command: 'ls -la' })).deny).toBeUndefined()
  expect((await $.tool.call({ tool: 'Bash', command: '# eta: 600s\nmake' })).deny).toBeUndefined()
  await clock.settle()
  expect(ran).toEqual(['ls -la', '# eta: 600s\nmake'])
  expect(commands(files).map(record => record['progress'])).toEqual([{ kind: 'estimate', estimateS: 600 }])
})

test('a foreground command the person interrupts is logged as interrupted, and Claude gets no duration line for it', async ($, on) => {
  const { files, clock } = beneath(on, {
    foreground: async (_, clock) => {
      await clock.sleep(15_000)

      return { result: { ...OK, interrupted: true } }
    },
  })
  await start($)

  const call = $.tool.call({ tool: 'Bash', command: '# eta: 60s\nmake', description: 'Build' })
  await pass(clock, 15_000)
  expect((await call).context).toBeUndefined()
  expect(commands(files)[0]).toMatchObject({ status: 'interrupted', exitCode: null, durationS: 15 })
})

test('the clock starts once the call is allowed, so a wait for approval is not counted', async ($, on) => {
  const { files, clock } = beneath(on)
  on('tool.check', { tool: 'Bash' }, async () => {
    await clock.sleep(30_000)

    return { decision: 'allow' }
  })
  await start($)

  const call = $.tool.call({ tool: 'Bash', command: '# eta: 5s\nmake', description: 'Build' })
  await pass(clock, 30_000)
  await call
  await clock.settle()
  expect(commands(files)[0]).toMatchObject({ startedAt: '2026-12-17T10:00:30.000Z', durationS: 0 })
})

test("in auto mode a monitor is checked once as Claude's own Bash call, against an empty $OUTPUT, before its command starts", async ($, on) => {
  const { files, clock, ran, checks } = beneath(on, {
    check: async (_, clock) => {
      await clock.sleep(1_500)

      return undefined
    },
  })
  await start($)

  const call = $.tool.call({ tool: 'Bash', command: `# eta: 300s\n${MONITOR}\npython -u eval.py`, description: 'Run the eval', run_in_background: true, agentId: 'a1' })
  await pass(clock, 2_000)
  expect((await call).deny).toBeUndefined()
  expect(ran).toHaveLength(1)
  expect(checks).toEqual([
    {
      command: expect.stringMatching(/^OUTPUT='\/scratch\/eta-check-[^']+\.output'\ngrep -oE '\[0-9\]\+\/\[0-9\]\+' "\$OUTPUT" \| tail -1$/),
      description: 'Check the progress monitor',
      agentId: 'a1',
    },
  ])
  expect([...files.keys()].some(path => path.includes('eta-check'))).toBe(false)
  expect(commands(files)[0]).toMatchObject({ agentId: 'a1', monitorCheck: { result: 'passed', by: 'auto mode', ms: 1_500 }, startedAt: '2026-12-17T10:00:01.500Z' })
})

test('a monitor the check refuses is dropped: the command runs, and its launch result says why and how to fix it', async ($, on) => {
  const { files, clock, ran, monitors } = beneath(on, { check: () => 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: Reads a credentials file. If you have other tasks, go on.' })
  await start($)

  const answer = await bash($, clock, { command: '# eta: 300s\n# monitor: cat .env | wc -l\npython -u eval.py', description: 'Run the eval', run_in_background: true })
  expect(answer.deny).toBeUndefined()
  expect(ran).toHaveLength(1)
  expect(answer.context).toEqual([
    'eta: the monitor for task b1 was dropped (refused by the permission check: Reads a credentials file); the command runs without it. To give it one, run a Bash call made only of comments: "# eta update b1" then "# monitor: <snippet>".',
  ])
  await pass(clock, 3_000)
  expect(monitors).toEqual([])
  expect(commands(files)[0]).toMatchObject({ monitorCheck: { result: 'dropped', by: 'auto mode', reason: 'refused by the permission check: Reads a credentials file' } })
})

test('a monitor with bad syntax, or with no readable permission mode, is dropped without a check', async ($, on) => {
  const { clock, checks } = beneath(on, { mode: null })
  await start($)

  const broken = await bash($, clock, { command: '# eta: 300s\n# monitor: if then\nmake', run_in_background: true })
  expect(broken.context?.[0]).toMatch(/^eta: the monitor for task b1 was dropped \(its shell syntax is wrong: syntax error near unexpected token `then'\)/)
  const unread = await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, run_in_background: true })
  expect(unread.context?.[0]).toMatch(/^eta: the monitor for task b2 was dropped \(the permission mode could not be read\)/)
  expect(checks).toEqual([])
})

test('outside auto mode a monitor shown in the prompt for its command passes; one whose command was allowed gets its own call', async ($, on) => {
  const { files, clock, checks } = beneath(on, { mode: 'default', verdict: 'ask' })
  await start($)

  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, run_in_background: true })
  await clock.settle()
  expect(checks).toEqual([])
  expect(commands(files)[0]).toMatchObject({ monitorCheck: { result: 'passed', by: 'prompt' } })
})

test('outside auto mode a monitor whose command ran without a prompt is checked by its own call', async ($, on) => {
  const { files, clock, checks } = beneath(on, { mode: 'bypassPermissions', verdict: 'allow' })
  await start($)

  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, run_in_background: true })
  await clock.settle()
  expect(checks).toHaveLength(1)
  expect(commands(files)[0]).toMatchObject({ monitorCheck: { result: 'passed', by: 'call' } })
})

test('a monitor runs through a shell in the folder the command started from, with $OUTPUT, paced by its last run, and is stopped each time', async ($, on) => {
  let count = 0
  const { clock, monitors, closed } = beneath(on, {
    isSandboxed: true,
    monitor: async (_, clock) => {
      count++
      if (count >= 3) {
        await clock.sleep(1_000)
      }

      return `${count}/50\n`
    },
  })
  await start($)

  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\npython -u eval.py`, description: 'Run the eval', run_in_background: true })
  await pass(clock, 20_000)
  expect(monitors[0]).toEqual({ argv: ['bash', '-c', `${SNIPPET}\nwait`], cwd: '/repo', output: `${TASKS}/b1.output`, sandbox: true, at: START + 500 })
  // quick runs come a second apart; once a run takes 1s the next waits 10s after it
  expect(monitors.map(run => (run.at - START) / 1_000)).toEqual([0.5, 1.5, 2.5, 13.5])
  expect(closed.count).toBe(4)
  expect(await texts($, STATUS)).toEqual(['Run the eval  █░░░░░░░░░  4/50  0:20  4:30 left'])
})

test('a notice before the output file shows the exit still ends the command, with the exit code it gives last', async ($, on) => {
  const { files, clock } = beneath(on)
  await start($)

  await bash($, clock, { command: '# eta: 30s\n# monitor: none, nothing to count\nmake', description: 'Build', run_in_background: true })
  await pass(clock, 15_000)
  const id = String(commands(files)[0]?.['id'])
  expect(await notify($, 'b1', id, 3)).toEqual(['took 15s (estimated 30s)'])
  await clock.settle()
  expect(commands(files)[0]).toMatchObject({ status: 'failed', exitCode: 3, durationS: 15 })
})

test('while Claude is busy, a monitor with no reading after a tenth of its estimate and a long command with no monitor are told once on its next result, with what the output shows', { options: { monitorAfterSeconds: 60 } }, async ($, on) => {
  const { clock, files, submitted } = beneath(on, { monitor: () => 'Traceback (most recent call last):\n' })
  await start($)
  await turn($, true)

  await bash($, clock, { command: `# eta: 900s\n${MONITOR}\nmake`, run_in_background: true })
  await $.tool.call({ tool: 'Bash', command: '# eta: 20s\nsleep 200', run_in_background: true })
  await bash($, clock, { command: '# eta: 20s\n# monitor: none, a blocking call\nsleep 200', run_in_background: true })
  await $.tool.call({ tool: 'Bash', command: '# eta: indefinite, a server\nserve', run_in_background: true })
  files.set(`${TASKS}/b1.output`, '#8 [stage-0 4/9] RUN a\n\n\x1b[1m#9 [stage-0 5/9] RUN b\x1b[0m\r#9 0.4 done\n')
  await pass(clock, 59_000)
  expect(await read($)).toBeUndefined()
  await pass(clock, 2_000)
  expect(await read($, 'a1')).toBeUndefined()
  expect(await read($)).toEqual([
    [
      'eta: task b2 has run past 60s with no monitor.',
      'The output is empty so far.',
      'To show its progress, run a Bash call made only of comments: "# eta update b2" then "# monitor: <snippet>", or "# monitor: none, <reason>".',
    ].join('\n'),
  ])
  // both 20s commands overrun twice their estimate and a minute past it, the one told it has no monitor too
  await pass(clock, 18_000)
  expect(await read($)).toBeUndefined()
  await pass(clock, 1_000)
  expect(await read($)).toEqual(
    ['b2', 'b3'].map(task =>
      [
        `eta: task ${task} has run 1:20 against its estimate of 20s, with no monitor to show its progress.`,
        'The output is empty so far.',
        `Check whether it is stuck. If it is not, give it a new estimate: run a Bash call made only of comments: "# eta update ${task}" then "# eta: <time>", with a "# monitor:" line too if its output can show its progress.`,
      ].join('\n'),
    ),
  )
  await pass(clock, 9_000)
  expect(await read($)).toBeUndefined()
  await pass(clock, 1_000)
  expect(await read($)).toEqual([
    [
      'eta: the monitor for task b1 has given no reading in 1:30; its last printed line must hold one figure, n/N or NN%, for how much of the whole command is done (combine nested counts into one), or be one word while there is nothing to count.',
      "The monitor's last line: Traceback (most recent call last):",
      'The output ends:',
      '  #8 [stage-0 4/9] RUN a',
      '  #9 [stage-0 5/9] RUN b',
      '  #9 0.4 done',
      'If the output shows the command is still starting up, do nothing. Otherwise replace the monitor: run a Bash call made only of comments: "# eta update b1" then a new "# monitor:" line.',
    ].join('\n'),
  ])
  await turn($, false)
  await pass(clock, 10_000)
  expect(await read($)).toBeUndefined()
  expect(submitted).toEqual([])
})

test('an idle Claude is woken once per command until a correction, by a turn of its own, when its monitor gives no reading or it runs long with none', { options: { monitorAfterSeconds: 60 } }, async ($, on) => {
  const { clock, files, submitted } = beneath(on, { monitor: () => 'no match match\n' })
  await start($)

  await bash($, clock, { command: `# eta: 100s\n${MONITOR}\ndocker build .`, run_in_background: true })
  files.set(`${TASKS}/b1.output`, '#9 [stage-0 5/9] RUN step\n')
  // a tenth of 100s is under the minute that is the least wait
  await pass(clock, 59_000)
  expect(submitted).toEqual([])
  await pass(clock, 1_000)
  expect(submitted).toEqual([
    [
      'eta: the monitor for task b1 has given no reading in 1:00; its last printed line must hold one figure, n/N or NN%, for how much of the whole command is done (combine nested counts into one), or be one word while there is nothing to count.',
      "The monitor's last line: no match match",
      'The output ends:',
      '  #9 [stage-0 5/9] RUN step',
      'If the output shows the command is still starting up, do nothing. Otherwise replace the monitor: run a Bash call made only of comments: "# eta update b1" then a new "# monitor:" line. Do nothing else, and do not stop or restart the command.',
    ].join('\n'),
  ])
  // the wake carries the note, so no result carries it again
  expect(await read($)).toBeUndefined()

  // the correction lets Claude be woken again, here by a replacement that reads no better
  await bash($, clock, { command: `# eta update b1\n${MONITOR}` })
  await pass(clock, 61_000)
  expect(submitted).toHaveLength(2)
  expect(submitted[1]).toMatch(/^eta: the monitor for task b1 has given no reading in 1:00/)
  expect(await read($)).toBeUndefined()

  await $.tool.call({ tool: 'Bash', command: '# eta: 20s\nsleep 200', run_in_background: true })
  await $.tool.call({ tool: 'Bash', command: '# eta: 20s\nsleep 200', run_in_background: true, agentId: 'a1' })
  await pass(clock, 61_000)
  expect(submitted).toHaveLength(3)
  expect(submitted[2]).toMatch(/^eta: task b2 has run past 60s with no monitor\.\nThe output is empty so far\.\n.*Do nothing else, and do not stop or restart the command\.$/)
  // a subagent cannot be woken, so its note waits for its next result
  expect((await read($, 'a1'))?.[0]).toMatch(/^eta: task b3 has run past 60s with no monitor/)
})

test('a command whose monitor has given no reading that runs twice its estimate, and a minute past it, is asked for a new estimate once, waking Claude once per command at most', async ($, on) => {
  const { clock, files, submitted } = beneath(on, { monitor: () => 'no match match\n' })
  await start($)

  await $.tool.call({ tool: 'Bash', command: '# eta: 100s\n# monitor: none, one blocking call\n./upload.sh', run_in_background: true })
  files.set(`${TASKS}/b1.output`, 'uploading\n')
  await pass(clock, 199_000)
  expect(submitted).toEqual([])
  await pass(clock, 1_000)
  expect(submitted).toEqual([
    [
      'eta: task b1 has run 3:20 against its estimate of 1:40, with no monitor to show its progress.',
      'The output ends:',
      '  uploading',
      'Check whether it is stuck. If it is not, give it a new estimate: run a Bash call made only of comments: "# eta update b1" then "# eta: <time>", with a "# monitor:" line too if its output can show its progress. Do nothing else.',
    ].join('\n'),
  ])
  await pass(clock, 200_000)
  expect(submitted).toHaveLength(1)
  expect(commands(files)[0]?.['notes']).toEqual(['overrun'])

  // a monitor dropped at launch: twice 30s comes before the 2:00 threshold, and the missing-monitor note never follows
  await turn($, true)
  await bash($, clock, { command: '# eta: 30s\n# monitor: if then\nmake', run_in_background: true })
  await pass(clock, 90_000)
  expect((await read($))?.join('\n')).toMatch(/eta: task b2 has run 1:30 against its estimate of 30s/)
  await pass(clock, 60_000)
  expect(await read($)).toBeUndefined()
  await turn($, false)

  // a command that woke Claude for its monitor does not wake it again when it overruns with none
  await bash($, clock, { command: `# eta: 30s\n${MONITOR}\nmake`, run_in_background: true })
  await pass(clock, 60_000)
  expect(submitted).toHaveLength(2)
  await bash($, clock, { command: '# eta update b3\n# monitor: none, prints nothing useful' })
  await pass(clock, 31_000)
  expect(submitted).toHaveLength(2)
  expect((await read($))?.[0]).toMatch(/^eta: task b3 has run 1:30 against its estimate of 30s/)
})

const REPLACE = 'run a Bash call made only of comments: "# eta update b1" then a new "# monitor:" line'

test('a reading unchanged for half the estimate, and at least a minute, is told once as stuck, waking Claude with a restart allowed', async ($, on) => {
  const { clock, files, submitted } = beneath(on, { monitor: () => '0/2\n' })
  await start($)

  await bash($, clock, { command: `# eta: 600s\n${MONITOR}\n./watch.sh`, description: 'Wait for the merges', run_in_background: true })
  files.set(`${TASKS}/b1.output`, 'PR 1 OPEN\nPR 2 OPEN\n')
  await pass(clock, 300_000)
  expect(submitted).toEqual([])
  await pass(clock, 500)
  expect(submitted).toEqual([
    [
      'eta: the monitor for task b1 has read 0/2 for 5:00 without a change; the command has run 5:01 against its estimate of 10:00.',
      'The output ends:',
      '  PR 1 OPEN',
      '  PR 2 OPEN',
      `Check whether the command is stuck or its monitor cannot see its progress. If it is progressing as expected, do nothing. If the monitor is at fault, replace it: ${REPLACE}. Do nothing else.`,
    ].join('\n'),
  ])
  await pass(clock, 600_000)
  expect(submitted).toHaveLength(1)
  expect(await read($)).toBeUndefined()
  expect(commands(files)[0]?.['notes']).toEqual(['stuck'])
})

test('a stall mid-run is told as stuck once a minute or half the estimate has passed since the reading last changed; a word counts as a reading', async ($, on) => {
  const lines: Record<string, string> = { b1: '100/500', b2: 'collecting' }
  const { clock } = beneath(on, { monitor: byTask(lines) })
  await start($)
  await turn($, true)

  await bash($, clock, { command: `# eta: 200s\n${MONITOR}\nmake`, run_in_background: true })
  await bash($, clock, { command: `# eta: 60s\n${MONITOR}\npytest`, run_in_background: true })
  await pass(clock, 50_000)
  lines['b1'] = '140/500'
  await pass(clock, 10_500)
  expect(await read($)).toEqual([expect.stringMatching(/^eta: the monitor for task b2 has read "collecting" for 1:00 without a change; the command has run 1:01 against its estimate of 1:00\.\n/)])
  // 140/500 was first read at 0:50.5, so the 100s since then end at 2:30.5
  await pass(clock, 89_000)
  expect(await read($)).toBeUndefined()
  await pass(clock, 1_000)
  expect(await read($)).toEqual([expect.stringMatching(/^eta: the monitor for task b1 has read 140\/500 for 1:40 without a change; the command has run 2:31 against its estimate of 3:20\.\n/)])
})

test('a reading that keeps moving is never told as stuck, even past its estimate', async ($, on) => {
  let n = 0
  const { clock, submitted } = beneath(on, { monitor: () => `${++n}/1000\n` })
  await start($)

  await bash($, clock, { command: `# eta: 120s\n${MONITOR}\nmake`, run_in_background: true })
  await pass(clock, 600_000)
  expect(submitted).toEqual([])
  expect(await read($)).toBeUndefined()
})

test('a correction with a new estimate restarts the stuck clock, and Claude may be woken for it again', async ($, on) => {
  const { clock, files, submitted } = beneath(on, { monitor: () => '0/2\n' })
  await start($)

  await bash($, clock, { command: `# eta: 120s\n${MONITOR}\n./watch.sh`, run_in_background: true })
  await pass(clock, 60_500)
  expect(submitted).toEqual([expect.stringMatching(/^eta: the monitor for task b1 has read 0\/2 for 1:00 without a change/)])
  const fixed = await bash($, clock, { command: '# eta update b1\n# eta: 600s' })
  expect(fixed.context?.[0]).toMatch(/^eta: task b1: it now has a new estimate\./)
  await pass(clock, 299_500)
  expect(submitted).toHaveLength(1)
  await pass(clock, 500)
  expect(submitted).toEqual([expect.any(String), expect.stringMatching(/^eta: the monitor for task b1 has read 0\/2 for 5:00 without a change; the command has run 6:01 against its estimate of 10:00\./)])
  expect(commands(files)[0]).toMatchObject({ notes: ['stuck'], corrections: { count: 1, kinds: ['estimate changed'] } })
})

test('a monitor that never gives a reading is told no-reading and never stuck', async ($, on) => {
  const { clock, files, submitted } = beneath(on, { monitor: () => 'no match\n' })
  await start($)

  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, run_in_background: true })
  // twice the estimate would bring the overrun note
  await pass(clock, 590_000)
  expect(submitted).toEqual([expect.stringMatching(/^eta: the monitor for task b1 has given no reading in 1:00/)])
  expect(commands(files)[0]?.['notes']).toEqual(['no-reading'])
})

test('a reading over its total is told at once and left out of the bar, which keeps the last good reading or the estimate', async ($, on) => {
  const lines: Record<string, string> = { b1: '1/2', b2: '120%', b3: '4/0' }
  const { clock, files } = beneath(on, { monitor: byTask(lines) })
  await start($)
  await turn($, true)

  await bash($, clock, { command: `# eta: 1200s\n${MONITOR}\n./watch.sh`, description: 'Wait for the merges', run_in_background: true })
  await bash($, clock, { command: `# eta: 1200s\n${MONITOR}\nmake`, description: 'Build', run_in_background: true })
  await bash($, clock, { command: `# eta: 1200s\n${MONITOR}\nmake`, description: 'Index', run_in_background: true })
  files.set(`${TASKS}/b1.output`, 'PR 1 MERGED\nPR 1 MERGED\nPR 1 MERGED\n')
  await pass(clock, 4_000)
  lines['b1'] = '3/2'
  await pass(clock, 1_000)
  expect(await read($)).toEqual([
    [
      'eta: the monitor for task b2 read 120%, over its total, so the bar leaves it out. A reading says how much of the whole command is done: n/N with n at most N, or NN% up to 100%.',
      'The output is empty so far.',
      `Replace the monitor: ${REPLACE.replace('b1', 'b2')}.`,
    ].join('\n'),
    expect.stringMatching(/^eta: the monitor for task b3 read 4\/0, over its total, so the bar leaves it out\./),
    [
      'eta: the monitor for task b1 read 3/2, over its total, so the bar leaves it out. A reading says how much of the whole command is done: n/N with n at most N, or NN% up to 100%.',
      'The output ends:',
      '  PR 1 MERGED',
      '  PR 1 MERGED',
      '  PR 1 MERGED',
      `Replace the monitor: ${REPLACE}.`,
    ].join('\n'),
  ])
  expect(await texts($, STATUS)).toEqual([
    expect.stringMatching(/^Wait for the merges +█████░░░░░ +1\/2 +0:05/),
    expect.stringMatching(/^Build +░{10} +0:05 +19:55 left$/),
    expect.stringMatching(/^Index +░{10} +0:05 +19:55 left$/),
  ])
  lines['b1'] = '4/2'
  await pass(clock, 6_000)
  expect(await read($)).toBeUndefined()
  const timeline = commands(files)[0]?.['timeline'] as { events: { kind: string; line?: string; fraction?: number }[] }
  expect(timeline.events.filter(event => event.kind === 'reading')).toEqual([
    { t: 0.5, kind: 'reading', line: '1/2', fraction: 0.5 },
    { t: 4.5, kind: 'reading', line: '3/2' },
    { t: 5.5, kind: 'reading', line: '4/2' },
  ])
})

test('a reading that goes back, or whose total changes, is told once and still shown; a percentage or a word between readings changes no total', async ($, on) => {
  const lines: Record<string, string> = { b1: '3/10', b2: '10/100', b3: '60%', b4: '40%' }
  const { clock } = beneath(on, { monitor: byTask(lines) })
  await start($)
  await turn($, true)

  for (const title of ['Index', 'Crawl', 'Train', 'Test']) {
    await bash($, clock, { command: `# eta: 1200s\n${MONITOR}\nmake`, description: title, run_in_background: true })
  }
  await pass(clock, 2_000)
  Object.assign(lines, { b1: '0/500', b2: '20/120', b3: '40%', b4: '50/100' })
  await pass(clock, 1_000)
  expect(await read($)).toEqual([
    [
      'eta: the monitor for task b1 went from 3/10 to 0/500: less of the command reads as done, and its total went from 10 to 500. A reading says how much of the whole command is done, so it should only grow, out of a total that stays the same.',
      'The output is empty so far.',
      `If the command found more work along the way, do nothing. Otherwise replace the monitor: ${REPLACE}.`,
    ].join('\n'),
    expect.stringMatching(/^eta: the monitor for task b2 went from 10\/100 to 20\/120: its total went from 100 to 120\. /),
    expect.stringMatching(/^eta: the monitor for task b3 went from 60% to 40%: less of the command reads as done\. /),
  ])
  Object.assign(lines, { b1: '0/600', b4: 'saving' })
  await pass(clock, 1_000)
  lines['b4'] = '60/100'
  await pass(clock, 1_000)
  lines['b4'] = '70%'
  await pass(clock, 1_000)
  expect(await read($)).toBeUndefined()
  expect(await texts($, STATUS)).toEqual([
    expect.stringMatching(/^Index +░{10} +0\/600 +0:06/),
    expect.stringMatching(/^Crawl +██░{8} +20\/120 +0:06/),
    expect.stringMatching(/^Train +████░{6} +40% +0:06/),
    expect.stringMatching(/^Test +███████░░░ +70% +0:06/),
  ])
})

test('a reading of the whole command done while it runs on is told after a tenth of its estimate, and at least a minute; a correction lets it be told again', async ($, on) => {
  const { clock, files, submitted } = beneath(on, { monitor: () => '2/2\n' })
  await start($)

  await bash($, clock, { command: `# eta: 1200s\n${MONITOR}\n./watch.sh`, run_in_background: true })
  files.set(`${TASKS}/b1.output`, 'both merged\n')
  await pass(clock, 120_000)
  expect(submitted).toEqual([])
  await pass(clock, 500)
  expect(submitted).toEqual([
    [
      'eta: the monitor for task b1 has read 2/2, the whole command done, for 2:00, but the command is still running.',
      'The output ends:',
      '  both merged',
      `Check whether the command is stuck at its end, or its monitor counts something that finishes before the command does. If it is finishing as expected, do nothing. If the monitor is at fault, replace it: ${REPLACE}. Do nothing else.`,
    ].join('\n'),
  ])
  // a reading of the whole is never told as stuck
  await pass(clock, 600_000)
  expect(submitted).toHaveLength(1)
  await bash($, clock, { command: '# eta update b1\n# eta: 1800s' })
  await pass(clock, 180_000)
  expect(submitted).toHaveLength(2)
  expect(submitted[1]).toMatch(/^eta: the monitor for task b1 has read 2\/2, the whole command done, for 3:00, but the command is still running\./)
  expect(commands(files)[0]?.['notes']).toEqual(['broken-reading'])
})

test('in another session, new commands go under its id to its own log file, with its record and the entries the file held, and a running command keeps its own', async ($, on) => {
  const { clock, files, checks, session } = beneath(on)
  const resumed = `${DATA}/2026-12-17-sess-2.jsonl`
  files.set(resumed, `${JSON.stringify({ kind: 'command', v: 3, id: 'toolu_old', session: 'sess-2' })}\n`)
  await start($)

  await bash($, clock, { command: '# eta: 100s\n# monitor: none, a plain wait\nsleep 100', description: 'Before', run_in_background: true })
  await pass(clock, 1_000)
  await switchTo($, session, 'sess-2')
  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, description: 'After', run_in_background: true })
  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  await pass(clock, 1_000)

  expect(checks.map(check => check.command)).toEqual([expect.stringMatching(/^OUTPUT='\/scratch\/sess-2\/eta-check-/)])
  expect(entries(files).map(entry => [entry['kind'], entry['session'] ?? entry['id'], entry['description'], entry['status']])).toEqual([
    ['session', 'sess-1', undefined, undefined],
    ['command', 'sess-1', 'Before', 'done'],
  ])
  expect(entries(files, resumed).map(entry => [entry['kind'], entry['session'] ?? entry['id'], entry['description'], entry['status']])).toEqual([
    ['command', 'sess-2', undefined, undefined],
    ['session', 'sess-2', undefined, undefined],
    ['command', 'sess-2', 'After', 'open'],
  ])
})

test('a note is given only in the conversation its command started in: held, with no wake, while another is current, and given on a result once its own is again', async ($, on) => {
  const { clock, files, submitted, session } = beneath(on, { monitor: () => 'no match\n' })
  await start($)

  await bash($, clock, { command: `# eta: 100s\n${MONITOR}\nmake`, description: 'Build', run_in_background: true })
  await pass(clock, 1_000)
  await switchTo($, session, 'sess-2')
  await pass(clock, 60_000)
  expect(submitted).toEqual([])
  expect(await read($)).toBeUndefined()
  expect(await read($, 'a1')).toBeUndefined()

  await switchTo($, session, 'sess-1')
  expect(submitted).toEqual([])
  expect(await read($)).toEqual([expect.stringMatching(/^eta: the monitor for task b1 has given no reading in 1:00/)])
  expect(await read($)).toBeUndefined()
  await pass(clock, 10_000)
  expect(noteEvents(commands(files)[0])).toEqual([expect.objectContaining({ t: 60, note: 'no-reading', delivery: 'held', deliveredT: 61 })])
})

test('a note given while its conversation was current, then held across a switch, is logged as held; one of a command that ends meanwhile is never given', async ($, on) => {
  const { clock, files, session } = beneath(on, { monitor: () => 'no match\n' })
  await start($)
  await turn($, true)

  await bash($, clock, { command: `# eta: 100s\n${MONITOR}\nmake`, run_in_background: true })
  await pass(clock, 61_000)
  await switchTo($, session, 'sess-2')
  expect(await read($)).toBeUndefined()
  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  await pass(clock, 1_000)
  await switchTo($, session, 'sess-1')
  expect(await read($)).toBeUndefined()
  expect(noteEvents(commands(files)[0])).toEqual([expect.objectContaining({ note: 'no-reading', delivery: 'held' })])
  expect(noteEvents(commands(files)[0])[0]?.deliveredT).toBeUndefined()
})

test("a duration line is given only in the command's own conversation: not for an end or a notice while another is current", async ($, on) => {
  const { clock, files, session } = beneath(on)
  await start($)
  const NONE = '# monitor: none, a plain wait'

  await bash($, clock, { command: `# eta: 30s\n${NONE}\nmake`, run_in_background: true })
  await pass(clock, 1_000)
  await switchTo($, session, 'sess-2')
  await bash($, clock, { command: `# eta: 30s\n${NONE}\nmake`, run_in_background: true })
  await pass(clock, 19_000)
  // the first ends while the second conversation is current, whose own command ends there too
  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  files.set(`${TASKS}/b2.output`, '[exited with code 0]\n')
  await pass(clock, 1_000)
  const [first, second] = commands(files).map(record => String(record['id']))
  expect(await notify($, 'b1', first!)).toBeUndefined()
  // the second's notice comes once its conversation is no longer current
  await switchTo($, session, 'sess-1')
  expect(await notify($, 'b2', second!)).toBeUndefined()

  await bash($, clock, { command: `# eta: 30s\n${NONE}\nmake`, run_in_background: true })
  files.set(`${TASKS}/b3.output`, '[exited with code 0]\n')
  await pass(clock, 1_000)
  expect(await notify($, 'b3', String(commands(files).at(-1)?.['id']))).toEqual(['took 1s (estimated 30s)'])
})

test('an overrun asks for a new estimate: for a monitor with no reading, a new monitor too; a new estimate lets it be told again, and the duration line gives the estimate at launch and the last', async ($, on) => {
  const { clock, files } = beneath(on, { monitor: () => 'no match\n' })
  await start($)
  await turn($, true)

  await bash($, clock, { command: `# eta: 30s\n${MONITOR}\nmake`, run_in_background: true })
  await pass(clock, 89_000)
  expect(await read($)).toEqual([expect.stringMatching(/^eta: the monitor for task b1 has given no reading in 1:00/)])
  await pass(clock, 1_000)
  expect(await read($)).toEqual([
    [
      'eta: task b1 has run 1:30 against its estimate of 30s, and its monitor has given no reading.',
      'The output is empty so far.',
      'Check whether it is stuck. If it is not, give it a new estimate: run a Bash call made only of comments: "# eta update b1" then "# eta: <time>", with a new "# monitor:" line too if its output can show its progress.',
    ].join('\n'),
  ])

  await bash($, clock, { command: '# eta update b1\n# eta: 120s' })
  await pass(clock, 149_000)
  expect(await read($)).toBeUndefined()
  await pass(clock, 1_000)
  expect((await read($))?.[0]).toMatch(/^eta: task b1 has run 4:00 against its estimate of 2:00, and its monitor has given no reading\./)
  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  await pass(clock, 10_000)
  expect(await notify($, 'b1', String(commands(files)[0]?.['id']))).toEqual(['took 4:01 (estimated 30s, then 2:00)'])
})

test('a command with no monitor told it has none still gets the overrun note, and one past both at once gets one note asking for both', async ($, on) => {
  const { clock, files } = beneath(on)
  // what a copy of the module before a reload kept: a command 3:20 in, with no monitor and no note yet
  const annotation: Annotation = { progress: { kind: 'estimate', estimateS: 60 } }
  const kept = newCommand({ id: 'toolu_1', annotation, title: 'Upload', commandHash: 'h', cwd: '/repo' })
  Object.assign(kept, { startedAt: START - 199_500, output: `${TASKS}/b1.output`, taskId: 'b1', session: 'sess-1' })
  const seeded: Running = { commands: [{ ...kept, notes: [], told: [] }], notes: [], endLines: [['toolu_0', 'took 5:00 (estimated 1:00)']], isTurnRunning: true }
  on('state.get', { plugin: 'eta', key: 'running' }, () => ({ value: { value: seeded, version: 1 } }) as never)
  files.set(`${TASKS}/b1.output`, 'uploading\n')
  await start($)

  await pass(clock, 500)
  expect(await read($)).toEqual([
    [
      'eta: task b1 has run 3:20 against its estimate of 1:00, with no monitor to show its progress.',
      'The output ends:',
      '  uploading',
      'Check whether it is stuck. If it is not, give it a new estimate: run a Bash call made only of comments: "# eta update b1" then "# eta: <time>", with "# monitor: <snippet>" if its output can show its progress, or "# monitor: none, <reason>" if it cannot.',
    ].join('\n'),
  ])
  await pass(clock, 60_000)
  expect(await read($)).toBeUndefined()
  // a duration line kept bare by a copy of the module from before lines kept their conversation is still given
  expect(await notify($, 'b0', 'toolu_0')).toEqual(['took 5:00 (estimated 1:00)'])
})

test('a monitor that prints one word while there is nothing to count is working: the row keeps its estimate bar until a count takes over', async ($, on) => {
  let count = 0
  const { clock, submitted } = beneath(on, { monitor: () => (++count <= 80 ? 'collect\n' : '40%\n') })
  await start($)
  await turn($, true)

  await bash($, clock, { command: `# eta: 1200s\n${MONITOR}\npytest -n 4`, description: 'Run the tests', run_in_background: true })
  await pass(clock, 70_000)
  expect(await texts($, STATUS)).toEqual(['Run the tests  ▓░░░░░░░░░  1:10  18:50 left'])
  await pass(clock, 60_000)
  // 40% first read at 1:20 is faster than the 20:00 estimate, whose pace the light fill keeps to
  expect(await texts($, STATUS)).toEqual(['Run the tests  ████░░░░░░  40%  2:10  11:10 left'])
  expect(await read($)).toBeUndefined()
  expect(submitted).toEqual([])
})

test('a monitored command whose output file stays empty is told its output is likely filtered, once its monitor has given no reading', async ($, on) => {
  const { clock, submitted } = beneath(on, { monitor: () => '' })
  await start($)

  const piped = await bash($, clock, { command: `# eta: 900s\n${MONITOR}\ncd /repo && pytest 2>&1 | tail -150`, run_in_background: true })
  expect(piped.context).toBeUndefined()
  await pass(clock, 90_000)
  expect(submitted[0]).toBe(
    [
      "eta: the monitor for task b1 has given no reading in 1:30, and the command's output file is still empty. Its output is likely piped through a filter such as tail or head, or redirected elsewhere, so $OUTPUT shows nothing until it ends.",
      'To fix it, relaunch the command without the filter, or give it a monitor that reads something other than $OUTPUT: run a Bash call made only of comments: "# eta update b1" then a new "# monitor:" line. Do nothing else.',
    ].join('\n'),
  )
})

test('a correction gives a running command a checked monitor, and its answer has what that monitor first printed and the end of the output; an unknown task gets a one-line answer', async ($, on) => {
  const { files, clock, checks, monitors } = beneath(on, { monitor: () => '3/9\n' })
  await start($)

  await $.tool.call({ tool: 'Bash', command: '# eta: 20s\n# monitor: if then\nsleep 200', description: 'Wait', run_in_background: true })
  files.set(`${TASKS}/b1.output`, 'item 3 of 9\n')
  const fixed = await bash($, clock, { command: `# eta update b1\n# eta: 300s\n${MONITOR}` })
  expect(fixed.deny).toBeUndefined()
  expect(fixed.context).toEqual(["eta: task b1: it now has a new estimate and a new monitor.\nThe new monitor's first run printed: 3/9.\nThe output ends:\n  item 3 of 9"])
  expect(checks).toHaveLength(1)
  // the first run came with the answer, the next a second later
  await pass(clock, 1_000)
  expect(monitors).toHaveLength(2)
  expect(commands(files)[0]).toMatchObject({
    corrections: { count: 1, kinds: ['estimate changed', 'monitor added'] },
    monitor: { kind: 'snippet', snippet: SNIPPET },
    progress: { estimateS: 300 },
    launchEstimate: { estimateS: 20 },
    monitorCheck: { result: 'dropped' },
  })
  const replaced = await bash($, clock, { command: `# eta update b1\n# monitor: echo working` })
  expect(replaced.context?.[0]).toMatch(/^eta: task b1: it now has a new monitor\.\nThe new monitor's first run printed: 3\/9\.\n/)
  expect(checks).toHaveLength(2)
  expect(commands(files)[0]).toMatchObject({ corrections: { count: 2, kinds: ['estimate changed', 'monitor added', 'monitor replaced'] }, launchEstimate: { estimateS: 20 } })
  const unknown = await bash($, clock, { command: `# eta update b9\n${MONITOR}` })
  expect(unknown.context).toEqual(['eta: no running command has task id b9; nothing changed. The task id is the one the background launch result gave.'])
})

test("a correction's answer waits for its new monitor's first run 2s at most, and says when there is no output", async ($, on) => {
  const { clock, files } = beneath(on, { monitor: () => '3/9\n', readMs: 5_000 })
  await start($)

  await $.tool.call({ tool: 'Bash', command: '# eta: 300s\n# monitor: none, nothing to count\nmake', run_in_background: true })
  files.delete(`${TASKS}/b1.output`)
  const fixed = $.tool.call({ tool: 'Bash', command: `# eta update b1\n${MONITOR}` })
  await pass(clock, 2_000)
  expect((await fixed).context).toEqual(['eta: task b1: it now has a new monitor.\nThe output file is missing.'])
})

test('a note at launch quotes the output only where there is some already', async ($, on) => {
  const { clock } = beneath(on, { launched: 'Collecting items\n' })
  await start($)

  const launched = await bash($, clock, { command: '# eta: 300s\n# monitor: if then\nmake', run_in_background: true })
  expect(launched.context?.[0]).toMatch(/the command runs without it\. .*\nThe output ends:\n {2}Collecting items$/)
})

test('with logging on, a command keeps a timeline: its check, runs with no reading as one event, the note and how it went, the correction, its readings and its end', async ($, on) => {
  let corrected = false
  let n = 0
  const { files, clock } = beneath(on, { monitor: () => (corrected ? `${++n * 10}/100\n` : 'starting up now\n') })
  await start($)

  await bash($, clock, { command: `# eta: 100s\n${MONITOR}\nmake`, description: 'Build', run_in_background: true })
  await pass(clock, 60_000)
  corrected = true
  files.set(`${TASKS}/b1.output`, 'compiling a\ncompiling b\n')
  await bash($, clock, { command: `# eta update b1\n# monitor: echo 10/100` })
  await pass(clock, 3_000)
  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  await pass(clock, 500)
  const timeline = commands(files)[0]?.['timeline'] as { events: { kind: string; t: number }[]; monitorRuns: { count: number } }
  // the new monitor's first run comes before the correction's answer, which quotes it
  expect(timeline.events.map(event => event.kind)).toEqual(['check', 'no-reading', 'note', 'reading', 'correction', 'reading', 'reading', 'reading', 'end'])
  expect(timeline.events.slice(0, 3)).toMatchObject([
    { t: 0, kind: 'check', result: 'passed', by: 'auto mode' },
    { t: 0.5, kind: 'no-reading', line: 'starting up now', count: 60 },
    { t: 60, kind: 'note', note: 'no-reading', delivery: 'wake' },
  ])
  expect(timeline.events.slice(3)).toMatchObject([
    { kind: 'reading', line: '10/100', fraction: 0.1 },
    { kind: 'correction', answer: expect.stringMatching(/^eta: task b1: it now has a new monitor\.\nThe new monitor's first run printed: 10\/100\./) },
    { kind: 'reading', line: '20/100', fraction: 0.2 },
    { kind: 'reading', line: '30/100', fraction: 0.3 },
    { kind: 'reading', line: '40/100', fraction: 0.4 },
    { kind: 'end', status: 'done', exitCode: 0 },
  ])
  expect(timeline.monitorRuns.count).toBe(64)
  // a command that had trouble keeps its output: when corrected, and at its end
  expect(commands(files)[0]?.['timeline']).toMatchObject({
    outputSamples: [
      { t: 60, first: ['compiling a', 'compiling b'], last: ['compiling a', 'compiling b'] },
      { t: 63.5, first: ['[exited with code 0]'], last: ['[exited with code 0]'] },
    ],
  })
  expect(commands(files)[0]?.['model']).toBe('claude-opus-5-5')
})

test('a foreground command moved by its timeout past its estimate is asked, on that result, for a new estimate and a monitor, once; one moved before its estimate is not', { options: { monitorAfterSeconds: 60 } }, async ($, on) => {
  const moved = (task: string, ms: number) => async (_: BashCall, clock: MockClock) => {
    await clock.sleep(ms)
    files.set(`${TASKS}/${task}.output`, 'step 3 of 9\n')

    return { result: { ...OK, backgroundTaskId: task, backgroundOutputPath: `${TASKS}/${task}.output` } }
  }
  const timings = [moved('b8', 60_000), moved('b9', 30_000)]
  const { files, clock } = beneath(on, { foreground: (e, c) => timings.shift()!(e, c) })
  await start($)
  await turn($, true)

  const late = $.tool.call({ tool: 'Bash', command: '# eta: 20s\nmake', description: 'Build' })
  await clock.advance(60_000)
  expect((await late).context).toEqual([
    [
      'eta: task b8 has run 1:00 against its estimate of 20s, with no monitor to show its progress.',
      'The output ends:',
      '  step 3 of 9',
      'Check whether it is stuck. If it is not, give it a new estimate: run a Bash call made only of comments: "# eta update b8" then "# eta: <time>", with "# monitor: <snippet>" if its output can show its progress, or "# monitor: none, <reason>" if it cannot.',
    ].join('\n'),
  ])
  // past the 60s threshold and twice the estimate, the checks that come later have nothing to add
  await pass(clock, 30_000)
  expect(await read($)).toBeUndefined()
  expect(commands(files)[0]?.['notes']).toEqual(['overrun', 'no-monitor'])

  const early = $.tool.call({ tool: 'Bash', command: '# eta: 50s\nmake' })
  await clock.advance(30_000)
  expect((await early).context).toBeUndefined()
})

test('with logging on, a foreground command moved to the background by its time limit says so in its timeline', async ($, on) => {
  const { files, clock } = beneath(on, { foreground: async () => ({ result: { ...OK, backgroundTaskId: 'b9', backgroundOutputPath: `${TASKS}/b9.output` } }) })
  await start($)

  await bash($, clock, { command: '# eta: 100s\nmake', description: 'Build' })
  expect(commands(files)[0]).toMatchObject({ background: true, timeline: { events: [{ t: 0, kind: 'moved' }] } })
})

test('with logging off nothing is kept or written', async ($, on) => {
  const { files, clock } = beneath(on, { env: {} })
  await start($)

  await bash($, clock, { command: `# eta: 100s\n${MONITOR}\nmake`, run_in_background: true })
  await pass(clock, 5_000)
  expect([...files.keys()].filter(path => !path.startsWith(TASKS))).toEqual([])
})

test('a stopped background command ends at once, by its [killed] line, a TaskStop call or a stopped notice; its monitor stops, and Claude gets no duration line or advice', { options: { monitorAfterSeconds: 60 } }, async ($, on) => {
  const { files, clock, monitors, closed } = beneath(on, { readMs: 25_000 })
  on('tool.run', { tool: 'TaskStop' }, (_, e) => ({ result: { message: `Successfully stopped task: ${String(e.task_id)}`, task_id: String(e.task_id), task_type: 'local_bash' } }) as never)
  await start($)

  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, description: 'Killed', run_in_background: true })
  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, description: 'Stopped by Claude', run_in_background: true })
  await $.tool.call({ tool: 'Bash', command: '# eta: 40s\nsleep 200', description: 'Stopped from the panel', run_in_background: true })
  await pass(clock, 5_000)
  expect(monitors).toHaveLength(2)
  expect(closed.count).toBe(0)

  files.set(`${TASKS}/b1.output`, 'partial\n\n[killed]\n')
  await $.tool.call({ tool: 'TaskStop', task_id: 'b2' })
  const stopped = '<task-notification>\n<task-id>b3</task-id>\n<status>killed</status>\n<summary>Background command "x" was stopped</summary>\n</task-notification>'
  const entered = await $.prompt.submit({ text: stopped, origin: { kind: 'task-notification' }, wait: false, isMeta: true })
  expect('context' in entered ? entered.context : undefined).toBeUndefined()
  await pass(clock, 500)
  expect(closed.count).toBe(2)
  expect(await texts($, STATUS)).toEqual(['Killed', 'Stopped by Claude', 'Stopped from the panel'].map(title => expect.stringMatching(new RegExp(`^${title} +0:0[56] {2}stopped$`))))
  expect(commands(files).map(record => [record['description'], record['status'], record['exitCode']])).toEqual([
    ['Killed', 'stopped', null],
    ['Stopped by Claude', 'stopped', null],
    ['Stopped from the panel', 'stopped', null],
  ])
  const ends = commands(files).map(record => (record['timeline'] as { events: { kind: string; by?: string }[] }).events.find(event => event.kind === 'end')?.by)
  expect(ends).toEqual(['killed line', 'claude', 'notice'])

  await pass(clock, 70_000)
  expect(monitors).toHaveLength(2)
  expect(await read($)).toBeUndefined()
  expect(await notify($, 'b1', String(commands(files)[0]?.['id']))).toBeUndefined()
  expect(await texts($, STATUS)).toEqual([])
})

test('the background commands running are kept in the session\'s state, which a copy of the module loaded by a reload carries on with', async ($, on) => {
  const { files, clock, monitors, submitted } = beneath(on, { monitor: () => '7/9\n' })
  const kept: Running[] = []
  on('state.set', { plugin: 'eta', key: 'running' }, (_, e) => {
    kept.push(e.value as Running)

    return { value: { version: kept.length } } as never
  })
  // what the copy before the reload kept: a command 40s in, its monitor read, its note given, Claude woken
  const annotation: Annotation = { progress: { kind: 'estimate', estimateS: 90 }, monitor: { kind: 'snippet', snippet: SNIPPET } }
  const before = newCommand({ id: 'toolu_1', annotation, title: 'Build', commandHash: 'h', cwd: '/repo' })
  Object.assign(before, { startedAt: START - 40_000, monitorSince: START - 40_000, output: `${TASKS}/b1.output`, taskId: 'b1', monitor: SNIPPET, hasReading: true, hasEverRead: true, reading: { done: 3, total: 9, at: START - 1_000 }, isWoken: true })
  before.notes.add('no-reading')
  const foreground = newCommand({ id: 'toolu_2', annotation, title: 'Test', commandHash: 'h', cwd: '/repo' })
  foreground.startedAt = START - 5_000
  const seeded: Running = {
    commands: [before, foreground].map(command => ({ ...command, notes: [...command.notes], told: [...command.told] })),
    notes: [],
    endLines: [],
    isTurnRunning: false,
  }
  on('state.get', { plugin: 'eta', key: 'running' }, () => ({ value: { value: seeded, version: 1 } }) as never)
  files.set(`${TASKS}/b1.output`, 'step 3\n')
  await start($)

  await pass(clock, 1_000)
  expect(monitors.map(run => run.output)).toEqual([`${TASKS}/b1.output`])
  expect(await texts($, STATUS)).toEqual(['Build  ████████░░  7/9  0:41  0:20 left'])
  expect(kept.at(-1)?.commands.map(command => [command.id, command.notes, command.isWoken])).toEqual([['toolu_1', ['no-reading'], true]])

  files.set(`${TASKS}/b1.output`, 'step 9\n[exited with code 0]\n')
  await pass(clock, 40_000)
  expect(submitted).toEqual([])
  expect(await read($)).toBeUndefined()
  expect(await notify($, 'b1', 'toolu_1')).toEqual(['took 42s (estimated 1:30)'])
  expect(kept.at(-1)?.commands).toEqual([])
})

const STATUS = {
  plugin: 'eta',
  component: 'StatusLine',
  requestId: 'status',
  surface: 'terminal',
  viewport: { columns: 100, rows: 40, isFullscreen: false },
  props: { text: null, isManaged: false, isWorking: true, maxRows: 5, columns: 100 },
} as const

const BAND = {
  plugin: 'eta',
  component: 'AbovePrompt',
  requestId: 'band',
  surface: 'terminal',
  viewport: { columns: 100, rows: 40, isFullscreen: false },
  props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 19 }, view: {} },
} as const

const PANE = {
  plugin: 'eta',
  component: 'Pane',
  requestId: 'eta',
  surface: 'terminal',
  viewport: { columns: 200, rows: 40, isFullscreen: true },
  props: { title: 'ETA', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

async function texts($: Engine, target: Parameters<Engine['ui']['mount']>[0]): Promise<string[]> {
  const ui = await $.ui.mount(target)
  // a row's text holds its styled runs, which are found as well
  const found = (await ui.findAll({ type: 'Text' })).filter(text => text.props.wrap === 'truncate' || text.text === 'Nothing running').map(text => text.text)
  await ui.unmount()

  return found
}

function panes(on: On): { opened: string[]; closed: string[] } {
  const opened: string[] = []
  const closed: string[] = []
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } } as never
  })
  on('ui.close', (_, e) => {
    closed.push(e.id)

    return { value: undefined } as never
  })

  return { opened, closed }
}

const WAIT = '# eta: 100s\n# monitor: none, nothing to count\nsleep 100'

test('the pane, when chosen, is the only display drawn, wherever Claude Code places it; a finished row stays two seconds', { options: { display: 'pane' } }, async ($, on) => {
  const { files, clock } = beneath(on)
  const { opened } = panes(on)
  await start($)

  await $.tool.call({ tool: 'Bash', command: WAIT, description: 'Wait', run_in_background: true })
  await pass(clock, 2_000)
  expect(opened).toEqual(['eta'])
  expect(await texts($, PANE)).toEqual(['Wait  ░░░░░░░░░░  0:02  1:38 left'])
  expect(await texts($, { ...PANE, viewport: { columns: 100, rows: 40, isFullscreen: false }, props: { ...PANE.props, placement: 'inline' } })).toEqual(['Wait  ░░░░░░░░░░  0:02  1:38 left'])
  expect(await texts($, STATUS)).toEqual([])
  expect(await texts($, BAND)).toEqual([])

  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  await pass(clock, 1_000)
  expect(await texts($, PANE)).toEqual([expect.stringMatching(/^Wait {2}█{10} {2}0:0\d {2}done$/)])
  await pass(clock, 2_000)
  expect(await texts($, PANE)).toEqual(['Nothing running'])
})

test('the band shows only when chosen', { options: { display: 'band' } }, async ($, on) => {
  const { clock } = beneath(on)
  await start($)

  await $.tool.call({ tool: 'Bash', command: WAIT, description: 'Wait', run_in_background: true })
  await pass(clock, 2_000)
  expect(await texts($, BAND)).toEqual(['Wait  ░░░░░░░░░░  0:02  1:38 left'])
  expect(await texts($, STATUS)).toEqual([])
})

test("the status line is the default, and leaves the person's own lines alone where they fill its rows", async ($, on) => {
  const { clock } = beneath(on)
  const { opened } = panes(on)
  await start($)

  await $.tool.call({ tool: 'Bash', command: WAIT, description: 'Wait', run_in_background: true })
  await pass(clock, 2_000)
  expect(opened).toEqual([])
  expect(await texts($, BAND)).toEqual([])
  expect(await texts($, { ...STATUS, props: { ...STATUS.props, text: 'mine', maxRows: 2 } })).toEqual(['Wait  ░░░░░░░░░░  0:02  1:38 left'])
  expect(await texts($, { ...STATUS, props: { ...STATUS.props, text: 'one\ntwo', maxRows: 2 } })).toEqual([])
})

test('the threshold comes from the settings, into the refusals and the guidance', { options: { monitorAfterSeconds: 60 } }, async ($, on) => {
  beneath(on)
  on('tool.describe', (_, e) => ({ description: e.description }))
  await start($)

  expect((await $.tool.call({ tool: 'Bash', command: '# eta: 90s\nmake' })).deny).toMatch(/Its estimate of 90s is over 60s/)
  const described = (await $.tool.describe({ tool: 'Bash', description: 'Bash.', provider: { plugin: 'engine', tier: 'core' } })).description
  expect(described).toMatch(/^Bash\.\n\nETA annotation: start every command/)
  expect(described).toMatch(/A command estimated over 60s, or with no end, must set run_in_background: true\. One estimated over 60s also needs a monitor line/)
  expect(described).toMatch(/if it has a monitor or might run past 60s, such as a test suite or build: run it in the background/)
  expect(described).toMatch(/"# eta update <task id>"/)
  // under Claude Code's own 2-minute default, Claude is told to set the timeout
  expect(described).toMatch(/In the foreground, set the timeout at 60000 ms or less: a command still running then moves to the background, where it can be re-estimated\./)
  expect((await $.tool.call({ tool: 'Bash', command: '# eta: 30s\nmake', timeout: 90_000 })).deny).toMatch(/A foreground timeout can be at most 60000 ms \(60s\)/)
})

test('at the 2-minute default, the guidance asks only to keep the foreground timeout within the threshold', async ($, on) => {
  beneath(on)
  on('tool.describe', (_, e) => ({ description: e.description }))
  await start($)

  const described = (await $.tool.describe({ tool: 'Bash', description: 'Bash.', provider: { plugin: 'engine', tier: 'core' } })).description
  expect(described).toMatch(/In the foreground, keep the timeout at 120000 ms or less: a command still running then moves to the background, where it can be re-estimated\./)
  expect(described).toMatch(/Before each estimate, recall how long this command or similar ones took earlier/)
})

test('the pane closes a few seconds after the last command goes', { options: { display: 'pane' } }, async ($, on) => {
  const { files, clock } = beneath(on)
  const { opened, closed } = panes(on)
  await start($)

  await $.tool.call({ tool: 'Bash', command: WAIT, description: 'Wait', run_in_background: true })
  await pass(clock, 2_000)
  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  await pass(clock, 3_000)
  expect([opened, closed]).toEqual([['eta'], []])
  await pass(clock, 5_000)
  expect(closed).toEqual(['eta'])
})

test('outside auto mode a monitor that a deny rule covers, or whose check fails, is dropped though the prompt shows it', async ($, on) => {
  const { files, clock, checks } = beneath(on, {
    mode: 'default',
    verdict: command => {
      if (command.startsWith('OUTPUT=') && command.includes('broken')) {
        throw new Error('no verdict')
      }

      return command.startsWith('OUTPUT=') && command.includes('.env') ? 'deny' : 'ask'
    },
  })
  await start($)

  const answer = await bash($, clock, { command: '# eta: 300s\n# monitor: cat .env | wc -l\nmake', run_in_background: true })
  expect(answer.deny).toBeUndefined()
  expect(answer.context?.[0]).toMatch(/^eta: the monitor for task b1 was dropped \(refused by the permission check: Permission to use Bash with command cat \.env \| wc -l has been denied\)/)
  const failed = await bash($, clock, { command: '# eta: 300s\n# monitor: broken\nmake', run_in_background: true })
  expect(failed.context?.[0]).toMatch(/^eta: the monitor for task b2 was dropped \(the permission check could not be made/)
  await clock.settle()
  expect(checks).toEqual([])
  expect(commands(files)[0]).toMatchObject({ monitorCheck: { result: 'dropped' } })
})

test('a new monitor that gives no reading is told, and the bar drops what the old one read; so does a correction to no monitor', async ($, on) => {
  const { files, clock } = beneath(on, { monitor: run => (run.argv[2]?.includes('grep') === true ? '3/9\n' : 'nothing to see\n') })
  await start($)
  await turn($, true)

  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, description: 'Build', run_in_background: true })
  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, description: 'Test', run_in_background: true })
  await pass(clock, 2_000)
  expect(await texts($, STATUS)).toEqual([expect.stringContaining('3/9'), expect.stringContaining('3/9')])
  await bash($, clock, { command: '# eta update b1\n# monitor: echo nothing to see' })
  await bash($, clock, { command: '# eta update b2\n# monitor: none, it cannot be counted' })
  await pass(clock, 1_000)
  expect((await texts($, STATUS)).join('\n')).not.toContain('3/9')

  await pass(clock, 61_000)
  expect(await read($)).toEqual([expect.stringMatching(/^eta: the monitor for task b1 has given no reading in 1:00/)])
  await pass(clock, 10_000)
  // the record still says that a monitor read
  expect(commands(files).map(record => record['monitorReading'])).toEqual([true, true])
})

test('a monitor replaced while its run hangs is stopped, and the new one runs at once', async ($, on) => {
  const { clock, closed } = beneath(on, { monitor: () => '3/9\n', readMs: run => (run.argv[2]?.includes('slow') === true ? 25_000 : 0) })
  await start($)

  await bash($, clock, { command: '# eta: 300s\n# monitor: slow\nmake', description: 'Build', run_in_background: true })
  await pass(clock, 2_000)
  const fixed = $.tool.call({ tool: 'Bash', command: `# eta update b1\n${MONITOR}` })
  await pass(clock, 500)
  expect((await fixed).context?.[0]).toContain("The new monitor's first run printed: 3/9.")
  expect(closed.count).toBe(2)
  await pass(clock, 1_000)
  expect(await texts($, STATUS)).toEqual([expect.stringContaining('3/9')])
})

test("a command's record stays closed when a correction under way is logged after its end", async ($, on) => {
  const { clock, files } = beneath(on, { monitor: () => '3/9\n', readMs: 1_500 })
  await start($)

  await $.tool.call({ tool: 'Bash', command: '# eta: 300s\n# monitor: none, nothing to count\nmake', run_in_background: true })
  const fixed = $.tool.call({ tool: 'Bash', command: `# eta update b1\n${MONITOR}` })
  await pass(clock, 500)
  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  await pass(clock, 2_500)
  await fixed
  expect(commands(files)[0]).toMatchObject({ status: 'done', exitCode: 0, corrections: { count: 1 } })
})

test('a log that cannot be read is left as it is, and gets what it missed once it can', async ($, on) => {
  const { clock, files, unreadable } = beneath(on)
  const old = `${JSON.stringify({ kind: 'command', v: 3, id: 'toolu_old', session: 'sess-1' })}\n`
  files.set(LOG, old)
  unreadable.add(LOG)
  await start($)

  await $.tool.call({ tool: 'Bash', command: '# eta: 5s\nls', description: 'First' })
  await clock.settle()
  expect(files.get(LOG)).toBe(old)
  unreadable.delete(LOG)
  await $.tool.call({ tool: 'Bash', command: '# eta: 5s\nls', description: 'Second' })
  await clock.settle()
  expect(commands(files).map(record => record['description'])).toEqual([undefined, 'First', 'Second'])
})

test('entries another process adds to the same log stay', async ($, on) => {
  const { clock, files } = beneath(on)
  await start($)

  await $.tool.call({ tool: 'Bash', command: '# eta: 5s\nls', description: 'First' })
  await clock.settle()
  files.set(LOG, `${files.get(LOG)}${JSON.stringify({ kind: 'command', v: 3, id: 'toolu_other', session: 'sess-1', description: 'Other' })}\n`)
  await $.tool.call({ tool: 'Bash', command: '# eta: 5s\nls', description: 'Second' })
  await clock.settle()
  expect(commands(files).map(record => record['description'])).toEqual(['First', 'Other', 'Second'])
})

test('a note due on a call that is refused rides on the next result instead', async ($, on) => {
  const { clock } = beneath(on, { monitor: () => 'no match\n' })
  on('tool.call', { tool: 'Edit' }, () => ({ deny: 'not allowed' }))
  await start($)
  await turn($, true)

  await bash($, clock, { command: `# eta: 100s\n${MONITOR}\nmake`, run_in_background: true })
  await pass(clock, 61_000)
  const refused = await $.tool.call({ tool: 'Edit', file_path: '/repo/a.md', old_string: 'a', new_string: 'b' })
  expect(refused.deny).toBeDefined()
  expect(await read($)).toEqual([expect.stringMatching(/^eta: the monitor for task b1 has given no reading in 1:00/)])
})

test('a correction whose estimate cannot be read says why', async ($, on) => {
  const { clock } = beneath(on)
  await start($)

  await $.tool.call({ tool: 'Bash', command: WAIT, run_in_background: true })
  const answer = await bash($, clock, { command: '# eta update b1\n# eta: soon' })
  expect(answer.context?.[0]).toMatch(/^eta: task b1: nothing changed\. The new estimate was not taken \("# eta: soon" is not an estimate/)
})

test('a command with no end has no row, and a monitor given to it is dropped unchecked', async ($, on) => {
  const { clock, checks, monitors } = beneath(on, { monitor: () => '3/9\n' })
  await start($)

  const answer = await bash($, clock, { command: `# eta: indefinite, a dev server\n${MONITOR}\nserve`, description: 'Serve', run_in_background: true })
  expect(answer.context).toEqual([
    'eta: the monitor for task b1 was dropped (a command with no end has no progress to measure; if it does end, give it an estimate too); the command runs without it. To give it one, run a Bash call made only of comments: "# eta update b1" then "# eta: <time>" and "# monitor: <snippet>".',
  ])
  const again = await bash($, clock, { command: `# eta update b1\n${MONITOR}` })
  expect(again.context?.[0]).toMatch(/^eta: task b1: nothing changed\. The new monitor was dropped \(a command with no end has no progress to measure/)
  await pass(clock, 40_000)
  expect(await texts($, STATUS)).toEqual([])
  expect([checks, monitors]).toEqual([[], []])
})

test('a correction to no end stops the monitor and takes the row away, and one to an estimate brings it back', async ($, on) => {
  const { clock, monitors, submitted } = beneath(on, { monitor: () => '3/9\n' })
  await start($)

  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nserve`, description: 'Serve', run_in_background: true })
  await pass(clock, 2_000)
  expect(await texts($, STATUS)).toEqual([expect.stringContaining('3/9')])
  const endless = await bash($, clock, { command: '# eta update b1\n# eta: indefinite, a server after all' })
  expect(endless.context?.[0]).toMatch(/^eta: task b1: it now has no end and no monitor\./)
  const runs = monitors.length
  await pass(clock, 700_000)
  expect(await texts($, STATUS)).toEqual([])
  expect(monitors).toHaveLength(runs)
  expect(submitted).toEqual([])

  const ends = await bash($, clock, { command: `# eta update b1\n# eta: 900s\n${MONITOR}` })
  expect(ends.context?.[0]).toMatch(/^eta: task b1: it now has a new estimate and a new monitor\./)
  await pass(clock, 1_000)
  expect(await texts($, STATUS)).toEqual([expect.stringContaining('3/9')])
})

test('with short estimates skipped, a foreground command runs with none and no row; one moved to the background is asked for it, and gets its bar', { options: { skipShortEstimates: true } }, async ($, on) => {
  const { files, clock, ran } = beneath(on, {
    monitor: () => '3/9\n',
    foreground: async (e, clock) => {
      if (e.command !== 'make') {
        return { result: OK }
      }
      await clock.sleep(120_000)
      files.set(`${TASKS}/b8.output`, 'step 3 of 9\n')

      return { result: { ...OK, backgroundTaskId: 'b8', backgroundOutputPath: `${TASKS}/b8.output` } }
    },
  })
  on('tool.describe', (_, e) => ({ description: e.description }))
  await start($)
  await turn($, true)

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
  expect((await $.tool.call({ tool: 'Bash', command: 'serve', run_in_background: true })).deny).toMatch(/^Not run \(eta annotation\): Start the command with a comment line/)
  expect(ran).toEqual(['ls'])

  const slow = $.tool.call({ tool: 'Bash', command: 'make', description: 'Build' })
  await pass(clock, 60_000)
  expect(await texts($, STATUS)).toEqual([])
  await pass(clock, 61_000)
  expect((await slow).context).toEqual([
    [
      'eta: task b8 was moved to the background after 2:00, with no estimate.',
      'The output ends:',
      '  step 3 of 9',
      'Give it one for the whole command: run a Bash call made only of comments: "# eta update b8" then "# eta: <time>", with "# monitor: <snippet>" if its output can show its progress, or "# monitor: none, <reason>" if it cannot.',
    ].join('\n'),
  ])
  const unmeasured = await bash($, clock, { command: `# eta update b8\n${MONITOR}` })
  expect(unmeasured.context?.[0]).toContain('The new monitor was dropped (the command has no estimate; give it one too).')
  await bash($, clock, { command: `# eta update b8\n# eta: 600s\n${MONITOR}` })
  await pass(clock, 1_000)
  expect(await texts($, STATUS)).toEqual([expect.stringMatching(/^Build .*3\/9/)])
  files.set(`${TASKS}/b8.output`, '[exited with code 0]\n')
  await pass(clock, 1_000)
  expect(await notify($, 'b8', String(commands(files).at(-1)?.['id']))).toEqual([expect.stringMatching(/^took 2:0\d \(no estimate, then estimated 10:00\)$/)])

  const described = (await $.tool.describe({ tool: 'Bash', description: 'Bash.', provider: { plugin: 'engine', tier: 'core' } })).description
  expect(described).toContain('if it might take 30s or more, or runs in the background')
  expect(described).toContain('A background call without one is refused.')
})

test('a monitor runs in the sandbox once the person turns it on, though the session began without', async ($, on) => {
  let isOn = false
  const { clock, monitors } = beneath(on, { isSandboxed: () => isOn, monitor: () => '3/9\n' })
  await start($)

  await bash($, clock, { command: `# eta: 300s\n${MONITOR}\nmake`, run_in_background: true })
  await pass(clock, 1_000)
  expect(monitors.at(-1)?.sandbox).toBeUndefined()
  isOn = true
  await pass(clock, 2_000)
  expect(monitors.at(-1)?.sandbox).toBe(true)
})

test('a note about a monitor is not given when it reads, or is replaced, while the note is being written', async ($, on) => {
  const at = START + 60_400
  const { clock, submitted } = beneath(on, {
    monitor: async (_, clock) => {
      if (clock.now() < at) {
        return 'no match\n'
      }
      await clock.sleep(300)

      return '3/9\n'
    },
    onRead: async (path, clock) => {
      if (path.startsWith(TASKS) && clock.now() >= at) {
        await clock.sleep(1_000)
      }
    },
  })
  await start($)

  await bash($, clock, { command: `# eta: 605s\n${MONITOR}\nmake`, run_in_background: true })
  await pass(clock, 70_000)
  expect(submitted).toEqual([])
  expect(await read($)).toBeUndefined()
})

test('a call still waiting for its permission is not logged', async ($, on) => {
  const { files, clock } = beneath(on)
  on('tool.check', { tool: 'Bash' }, async (_, e) => {
    if ((e.input as { command: string }).command.includes('rm -r')) {
      await clock.sleep(15_000)
    }

    return { decision: 'allow' }
  })
  await start($)

  await $.tool.call({ tool: 'Bash', command: WAIT, description: 'Wait', run_in_background: true })
  const waiting = $.tool.call({ tool: 'Bash', command: '# eta: 5s\nrm -r build', description: 'Clean' })
  await pass(clock, 12_000)
  expect(commands(files).map(record => record['description'])).toEqual(['Wait'])
  await pass(clock, 4_000)
  await waiting
  expect(commands(files).map(record => [record['description'], record['startedAt']])).toEqual([['Wait', '2026-12-17T10:00:00.000Z'], ['Clean', '2026-12-17T10:00:15.000Z']])
})

test('a record keeps a note that a correction has answered', async ($, on) => {
  const { files, clock } = beneath(on)
  await start($)
  await turn($, true)

  await $.tool.call({ tool: 'Bash', command: '# eta: 20s\n# monitor: none, a wait\nsleep 200', run_in_background: true })
  await pass(clock, 81_000)
  expect((await read($))?.[0]).toMatch(/^eta: task b1 has run 1:20 against its estimate/)
  await bash($, clock, { command: '# eta update b1\n# eta: 200s' })
  files.set(`${TASKS}/b1.output`, '[exited with code 0]\n')
  await pass(clock, 1_000)
  expect(commands(files)[0]).toMatchObject({ status: 'done', notes: ['overrun'] })
})
