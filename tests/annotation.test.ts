import { expect, test } from 'claude-code/testing'

import { type Rules, type SyntaxCheck, type Verdict, judge, parseAnnotation, parseProgress, shortReason } from '../hooks/annotation'

const PASSES: SyntaxCheck = async () => undefined
const RULES: Rules = { longS: 120, isEnforced: true }
const SNIPPET = "grep -oE '[0-9]+/[0-9]+' \"$OUTPUT\" | tail -1"

function verdict(command: string, isBackground = false, rules: Rules = RULES, checkSyntax: SyntaxCheck = PASSES): Promise<Verdict> {
  return judge(command, isBackground, checkSyntax, rules)
}

async function reason(command: string, isBackground = false, rules: Rules = RULES): Promise<string> {
  const judged = await verdict(command, isBackground, rules)

  return judged.kind === 'refuse' ? judged.reason : `(${judged.kind})`
}

test('an estimate is one time, read in seconds, other units taken too', () => {
  expect(parseProgress('40s')).toEqual({ kind: 'estimate', estimateS: 40 })
  expect(parseProgress(' 90 ')).toEqual({ kind: 'estimate', estimateS: 90 })
  expect(parseProgress('2m')).toEqual({ kind: 'estimate', estimateS: 120 })
  expect(parseProgress('1m30s')).toEqual({ kind: 'estimate', estimateS: 90 })
  expect(parseProgress('1.5h')).toEqual({ kind: 'estimate', estimateS: 5400 })
})

test('a list of times, named parts or anything else that is not one time is refused, saying to give one total', () => {
  const advice = '; give the whole command one time, as "# eta: 900s" (its monitor counts its parts), or write "# eta: indefinite, <reason>"'
  expect(parseProgress('120s, 600s')).toBe(`"# eta: 120s, 600s" is not an estimate${advice}`)
  expect(parseProgress('download 120s, embed 600s')).toMatch(/is not an estimate; give the whole command one time/)
  expect(parseProgress('1,200s')).toMatch(/is not an estimate/)
  expect(parseProgress('soon')).toMatch(/is not an estimate/)
  expect(parseProgress('')).toMatch(/is not an estimate/)
  expect(parseProgress('40ms')).toMatch(/is not an estimate/)
})

test('indefinite takes a reason, and is read without one', () => {
  expect(parseProgress('indefinite, dev server for the review UI')).toEqual({ kind: 'indefinite', reason: 'dev server for the review UI' })
  expect(parseProgress('indefinite (dev server)')).toEqual({ kind: 'indefinite', reason: 'dev server' })
  expect(parseProgress('indefinite')).toEqual({ kind: 'indefinite', reason: '' })
})

test('the old keyword is no annotation', async () => {
  expect(await reason('# progress: 40s\nls')).toMatch(/^Not run \(eta annotation\): Start the command with a comment line giving its estimate/)
})

test('an annotated call runs as written, chained commands, heredocs and its own comments included', async () => {
  expect(await verdict('# eta: 40s\npytest tests/test_api.py')).toEqual({ kind: 'run', annotation: { progress: { kind: 'estimate', estimateS: 40 } } })
  expect((await verdict('  # ETA: 5s\n\nls -la')).kind).toBe('run')
  expect((await verdict('#eta:5s\ncd app && npm ci | tail -5; echo done')).kind).toBe('run')
  expect((await verdict("# eta: 5s\ncat > notes.md <<'EOF'\n# eta: not an annotation\nEOF")).kind).toBe('run')
  expect((await verdict('# eta: 10s\n# install the deps first\nnpm ci')).kind).toBe('run')
  expect((await verdict('# set up the env\n# eta: 10s\nnpm ci')).kind).toBe('run')
})

