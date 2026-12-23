// Prints how the eta plugin did, from its logs and Claude Code's transcripts, which it only reads
// (Node 23.6 or newer):
//   node scripts/review.ts <session id> [--summary] [--full] [--dir <folder>] [--transcript <path>]
//   node scripts/review.ts --all [--days <n>] [--since <session id or ISO time>] [--tests] [--dir <folder>]
// --all takes the last 7 days, or everything since --since.
// The log folder defaults to ETA_DIR, else claude-eta under the XDG state folder; transcripts are
// looked for under ~/.claude/projects. A conversation's commands are found by its calls' ids in every
// log file, as a resumed conversation's may be in the file of the session the process started with.
// --all leaves out test sessions, run from a temporary folder, unless --tests is given.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

// the plugin's modules import each other without the .ts the engine adds itself
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.') || specifier.endsWith('.ts')) {
        throw error
      }
      return next(`${specifier}.ts`, context)
    }
  },
})

const { parseLog } = await import('../hooks/log.ts')
type LogEntry = ReturnType<typeof parseLog>[number]
const { emptyTranscript, readTranscript, reviewText, sessionDigest, sessionsText } = await import('../hooks/review.ts')

const DAY_MS = 86_400_000
// a session run from one of these folders is a test
const TEST_FOLDER = /^(?:\/private)?\/(?:tmp|var\/folders)\/|\/scratchpad\//

const args = process.argv.slice(2)
const valueOf = (flag: string) => args.find((_, i) => args[i - 1] === flag)
const dir = valueOf('--dir') ?? (process.env.ETA_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'claude-eta'))
const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')

