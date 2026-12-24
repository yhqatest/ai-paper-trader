// Prints a prompt file with this wallet's mode filled in ({{NAME}} placeholders), for paper/run.sh.
//   MODE=aggressive node paper/prompt.js paper/prompt.md
const fs = require('fs');
const {MODE, DAILY_TARGET, RISK_PER_TRADE, SIDE_RISK, DAILY_LOSS_STOP, DAILY_RISK, MAX_LEVERAGE, MAX_FUT_MARGIN, MAX_WEIGHT} = require('./lib');

const GOAL = {
  aggressive: `This wallet is in **aggressive** mode. The owner's goal is **+${DAILY_TARGET} USDT a day** (market.js shows how far today is from it). The limits are wider than in the other wallet: use them. Put the full risk budget on your best setups, use 3–5x on clean futures setups (higher only when the stop is tight and the liquidation price far beyond it), and keep orders armed at the levels that matter every run instead of waiting for a perfect market. Once today's target is hit, protect it: move stops up and take only A+ setups. Never force a bad trade to reach the target: a −${DAILY_TARGET * 2.5} USDT day takes 2.5 good days to repay.`,
  steady: 'This wallet is the **small, steady** one: like the other wallet it enters only through orders, but at a smaller risk per trade and lower leverage, so the two show whether sizing up pays. Keep up to 3 orders armed at the levels that matter (breakdowns under support, gold above its range), refresh them when they expire or the chart changes, and size each to the full risk budget. There is no daily target. Exits, stop moves and closes work as usual.',
  // No daily target (DAILY_TARGET 0): chasing +20 a day sized every entry near the cap and lost about 5 USDT a day from 12-16.
  trial: 'This wallet is in **trial** mode (试运行): a 4-week evaluation before going live, at a smaller risk per trade and lower leverage. There is **no daily target**: judge each day by whether the trades you took were clean, not by the day\'s P&L. Keep up to 3 orders armed at levels price can reach (within 2 hourly ranges), size each to the risk budget, and skip a day rather than force a trade. The rules are frozen during the trial, so don\'t ask for rule changes; note what you would change in the hold reason instead.',
  normal: '',
};
const REVIEW = {
  aggressive: `This wallet is in aggressive mode, chasing +${DAILY_TARGET} USDT a day, so approve clean setups at the size proposed even when they are not perfect; still reject chases and repeats of losing patterns. When a setup is clean and only the timing is debatable, approve.`,
  steady: 'This is the small, steady wallet: every entry is an order waiting for an hourly close through a level. Judge whether that level and close would be a clean trade; approve clean orders even when the trigger is a few hours away, since the rules are checked again at the fill.',
  trial: 'This wallet is in its go-live trial, with no daily target: approve only clean setups at levels price can reach; when in doubt, reject: a missed trade costs nothing.',
  normal: 'When in doubt, reject: a missed trade costs nothing.',
};
const pct = x => `${+(x * 100).toFixed(1)}%`;
const vars = {MODE_GOAL: GOAL[MODE] ?? '', REVIEW_STANCE: REVIEW[MODE] ?? '', RISK: pct(RISK_PER_TRADE), SIDE: pct(SIDE_RISK), DAILY_LOSS: pct(DAILY_LOSS_STOP), DAILY_RISK: pct(DAILY_RISK),
  LEVERAGE: MAX_LEVERAGE, FUT_MARGIN: pct(MAX_FUT_MARGIN), WEIGHT: pct(MAX_WEIGHT)};
process.stdout.write(fs.readFileSync(process.argv[2], 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k) => k in vars ? vars[k] : m));
