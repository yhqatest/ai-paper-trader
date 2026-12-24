#!/usr/bin/env bash
# One wallet's turn in CI: the daily review if it is due, armed orders whose trigger closed (paper/orders.js), then, when
# paper/wake.js says so (after each hourly close, or when something happened), the trader, the reviewer for any proposed
# entries, the replay of trades not taken (paper/replay.js) and a hold line if the run recorded no decision; and always
# health.json / experiment.json (paper/health.js), golive.json (paper/golive.js: has this rule version earned a real-money
# trial?) and the mistake ledger's code checks (paper/mistakes.js). Each wallet is its own AI with its own state, log and lessons.
#   paper/run.sh NAME STATE_DIR      (env: CLAUDE_CODE_OAUTH_TOKEN, RUN_ID; MODE aggressive/steady; START_CASH for a new wallet)
# The prompts get the wallet's mode and limits filled in by paper/prompt.js.
# Leaves the run's summary line in summary-NAME.txt for the commit message. A failed step doesn't stop the rest.
set -u
NAME=$1
export STATE_DIR=$2 PROPOSALS_FILE=$PWD/proposals-$NAME.jsonl
rm -f "$PROPOSALS_FILE"
mkdir -p "$STATE_DIR"
# File tools are denied outright (the allow lists below are the only way to act); WebFetch, where allowed, can still
# read any URL (residual risk: prompt injection from fetched pages).
opus() { claude -p "$(node paper/prompt.js "$1")" --model opus --disallowedTools Read Grep Glob Edit Write NotebookEdit --allowedTools "${@:2}"; }

if [ -s "$STATE_DIR/log.jsonl" ] && node paper/lessons.js due; then
  echo "::group::$NAME daily review"
  opus paper/daily-review.md "Bash(node paper/lessons.js:*)" "Bash(node paper/market.js:*)" "Bash(node paper/mistakes.js:*)" | tee "lessons-$NAME.log"
  echo "::endgroup::"
fi

echo "::group::$NAME orders"
node paper/orders.js
echo "::endgroup::"
# The mistake ledger's code checks (paper/mistakes.js): repeats of known mistakes found in the log (M08, M10, M16), for
# paper.html. M16 reads Bitget's hourly candles; if that fails it tries again next turn.
node paper/mistakes.js scan

# The trader runs after each hourly close and in between only when something happened (paper/wake.js, which also
# settles positions); otherwise this turn is code only: settle, fill orders, write health.
WAKE=$(node paper/wake.js); WOKE=$?
echo "wake: $WAKE"
REASON="" SUMMARY=""
if [ "$WOKE" = 0 ]; then
  echo "::group::$NAME trader"
  export WAKE_REASON="$WAKE"
  opus paper/prompt.md "Bash(node paper/market.js:*)" "Bash(node paper/trade.js:*)" "WebSearch" "WebFetch" | tee "claude-$NAME.log"
  TRADER=${PIPESTATUS[0]}
  echo "::endgroup::"
  # Recorded only after a finished run, so a failed one is retried 15 minutes later.
  [ "$TRADER" = 0 ] && node paper/wake.js ran

  if [ -s "$PROPOSALS_FILE" ]; then
    echo "::group::$NAME reviewer"
    opus paper/review.md "Bash(node paper/review.js:*)" "Bash(node paper/market.js:*)" | tee "review-$NAME.log"
    echo "::endgroup::"
    # Anything the reviewer left undecided is dropped, and logged so the trader knows.
    node -e '
      const fs = require("fs"), {appendLog} = require("./paper/lib");
      for (const p of fs.readFileSync(process.env.PROPOSALS_FILE, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse))
        if (p.decided !== "approve" && p.decided !== "reject")
          appendLog({action: "rejected", symbol: p.symbol, side: p.side || (p.argv[0] === "short" ? "short" : "long"), ...p.plan, reason: `审核没有处理，作废（原计划：${p.argv.at(-1)}）`});'
  fi

  # Play out the roads not taken (early exits, rejections, cancelled orders) for paper.html's 复盘; no AI involved.
  node paper/replay.js

  # The prompt asks for a last line starting with 总结：; fall back to the last line if it is missing.
  SUMMARY=$(grep '总结：' "claude-$NAME.log" | tail -1 | sed 's/.*总结：[[:space:]]*//')
  [ -n "$SUMMARY" ] || SUMMARY=$(grep -v '^[[:space:]]*$' "claude-$NAME.log" | tail -1)
  REVIEW=$(grep -h '审核：' "review-$NAME.log" 2>/dev/null | tail -1 | sed 's/.*审核：[[:space:]]*//')
  [ -z "$REVIEW" ] || SUMMARY="$SUMMARY ｜审核：$REVIEW"
  # What went wrong this run, if anything, for health.json: the trader failing, or deciding nothing on record.
  [ "$TRADER" = 0 ] || REASON="交易 AI 异常退出（退出码 ${TRADER}）"
  node -e 'const {readLog} = require("./paper/lib"); process.exit(readLog().some(e => e.run === process.env.RUN_ID && e.action !== "gold") ? 0 : 1)' \
    || REASON="${REASON:+${REASON}；}这一轮 AI 没有记录决定"
  # A run that decided nothing on record (Claude sometimes forgets `trade.js hold`) still gets a hold line.
  SUMMARY="$SUMMARY" node -e '
    const {readLog, appendLog} = require("./paper/lib"), run = process.env.RUN_ID;
    if (!readLog().some(e => e.run === run && e.action !== "gold")) appendLog({action: "hold", reason: process.env.SUMMARY || "这一轮没有记录决定"});'
else
  SUMMARY="AI 没有运行（${WAKE}）"
fi
echo "$SUMMARY" > "summary-$NAME.txt"
AI_RAN=$([ "$WOKE" = 0 ] && echo 1 || echo 0) WAKE_REASON="$WAKE" node paper/health.js "$REASON"
# The go-live check of the current rule version over its whole run so far, for paper.html (paper/golive.js).
node paper/golive.js