test('a missing eta line is refused with everything needed to get the next call right', async () => {
  expect(await reason('ls -la')).toBe(
    'Not run (eta annotation): Start the command with a comment line giving its estimate: "# eta: 20s", or "# eta: indefinite, <reason>" for a server, with run_in_background: true; if the estimate is over 120s, also add a "# monitor: <shell snippet>" line whose last printed line holds one figure, n/N or NN%, for how much of the whole command is done ($OUTPUT holds the path of the command\'s output file), and set run_in_background: true; write "# monitor: none, <reason>" only if progress truly cannot be measured.',
  )
  expect(await reason('# install the deps first\nnpm ci', false, { longS: 60, isEnforced: true })).toMatch(/if the estimate is over 60s, also add/)
  expect(await reason('cd app\n# eta: 10s\nnpm ci')).toMatch(/Start the command with/)
  expect(await reason('# eta: 10s\n# eta: 20s\nls')).toBe('Not run (eta annotation): The command has two "# eta:" lines; keep one.')
  expect(await reason('# eta: soon\nls')).toMatch(/"# eta: soon" is not an estimate/)
})

test('an estimate over the threshold needs a monitor line; at the threshold it does not', async () => {
  expect(await reason('# eta: 120s\npytest')).toBe('(run)')
  expect(await reason('# eta: 150s\npytest')).toMatch(
    /Its estimate of 150s is over 120s, so under the eta line add a "# monitor: <shell snippet>" line whose last printed line holds one figure, n\/N or NN%, for how much of the whole command is done/,
  )
  expect(await reason('# eta: 150s\n./train.sh')).toMatch(/estimate of 150s is over 120s/)
  expect(await reason('# eta: 150s\n# monitor: none, one blocking call\npython gen.py', true)).toBe('(run)')
  expect(await reason('# eta: indefinite, dev server\nnpm run dev', true)).toBe('(run)')
  expect(await verdict(`# eta: indefinite, dev server\n# monitor: ${SNIPPET}\nnpm run dev`, true)).toEqual({
    kind: 'run',
    annotation: { progress: { kind: 'indefinite', reason: 'dev server' } },
    dropped: 'a command with no end has no progress to measure; if it does end, give it an estimate too',
  })
})

test('a command over the threshold, with no end or with a monitor snippet must run in the background, and is told so once', async () => {
  const told = (why: string): string => `Not run (eta annotation): A command ${why} must run in the background: set run_in_background: true.`
  expect(await reason(`# eta: 300s\n# monitor: ${SNIPPET}\npython -u eval.py`)).toBe(told('estimated over 120s'))
  expect(await reason('# eta: 150s\n# monitor: none, one blocking call\npython gen.py')).toBe(told('estimated over 120s'))
  expect(await reason('# eta: indefinite, dev server\nnpm run dev')).toBe(told('with no end'))
  expect(await reason(`# eta: 60s\n# monitor: ${SNIPPET}\npython -u eval.py`)).toBe(told('with a monitor'))
  expect(await judge('# eta: 150s\npytest', false, PASSES, RULES, 600_000)).toMatchObject({ codes: ['missing-monitor'] })
  expect(await judge('# eta: 150s\n# monitor: none, one call\npytest', false, PASSES, RULES, 600_000)).toMatchObject({ codes: ['not-background'] })
  expect(await reason('# eta: 150s\n# monitor: none, one call\npytest', false, { longS: 120, isEnforced: false })).toBe('(run)')
  expect(await verdict(`# eta: 300s\n# monitor: ${SNIPPET}\npython -u eval.py`, true)).toEqual({
    kind: 'run',
    annotation: { progress: { kind: 'estimate', estimateS: 300 }, monitor: { kind: 'snippet', snippet: SNIPPET } },
  })
})

test('a broken monitor is named where its call is refused anyway, and only dropped otherwise', async () => {
  const broken: SyntaxCheck = async () => 'syntax error'
  expect(await verdict('# eta: 300s\n# monitor: if then\nmake', false, RULES, broken)).toEqual({
    kind: 'refuse',
    reason: 'Not run (eta annotation): A command estimated over 120s must run in the background: set run_in_background: true. The monitor also needs fixing: its shell syntax is wrong: syntax error.',
    codes: ['not-background'],
  })
  expect(await verdict('# eta: 300s\n# monitor: if then\nmake', true, RULES, broken)).toMatchObject({ kind: 'run', dropped: 'its shell syntax is wrong: syntax error' })
  expect(await verdict('# eta: 60s\n# monitor: if then\nmake', false, RULES, broken)).toMatchObject({ kind: 'run', dropped: 'its shell syntax is wrong: syntax error' })
})

