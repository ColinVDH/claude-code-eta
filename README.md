# eta

Progress bars for the shell commands Claude Code runs. You can see how far along a build, test run or script is, and how long it has left, without asking Claude.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Claude Code 2.1.352 or later](https://img.shields.io/badge/Claude%20Code-2.1.352%2B-d97757)
![macOS and Linux](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey)

![Claude Code running three commands at once, each with a progress bar under the prompt](docs/demo.gif)

<sub>A real session, sped up. It took about two and a half minutes.</sub>

## Install

In Claude Code:

```
/plugin install eta --marketplace ColinVDH/claude-code-eta
```

The bars appear under the prompt, with nothing else to set up.

## Reading the bars

```
Build the index          ███▓░░░░░░  140/500 · 7:50, 14:11 left
Run the topic API tests  ▓▓▓▓▓▓░░░░  0:24 / ~0:40
Lint the project         ▓▓▓▓▓▓▓▓▓░  0:55 / ~0:40 · 0:15 over
```

The solid part of a bar is measured progress, and the light part is a prediction since the last reading. If a bar is all light, nothing has been measured and it follows Claude's estimate. A `~` marks a time that rests on the estimate.

Commands with no expected end, such as a dev server, aren't shown.

## How it works

Claude starts every command with a time estimate. For a long one it also writes a monitor, a shell snippet that reads the command's progress:

```bash
# eta: 1200s
# monitor: grep -oE '[0-9]+/[0-9]+' "$OUTPUT" | tail -1
./run_eval.sh
```

Long commands run in the background, where the plugin runs the monitor about once a second and draws the bar. If a monitor reads nothing or a command seems stuck, the plugin tells Claude, which can fix the monitor or the estimate while the command keeps running.

The plugin refuses a call with no estimate and tells Claude how to fix it. It also tells Claude how long each longer command took, so later estimates can improve. The instructions for all this add about 800 tokens to Claude's context.

## Settings

Change these in `/config`.

| Setting | Default | What it does |
|---|---|---|
| `display` | `statusline` | Where bars show: under the prompt (`statusline`), above it (`band`), or in their own panel (`pane`, needs 144+ columns) |
| `showAfterSeconds` | `30` | How long a command runs before its bar appears. Commands expected to take at least this long show it right away |
| `monitorAfterSeconds` | `120` | Commands expected to take longer than this must run in the background, with a monitor if their progress can be measured |
| `enforce` | on | Refuse commands that lack a required estimate or monitor. When off, commands with no estimate run without a bar |
| `skipShortEstimates` | off | Let foreground commands run with no estimate. Claude is still told to give one if a command might be slow |

## Permissions and other plugins

Claude writes the monitors, so Claude Code's permission checks apply to them like any other command. If a monitor is refused, its command still runs, with an estimated bar.

eta may clash with other plugins that hook Bash calls.

## Development

```bash
claude plugin test .                 # unit tests
node --test tests/scripts.check.mjs  # the report and review scripts
scripts/smoke.sh                     # a real session; run after each Claude Code update
```

Set `ETA_LOG=1` to keep a log per session in `~/.local/state/claude-eta`. Logs can include lines of command output. Two scripts read them, and need Node 23.6 or newer:

```bash
node scripts/report.ts                # summary of recent sessions
node scripts/review.ts <session id>   # one session in full
```

## License

[MIT](LICENSE)
