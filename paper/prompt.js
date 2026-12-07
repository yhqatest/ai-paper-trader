// Prints a prompt file with this wallet's mode filled in ({{NAME}} placeholders), for paper/run.sh.
//   MODE=aggressive node paper/prompt.js paper/prompt.md
const fs = require('fs');
const {MODE, DAILY_TARGET, RISK_PER_TRADE, SIDE_RISK, DAILY_LOSS_STOP, MAX_LEVERAGE, MAX_FUT_MARGIN, MAX_WEIGHT} = require('./lib');

const GOAL = {
  aggressive: `This wallet is in **aggressive** mode. The owner's goal is **+${DAILY_TARGET} USDT a day** (market.js shows how far today is from it). The limits are wider than in the other wallet: use them. Put the full risk budget on your best setups, use 3–5x on clean futures setups (higher only when the stop is tight and the liquidation price far beyond it), and look hard for a trade every run instead of waiting for a perfect market. Once today's target is hit, protect it: move stops up and take only A+ setups. Never force a bad trade to reach the target: a −${DAILY_TARGET * 2.5} USDT day takes 2.5 good days to repay.`,
  steady: 'This wallet is the **orders-only** test. It enters only through orders (`trade.js order above|below LEVEL …`); a market buy, long or short is rejected. The question it answers: do entries that wait for an hourly close through a planned level beat the rest? So keep up to 3 orders armed at the levels that matter (breakdowns under support, gold above its range), refresh them when they expire or the chart changes, and size each to the full risk budget. There is no daily target. Exits, stop moves and closes work as usual.',
  normal: '',
};
const REVIEW = {
  aggressive: `This wallet is in aggressive mode, chasing +${DAILY_TARGET} USDT a day, so approve clean setups at the size proposed even when they are not perfect; still reject chases and repeats of losing patterns. When a setup is clean and only the timing is debatable, approve.`,
  steady: 'This wallet is the orders-only test: every entry is an order waiting for an hourly close through a level. Judge whether that level and close would be a clean trade; approve clean orders even when the trigger is a few hours away, since the rules are checked again at the fill.',
  normal: 'When in doubt, reject: a missed trade costs nothing.',
};
const pct = x => `${+(x * 100).toFixed(1)}%`;
const vars = {MODE_GOAL: GOAL[MODE], REVIEW_STANCE: REVIEW[MODE], RISK: pct(RISK_PER_TRADE), SIDE: pct(SIDE_RISK), DAILY_LOSS: pct(DAILY_LOSS_STOP),
  LEVERAGE: MAX_LEVERAGE, FUT_MARGIN: pct(MAX_FUT_MARGIN), WEIGHT: pct(MAX_WEIGHT)};
process.stdout.write(fs.readFileSync(process.argv[2], 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k) => k in vars ? vars[k] : m));
