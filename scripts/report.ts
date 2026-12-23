// Prints the report on the eta plugin's logs, outside a session (Node 23.6 or newer):
//   node scripts/report.ts [days] [--long <seconds>] [--dir <folder>]...
// The folder defaults to ETA_DIR, else claude-eta under the XDG state folder.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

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
const { isLogInReport, reportText } = await import('../hooks/report.ts')

const args = process.argv.slice(2)
const valueOf = (flag: string) => args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []))
const dirs = valueOf('--dir')
const days = Number(args.find((arg, i) => /^\d+$/.test(arg) && !args[i - 1]?.startsWith('--')) ?? 7)
const options = { days, now: Date.now(), thresholdS: Number(valueOf('--long')[0] ?? 120) }
const fallback = process.env.ETA_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'claude-eta')

const text = (dirs.length > 0 ? dirs : [fallback])
  .flatMap(dir => {
    try {
      return readdirSync(dir)
        .filter(name => isLogInReport(name, statSync(join(dir, name)).mtimeMs, options))
        .map(name => readFileSync(join(dir, name), 'utf8'))
    } catch {
      return []
    }
  })
  .join('\n')

console.log(reportText(parseLog(text), options))
