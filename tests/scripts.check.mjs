// Checks the report and review scripts by running them on made-up logs:
//   node --test tests/scripts.check.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const DAY_MS = 86_400_000
const ago = days => new Date(Date.now() - days * DAY_MS)
let dir

function command(id, session, days, lines = []) {
  const estimate = { kind: 'estimate', estimateS: 60 }

  return {
    kind: 'command', v: 3, id, session, cwd: '/repo', description: id, commandHash: 'h', progress: estimate, launchEstimate: estimate,
    monitor: null, monitorReading: null, monitorCheck: null, corrections: { count: 1, kinds: [] }, notes: [], background: true,
    timeline: { events: lines.map((line, t) => ({ t, kind: 'correction', answer: line })) },
    startedAt: ago(days).toISOString(), endedAt: ago(days).toISOString(), durationS: 60, exitCode: 0, status: 'done',
  }
}

/**
 * Writes a session's log, named by the day it began and dated by its last command.
 */
function log(session, begun, commands, written) {
  const path = join(dir, `${ago(begun).toISOString().slice(0, 10)}-${session}.jsonl`)
  writeFileSync(path, `${commands.map(one => JSON.stringify(one)).join('\n')}\n`)
  utimesSync(path, ago(written), ago(written))
}

function run(script, ...args) {
  return execFileSync(process.execPath, [join(import.meta.dirname, '../scripts', script), ...args, '--dir', dir], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, maxBuffer: 1 << 26 })
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'eta-scripts-'))
  log('oldest', 30, [command('c-oldest', 'oldest', 30)], 30)
  log('older', 20, [command('c-older', 'older', 20)], 20)
  log('resumed', 20, [command('c-before', 'resumed', 20), command('c-recent', 'resumed', 1)], 1)
  log('large', 1, [command('c-large', 'large', 1, Array.from({ length: 3_000 }, (_, i) => `line ${i} ${'x'.repeat(80)}`))], 1)
})

after(() => rmSync(dir, { recursive: true, force: true }))

test('--since lists every session since it, past the default 7 days', () => {
  const listed = text => ['oldest', 'older', 'resumed', 'large'].filter(name => text.includes(`${name}  `))
  assert.deepEqual(listed(run('review.ts', '--all')), ['resumed', 'large'])
  assert.deepEqual(listed(run('review.ts', '--all', '--since', ago(25).toISOString())), ['older', 'resumed', 'large'])
  assert.deepEqual(listed(run('review.ts', '--all', '--since', 'oldest')), ['older', 'resumed', 'large'])
  assert.deepEqual(listed(run('review.ts', '--all', '--since', ago(25).toISOString(), '--days', '7')), ['resumed', 'large'])
})

test('a review longer than a pipe holds is printed whole', () => {
  const text = run('review.ts', 'large', '--full')
  assert.ok(text.length > 200_000)
  assert.match(text, /line 2999 /)
})

test('the report counts recent commands of a session begun before its days', () => {
  assert.match(run('report.ts', '7'), /^ETA report, last 7 days: 2 commands/)
})
