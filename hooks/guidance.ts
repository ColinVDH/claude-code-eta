import type { Settings } from './settings'

// Claude Code's own timeout for a foreground command that gives none
const DEFAULT_TIMEOUT_S = 120

/**
 * What the Bash tool's description adds. `longS` is the estimate above which a
 * command needs a monitor, and also the longest foreground timeout.
 */
export function guidance({ longS, showAfterS, isShortSkipped }: Settings): string {
  const timeout = `${longS < DEFAULT_TIMEOUT_S ? 'set' : 'keep'} the timeout at ${longS * 1000} ms or less`
  const who = isShortSkipped
    ? `start a command with a comment line giving its time estimate if it might take ${showAfterS}s or more, or runs in the background. A foreground command sure to be shorter needs none; if in doubt, give one.`
    : 'start every command with a comment line giving its time estimate.'
  const refused = `A ${isShortSkipped ? 'background ' : ''}call without one is refused.`

  return `ETA annotation: ${who} The person sees a progress bar drawn from it; the comment lines do nothing when the command runs. One annotation covers the whole call, however many commands are chained in it. ${refused}

# eta: 40s                          one estimate, in seconds
# eta: indefinite, <reason>         no end, such as a dev server

A command estimated over ${longS}s, or with no end, must set run_in_background: true. One estimated over ${longS}s also needs a monitor line:

# eta: 1200s
# monitor: tr '\\r' '\\n' < "$OUTPUT" | grep -oE '[0-9]+/[0-9]+' | tail -1
./run_eval.sh

- A monitor is a shell snippet run about once a second, less often if it is slow, from the folder the command started in, while the command runs. The last line it prints must hold one figure, n/N or NN%: its estimate of how much of the whole command is done; combine nested counts into one. Other words on the line are ignored. While there is nothing to count yet, it may print one word, such as starting. $OUTPUT holds the path of the command's output file.
- A longer snippet continues on the following comment lines, indented under the first.
- Don't pipe a command through tail or head, or redirect its output to a file, if it has a monitor or might run past ${longS}s, such as a test suite or build: run it in the background, where its output file is what a monitor reads, and filter that once it ends.
- A long-running script you write, or are already editing, should print its progress, as n/N lines or a progress bar, unbuffered so it reaches the output file as it happens. Don't change a script you are only running; count what it produces instead, such as lines or files written.
- Keep monitors in the annotation. Never add monitoring script files to the repository.
- Wait for a background command's completion notice; don't sleep or poll to wait for it.
- Before writing "# monitor: none" for a command of several steps, echo the progress made after each step, and have the monitor print the latest. A count is an estimate of progress, not a tally of steps: where steps differ in length, echo the share of the time done, such as 1/10 after a short first step and 6/10 after a long second one. Write "# monitor: none, <reason>" only when even that isn't possible, such as one blocking API call.
- Estimate the likely time, not a safe upper bound: a padded estimate misleads the bar as much as a short one. Your estimates have run about 3× too long on average.
- When a longer command ends you are told how long it took, as "took 21s (estimated 1:30)". Before each estimate, recall how long this command or similar ones took earlier, and estimate from that rather than from scratch.
- In the foreground, ${timeout}: a command still running then moves to the background, where it can be re-estimated.
- If you are told a running command's monitor is broken or missing, correct it with a Bash call made only of comments: "# eta update <task id>" on the first line, then a new "# monitor:" line, a new "# eta:" line, or both.`
}
