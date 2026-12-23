#!/bin/bash
# Checks the eta plugin against the installed Claude Code with one headless run in a temp folder, and
# removes the folders Claude Code keeps for that run. Run it after each Claude Code update. Exits
# non-zero on any failure.
#   scripts/smoke.sh [model]    (default haiku)
set -u
model="${1:-haiku}"
plugin="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/eta-smoke.XXXXXX")"
cd "$work" || exit 1

cat > count.py <<'PY'
import time

for i in range(1, 13):
    time.sleep(1)
    print(f"{i}/12", flush=True)
PY

prompt='This is an automated test of a plugin. Do exactly these steps and nothing else.
1. Make one Bash call with run_in_background set to true and exactly this command, its two comment lines included:
# eta: 12s
# monitor: grep -oE '"'"'[0-9]+/[0-9]+'"'"' "$OUTPUT" | tail -1
python3 -u count.py
2. Right after, make one Bash call made only of these two comment lines, with <id> replaced by the background task id that step 1 returned:
# eta update <id>
# eta: 14s
3. Use the Agent tool (subagent_type general-purpose) with this prompt: "Make one Bash call with exactly this command, its comment line included: # eta: 2s, then on the next line: echo sub. Then reply done."
4. Make one Bash call with run_in_background set to true, the description "Smoke stop" and exactly this command, its two comment lines included:
# eta: 60s
# monitor: none, a plain wait
sleep 60
Then stop it with the TaskStop tool, passing the task id it returned. If you do not have TaskStop, load it with ToolSearch, query "select:TaskStop".
5. Make one Bash call, not in the background, with timeout set to 3000, the description "Smoke time limit" and exactly this command, its comment line included:
# eta: 2s
sleep 8
6. Wait for the completion notices of steps 1 and 5; do not poll. Then reply with every line you were given that starts with "took " or "eta:", verbatim, and nothing else.'

ETA_DIR="$work/data" ETA_LOG=1 claude -p "$prompt" --model "$model" --plugin-dir "$plugin" --setting-sources project \
  --allowedTools Bash Agent TaskStop --no-session-persistence --output-format json --debug-file "$work/debug.log" \
  > "$work/result.json" 2> "$work/stderr.txt" < /dev/null &
session=$!

failed=0
log='\[eta\] \$\.ui\.log (to debug): '
# claude code removes the commands' output files as the session ends, so copies are kept while it runs
mkdir "$work/outputs"
while kill -0 "$session" 2>/dev/null; do
  sed -n "s/.*${log}background [^ ]* as [^:]*: \(.*\.output\).*/\1/p" "$work/debug.log" 2>/dev/null | while read -r file; do
    cp "$file" "$work/outputs/" 2>/dev/null
  done
  sleep 0.5
done
wait "$session"
check() {
  if [ "$2" = 0 ]; then echo "pass  $1"; else echo "FAIL  $1"; failed=1; fi
}
# the log record of the command Claude gave this description
record() {
  cat "$work"/data/*.jsonl 2>/dev/null | grep "\"description\":\"$1\""
}

echo "Claude Code $(claude --version 2>/dev/null | awk '{print $1; exit}'), model $model"
output="$(sed -n "s/.*${log}background [^ ]* as [^:]*: \(.*\.output\).*/\1/p" "$work/debug.log" | head -1)"
[ -n "$output" ]; check "the background launch result names the output file" $?
tail -c 200 "$work/outputs/$(basename "$output")" 2>/dev/null | grep -q '\[exited with code 0\]'; check "the output file ends with the exit line" $?
grep -q "${log}check [^:]*: passed by call" "$work/debug.log" && ! grep -q "eta@inline tool.run skipped" "$work/debug.log"; check "the monitor is checked by a call of Claude's own, which the plugin answers" $?
grep -q "${log}reading [^:]*: \"[0-9]*/12\" is [0-9.]*% done" "$work/debug.log"; check "a monitor reading is picked up" $?
grep -q "${log}notice [^:]*: took " "$work/debug.log" && grep -q 'took ' "$work/result.json"; check "the completion notice carries the duration line, and Claude saw it" $?
grep -q "${log}call [^ ]* in [^:]*: run" "$work/debug.log"; check "a subagent's call is identified as one" $?
grep -q "${log}correction [^:]*: eta: task [^:]*: it now has a new estimate" "$work/debug.log"; check "a comment-only correction is accepted" $?
stopped="$(record 'Smoke stop' | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')"
record 'Smoke stop' | grep -q '"status":"stopped"' && grep -q "${log}stop ${stopped} by TaskStop" "$work/debug.log"; check "stopping a background command ends its row at once" $?
killed="$(sed -n "s/.*${log}background ${stopped} as [^:]*: \(.*\.output\).*/\1/p" "$work/debug.log")"
tail -c 50 "$work/outputs/$(basename "$killed")" 2>/dev/null | grep -q '\[killed\]'; check "a stopped command's output file ends with the killed line" $?
record 'Smoke time limit' | grep '"background":true' | grep -q '"status":"done"'; check "a command moved to the background by its time limit ends its row when it finishes" $?
name="$(basename "$(ls "$work"/data/*.jsonl 2>/dev/null | head -1)" .jsonl)"
node "$plugin/scripts/review.ts" "${name#????-??-??-}" --dir "$work/data" > "$work/review.txt" 2>&1 && grep -q 'Smoke stop (background' "$work/review.txt"; check "the review script reads the session's log" $?

# claude code keeps a folder per working folder, named after it, in its config and temp folders
slug="$(pwd -P | sed 's/[^A-Za-z0-9]/-/g')"
kept=("$work" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$slug")
if [ -n "$output" ] && [ "$(basename "$(dirname "$(dirname "$(dirname "$output")")")")" = "$slug" ]; then
  kept+=("$(dirname "$(dirname "$(dirname "$output")")")")
fi
if [ "$failed" = 0 ]; then
  rm -rf "${kept[@]}"
else
  printf 'kept for a look: %s\n' "${kept[@]}"
fi
exit "$failed"