test('a foreground timeout over the threshold is refused; one at it, an omitted one, a background call and enforcement off are not', async () => {
  const timed = async (timeoutMs: number | undefined, isBackground = false, rules: Rules = RULES): Promise<string> => {
    const judged = await judge('# eta: 30s\nmake', isBackground, PASSES, rules, timeoutMs)

    return judged.kind === 'refuse' ? judged.reason : `(${judged.kind})`
  }
  expect(await timed(600_000)).toBe(
    'Not run (eta annotation): A foreground timeout can be at most 120000 ms (120s), so that a command still running then moves to the background to be re-estimated; a longer command belongs in the background with a monitor.',
  )
  expect(await judge('# eta: 30s\nmake', false, PASSES, RULES, 600_000)).toMatchObject({ codes: ['long-timeout'] })
  expect(await timed(120_000)).toBe('(run)')
  expect(await timed(undefined, false, { longS: 60, isEnforced: true })).toBe('(run)')
  expect(await timed(600_000, true)).toBe('(run)')
  expect(await timed(600_000, false, { longS: 120, isEnforced: false })).toBe('(run)')
})

test('a monitor problem drops the monitor and never blocks the command', async () => {
  const broken = await verdict('# eta: 300s\n# monitor: if then\nmake', true, RULES, async snippet => (snippet.includes('if then') ? "syntax error near unexpected token `then'" : undefined))
  expect(broken).toEqual({ kind: 'run', annotation: { progress: { kind: 'estimate', estimateS: 300 } }, dropped: "its shell syntax is wrong: syntax error near unexpected token `then'" })
  expect(await verdict('# eta: 300s\n# monitor:\nmake', true)).toMatchObject({ kind: 'run', dropped: '"# monitor:" is empty' })
  expect(await verdict(`# eta: 300s\n# monitor: ${SNIPPET}\n# monitor: ls | wc -l\nmake`, true)).toMatchObject({ kind: 'run', dropped: 'the command has two "# monitor:" lines' })
})

test('a monitor continues over the comment lines indented under it, but none takes no lines after it', () => {
  const parsed = parseAnnotation(
    ['# eta: 600s', '# monitor: done=$(ls out/*.parquet 2>/dev/null | wc -l)', '#          total=$(wc -l < shards.txt)', '#          echo "$done/$total"', '# build the shards', 'python -u build.py'].join('\n'),
  )
  expect(parsed.monitor).toEqual({ kind: 'snippet', snippet: 'done=$(ls out/*.parquet 2>/dev/null | wc -l)\ntotal=$(wc -l < shards.txt)\necho "$done/$total"' })
  expect(parseAnnotation(['# eta: 300s', '# monitor:', '#   if [ -f done ]; then', '#     echo 100%', '#   fi', 'make'].join('\n')).monitor).toEqual({
    kind: 'snippet',
    snippet: 'if [ -f done ]; then\n  echo 100%\nfi',
  })
  expect(parseAnnotation('# eta: 300s\n# monitor: none, one blocking call\n#   it prints nothing until done\nmake').monitor).toEqual({ kind: 'none', reason: 'one blocking call' })
  expect(parseAnnotation('# eta: 300s\n# monitor: none\nmake').monitor).toEqual({ kind: 'none', reason: '' })
})