function read(path: string | undefined): string | undefined {
  try {
    return path === undefined ? undefined : readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function list(folder: string): string[] {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

/**
 * The entries of each log file changed since `from`.
 */
function logFiles(from = 0): LogEntry[][] {
  return list(dir)
    .filter(name => name.endsWith('.jsonl') && statSync(join(dir, name)).mtimeMs >= from)
    .map(name => parseLog(read(join(dir, name)) ?? ''))
}

/**
 * A conversation's log entries from all the files: the commands and refusals
 * that `owners` gives it by their call's id, or that were logged under its id
 * and no other conversation claims; its own session record, or else that of a
 * file holding its commands.
 */
function entriesOf(session: string, files: LogEntry[][], owners: ReadonlyMap<string, string>): LogEntry[] {
  const isOwn = (entry: LogEntry) => entry.kind !== 'session' && (owners.get(entry.id) ?? entry.session) === session
  const records = new Map(files.flatMap(file => file.filter(isOwn)).map(entry => [entry.id, entry]))
  const header = files.flat().find(entry => entry.kind === 'session' && entry.id === session) ?? files.find(file => file.some(isOwn))?.find(entry => entry.kind === 'session')

  return [...(header === undefined ? [] : [header]), ...records.values()]
}

/**
 * Each call's id, as the conversation it belongs to.
 */
function ownersOf(session: string, transcript: ReturnType<typeof transcriptOf>): [string, string][] {
  return (transcript?.calls ?? []).map(call => [call.id, session])
}

/**
 * A session's transcript with its subagents' beside it, each with the type and
 * model its meta file gives.
 */
function transcriptOf(path: string | undefined) {
  const text = read(path)
  if (path === undefined || text === undefined) {
    return undefined
  }
  const transcript = readTranscript(text, emptyTranscript())
  const agents = join(dirname(path), basename(path, '.jsonl'), 'subagents')
  for (const name of list(agents).filter(one => one.endsWith('.jsonl'))) {
    const meta = JSON.parse(read(join(agents, name.replace(/\.jsonl$/, '.meta.json'))) ?? '{}')
    readTranscript(read(join(agents, name)) ?? '', transcript, { id: name.replace(/^agent-|\.jsonl$/g, ''), type: meta.agentType, model: meta.model })
  }

  return transcript
}

function transcriptPath(session: string): string | undefined {
  return list(projects)
    .map(project => join(projects, project, `${session}.jsonl`))
    .find(path => existsSync(path))
}

/**
 * Prints the review of one session. The script ends by itself, as
 * `process.exit` would cut off output still on its way to a pipe.
 */
function printSession(): void {
  const session = args.find((arg, i) => !arg.startsWith('--') && !['--dir', '--transcript'].includes(args[i - 1] ?? ''))
  if (session === undefined) {
    console.error('usage: node scripts/review.ts <session id> [--summary] [--full] | --all [--days <n>] [--since <session id or time>]')
    process.exitCode = 2
    return
  }
  const transcript = transcriptOf(valueOf('--transcript') ?? transcriptPath(session))
  const entries = entriesOf(session, logFiles(), new Map(ownersOf(session, transcript)))
  console.log(reviewText(session, entries, transcript, { isSummaryOnly: args.includes('--summary'), isFull: args.includes('--full') }))
}

/**
 * The time `--since` gives: its own, or just past the start of the session it names.
 */
function sinceTime(since: string): number {
  const at = Date.parse(since)
  if (!Number.isNaN(at)) {
    return at
  }
  const transcript = transcriptOf(transcriptPath(since))

  return sessionDigest(since, entriesOf(since, logFiles(), new Map(ownersOf(since, transcript))), transcript).at + 1
}

function printAll(): void {
  const since = valueOf('--since')
  const begun = since === undefined ? undefined : sinceTime(since)
  if (begun !== undefined && !Number.isFinite(begun)) {
    console.error(`no session ${since}, nor a time`)
    process.exitCode = 2
    return
  }
  // a session begun after --since was also last written after it
  const days = valueOf('--days')
  const from = Math.max(begun ?? 0, begun === undefined || days !== undefined ? Date.now() - Number(days ?? 7) * DAY_MS : 0)
  // sessions with a log, by the file's name, and sessions whose transcript shows an annotated call
  const sessions = new Map<string, string | undefined>()
  for (const name of list(dir)) {
    const session = /^\d{4}-\d{2}-\d{2}-(.+)\.jsonl$/.exec(name)?.[1]
    if (session !== undefined && statSync(join(dir, name)).mtimeMs >= from) {
      sessions.set(session, undefined)
    }
  }
  for (const project of list(projects)) {
    for (const name of list(join(projects, project)).filter(one => one.endsWith('.jsonl'))) {
      const path = join(projects, project, name)
      const session = name.replace(/\.jsonl$/, '')
      if (statSync(path).mtimeMs >= from && (sessions.has(session) || (read(path) ?? '').includes('# eta:'))) {
        sessions.set(session, path)
      }
    }
  }
  const files = logFiles(from)
  const transcripts = new Map([...sessions].map(([session, path]) => [session, transcriptOf(path ?? transcriptPath(session))]))
  const owners = new Map([...transcripts].flatMap(([session, transcript]) => ownersOf(session, transcript)))
  const digests = []
  let tests = 0
  for (const [session, transcript] of transcripts) {
    const entries = entriesOf(session, files, owners)
    const folder = transcript?.cwd ?? entries.find(entry => entry.kind === 'command')?.cwd ?? ''
    const isTest = TEST_FOLDER.test(folder)
    const digest = sessionDigest(session, entries, transcript, isTest)
    // without --since a conversation is listed by its files' times, as one resumed today may have begun long before
    if ((begun !== undefined && digest.at < begun) || !digest.isUsed) {
      continue
    }
    if (isTest && !args.includes('--tests')) {
      tests++
      continue
    }
    digests.push(digest)
  }
  console.log(sessionsText(digests))
  if (tests > 0) {
    console.log(`\n${tests} test session${tests === 1 ? '' : 's'} left out; --tests includes them.`)
  }
}

if (args.includes('--all')) {
  printAll()
} else {
  printSession()
}
