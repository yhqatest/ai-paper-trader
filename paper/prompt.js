// Prints a prompt file with this wallet's mode filled in ({{NAME}} placeholders), for paper/run.sh.
//   MODE=aggressive node paper/prompt.js paper/prompt.md
const fs = require('fs');
const {MODE, DAILY_TARGET, RISK_PER_TRADE, SIDE_RISK, DAILY_LOSS_STOP, MAX_LEVERAGE, MAX_FUT_MARGIN, MAX_WEIGHT} = require('./lib');

const GOAL = {
  aggressive: `This wallet is in **aggressive** mode. The owner's goal is **+${DAILY_TARGET} USDT a day** (market.js shows how far today is from it). The limits are wider than in the other wallet: use them. Put the full risk budget on your best setups, use 3–5x on clean futures setups (higher only when the stop is tight and the liquidation price far beyond it), and look hard for a trade every run instead of waiting for a perfect market. Once today's target is hit, protect it: move stops up and take only A+ setups. Never force a bad trade to reach the target: a −${DAILY_TARGET * 2.5} USDT day takes 2.5 good days to repay.`,
  steady: 'This wallet is in **steady** mode. The goal is slow, steady growth with small drawdowns, ahead of holding BTC; there is no daily target. Trade only clean setups, prefer spot or 1–2x futures, and holding cash is fine when nothing is clean.',
  normal: '',
};
const REVIEW = {
  aggressive: `This wallet is in aggressive mode, chasing +${DAILY_TARGET} USDT a day, so approve clean setups at the size proposed even when they are not perfect; still reject chases and repeats of losing patterns. When a setup is clean and only the timing is debatable, approve.`,
  steady: 'This wallet is in steady mode: small, careful gains matter more than catching every move. When in doubt, reject: a missed trade costs nothing.',
  normal: 'When in doubt, reject: a missed trade costs nothing.',
};
const pct = x => `${+(x * 100).toFixed(1)}%`;
const vars = {MODE_GOAL: GOAL[MODE], REVIEW_STANCE: REVIEW[MODE], RISK: pct(RISK_PER_TRADE), SIDE: pct(SIDE_RISK), DAILY_LOSS: pct(DAILY_LOSS_STOP),
  LEVERAGE: MAX_LEVERAGE, FUT_MARGIN: pct(MAX_FUT_MARGIN), WEIGHT: pct(MAX_WEIGHT)};
process.stdout.write(fs.readFileSync(process.argv[2], 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k) => k in vars ? vars[k] : m));