test('where short commands are skipped, only a foreground call with no annotation at all runs without an estimate', async () => {
  const skip: Rules = { longS: 120, isEnforced: true, isShortSkipped: true }
  expect(await verdict('ls', false, skip)).toEqual({ kind: 'run', annotation: { progress: { kind: 'none' } } })
  expect(await verdict('ls', true, skip)).toMatchObject({ kind: 'refuse', codes: ['missing-eta'] })
  expect(await verdict('# eta: soon\nls', false, skip)).toMatchObject({ kind: 'refuse', codes: ['malformed-eta'] })
  expect(await verdict(`# monitor: ${SNIPPET}\nmake`, false, skip)).toMatchObject({ kind: 'refuse', codes: ['missing-eta', 'not-background'] })
  expect(await verdict('# eta: 300s\nmake', false, skip)).toMatchObject({ kind: 'refuse', codes: ['missing-monitor'] })
  expect(await judge('make', false, async () => undefined, skip, 600_000)).toMatchObject({ kind: 'refuse', codes: ['long-timeout'] })
})

test('with enforcement off nothing is refused; a call with no estimate runs with no bar', async () => {
  const off: Rules = { longS: 120, isEnforced: false }
  expect(await verdict('ls -la', false, off)).toEqual({ kind: 'untracked' })
  expect(await verdict('# eta: soon\nls', false, off)).toEqual({ kind: 'untracked' })
  expect(await verdict('# eta: 600s\nmake', false, off)).toEqual({ kind: 'run', annotation: { progress: { kind: 'estimate', estimateS: 600 } } })
  expect(await verdict(`# eta: 600s\n# monitor: ${SNIPPET}\nmake`, false, off)).toMatchObject({ kind: 'run', dropped: 'the command does not run in the background' })
})

test('a comment-only command naming a task is a correction, refused for nothing', async () => {
  expect(await verdict(`# eta update bnuvc1sml\n# monitor: ${SNIPPET}`)).toEqual({ kind: 'update', taskId: 'bnuvc1sml', monitor: { kind: 'snippet', snippet: SNIPPET } })
  expect(await verdict('# eta update b1\n# eta: 2m\n# monitor: none, nothing to count')).toEqual({
    kind: 'update',
    taskId: 'b1',
    progress: { kind: 'estimate', estimateS: 120 },
    monitor: { kind: 'none', reason: 'nothing to count' },
  })
  expect(await verdict('# eta update b1\n# eta: soon')).toMatchObject({ kind: 'update', taskId: 'b1', progressProblem: expect.stringMatching(/^"# eta: soon" is not an estimate/) })
  expect(await verdict('# eta update b1\n# monitor: if then', false, RULES, async () => 'syntax error')).toEqual({ kind: 'update', taskId: 'b1', dropped: 'its shell syntax is wrong: syntax error' })
  expect((await verdict('# eta update b1\n# eta: 30s\nmake')).kind).toBe('run')
  expect((await verdict('# eta update b1\nmake')).kind).toBe('refuse')
})

test("a permission refusal's reason is kept without the advice after it", () => {
  expect(shortReason('Permission for this action was denied by the Claude Code auto mode classifier. Reason: Reads a credentials file. If you have other tasks, go on.')).toBe('Reads a credentials file')
  expect(shortReason('Permission to use Bash with command wc -l < x has been denied.')).toBe('Permission to use Bash with command wc -l < x has been denied')
})

test('a correction whose monitor goes on over an indented comment line keeps the whole snippet', async () => {
  const command = [
    '# eta update bepgd2dt7',
    "# monitor: p=$(grep -oE '\\[ *[0-9]+%\\]' \"$OUTPUT\" | tail -1 | tr -d '[] ')",
    '#   if [ -n "$p" ]; then echo "$p"; else echo "collect"; fi',
  ].join('\n')
  expect(await verdict(command)).toEqual({
    kind: 'update',
    taskId: 'bepgd2dt7',
    monitor: { kind: 'snippet', snippet: "p=$(grep -oE '\\[ *[0-9]+%\\]' \"$OUTPUT\" | tail -1 | tr -d '[] ')\nif [ -n \"$p\" ]; then echo \"$p\"; else echo \"collect\"; fi" },
  })
})
