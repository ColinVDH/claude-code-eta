/**
 * The figure a monitor printed: `n/N`, or `NN%` as a count out of 100.
 */
export type Count = { done: number; total: number; isPercent?: true }

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
const NUMBER = String.raw`\d[\d,]*(?:\.\d+)?`
const RATIO = new RegExp(String.raw`^(${NUMBER})/(${NUMBER})$`)
const PERCENT = new RegExp(String.raw`^(${NUMBER})%$`)
// brackets and punctuation around a count
const EDGES = /^[[(]+|[\]),;:.]+$/g
// one word with a letter in it, such as `starting`
const WORD = /^(?=[\w-]*[A-Za-z])[\w-]+$/

function toNumber(text: string): number {
  return Number(text.replace(/,/g, ''))
}

/**
 * The last line a monitor printed, as the terminal would last show it.
 */
export function lastLine(stdout: string): string {
  const lines = stdout.replace(ANSI, '').split('\n').map(line => line.split('\r').filter(part => part.trim() !== '').pop() ?? '')

  return lines.filter(line => line.trim() !== '').pop()?.trim() ?? ''
}

function outputLinesOf(text: string, width: number): string[] {
  return text
    .replace(ANSI, '')
    .split(/\r\n|\r|\n/)
    .map(line => line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trimEnd())
    .filter(line => line.trim() !== '')
    .map(line => ([...line].length > width ? `${[...line].slice(0, width - 1).join('')}…` : line))
}

/**
 * The last non-empty lines of a command's output, a carriage return taken as a
 * line break, escapes and control characters dropped, each cut to `width`.
 */
export function outputTail(text: string, count = 5, width = 160): string[] {
  return outputLinesOf(text, width).slice(-count)
}

/**
 * The first non-empty lines of a command's output, as outputTail reads them.
 */
export function outputHead(text: string, count: number, width: number): string[] {
  return outputLinesOf(text, width).slice(0, count)
}

function countIn(token: string): Count | undefined {
  const bare = token.replace(EDGES, '')
  const ratio = RATIO.exec(bare)
  const percent = PERCENT.exec(bare)

  return ratio !== null ? { done: toNumber(ratio[1] ?? ''), total: toNumber(ratio[2] ?? '') } : percent !== null ? { done: toNumber(percent[1] ?? ''), total: 100, isPercent: true } : undefined
}

/**
 * Reads a monitor's last line: one figure, `n/N` or `NN%`, any words beside it
 * ignored; or one word alone, or `0/0`, which say there is nothing to count yet
 * (no `count`). A line with no figure or with several is no reading. A figure
 * over its total is read as printed, for the caller to judge.
 */
export function parseReading(line: string): { count?: Count } | undefined {
  const tokens = line.trim().replace(/\s*\/\s*/g, '/').replace(/(\d)\s+%/g, '$1%').split(/[\s|]+/).filter(token => token !== '')
  const counts = tokens.flatMap(token => countIn(token) ?? [])
  const [count] = counts
  if (counts.length > 1) {
    return undefined
  }
  if (count !== undefined) {
    return count.done === 0 && count.total === 0 ? {} : { count }
  }

  return tokens.length === 1 && WORD.test(tokens[0] ?? '') ? {} : undefined
}
