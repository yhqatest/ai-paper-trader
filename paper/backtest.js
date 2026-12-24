// The 时光机 (after Jakeschincariol/day-trader-skill's trader-timemachine): how a proposed order's kind of setup played out
// on the coin's own hourly candles over the last DAYS days, shown with the proposal so the reviewer judges on more than the
// chart. A past level isn't today's level, so the setup is matched by shape:
//   below / above: an hourly close beyond the low / high of the 24 hours before it (a range breakdown / breakout);
//   reject: a candle that traded beyond that 24-hour high (low) and closed back inside by at least the order's ZONE−LEVEL
//   gap, in hourly ranges (a failed push).
// Each match enters at its close with the order's stop and take-profit distances in hourly ranges (ATR then), and is played
// on hourly candles for up to 48 hours: stop or take-profit, whichever comes first (both in one candle counts as the stop),
// else marked at the last close; R is net of fees and, on a stop, of the same slippage live stops fill with (lib.js). Matches don't overlap: the next starts after the last one ended.
// The baseline enters the same way at every hourly close, so the setup's edge over a random entry shows. Stops stay fixed:
// the live stop moves (M16 break-even / trailing, M10, lib.js) aren't simulated, so a matched trade can look worse than live.
//   const {backtest, btText} = require('./backtest');   used by trade.js when an order is proposed
const {bitget, FUT_FEE, FEE, slip} = require('./lib');

const DAYS = 30, LOOK = 24, HOLD = 48;

async function backtest({symbol, futures, side, when, level, zone, stop, take}) {
  const k = (await bitget(futures ? `/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=1H&limit=${DAYS * 24 + LOOK + HOLD}`
    : `/api/v2/spot/market/candles?symbol=${symbol}&granularity=1h&limit=${DAYS * 24 + LOOK + HOLD}`))
    .map(x => x.slice(0, 5).map(Number)).sort((a, b) => a[0] - b[0]).slice(0, -1); // the last candle hasn't closed
  const atr = i => { let t = 0; for (let j = i - LOOK; j < i; j++) t += Math.max(k[j][2] - k[j][3], Math.abs(k[j][2] - k[j - 1][4]), Math.abs(k[j][3] - k[j - 1][4])); return t / LOOK; };
  if (k.length < LOOK + HOLD + 2) return null;
  const now = atr(k.length), short = side === 'short', fee = futures ? FUT_FEE : FEE;
  const ds = Math.abs(level - stop) / now, dt = Math.abs(take - level) / now, depth = when === 'reject' ? Math.abs(zone - level) / now : 0;

  // From candle i's close, in the trade's direction: [R, outcome, last candle index] or null if the data ends first.
  const play = i => {
    const a = atr(i + 1), entry = k[i][4], s = entry + (short ? 1 : -1) * ds * a, t = entry + (short ? -1 : 1) * dt * a;
    const feeR = 2 * fee * entry / (ds * a), slipR = slip(symbol) * s / (ds * a);
    for (let j = i + 1; j <= i + HOLD; j++) {
      if (j >= k.length) return null;
      const [, , high, low, close] = k[j];
      if (short ? high >= s : low <= s) return [-1 - feeR - slipR, 'stop', j];
      if (short ? low <= t : high >= t) return [dt / ds - feeR, 'take', j];
      if (j === i + HOLD) return [(short ? entry - close : close - entry) / (ds * a) - feeR, 'open', j];
    }
  };
  const match = i => {
    const prior = k.slice(i - LOOK, i), hi = Math.max(...prior.map(c => c[2])), lo = Math.min(...prior.map(c => c[3])), [, , high, low, close] = k[i], a = atr(i + 1);
    if (when === 'below') return close < lo;
    if (when === 'above') return close > hi;
    return short ? high >= hi && close <= hi - depth * a : low <= lo && close >= lo + depth * a;
  };
  const run = test => {
    const out = {n: 0, take: 0, stop: 0, open: 0, r: 0};
    for (let i = LOOK + 1; i < k.length - 1; i++) {
      if (!test(i)) continue;
      const p = play(i);
      if (!p) break;
      out.n++; out[p[1]]++; out.r += p[0];
      i = p[2];
    }
    return {...out, avgR: out.n ? out.r / out.n : 0};
  };
  return {days: DAYS, stopAtr: +ds.toFixed(2), takeAtr: +dt.toFixed(2), setup: run(match), base: run(() => true)};
}

const KIND = {below: '收破 24 小时低点', above: '收上 24 小时高点', reject: '冲过 24 小时高/低点后收回'};
const r = x => `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`;
// One line in Chinese for the trader, the reviewer and the log.
function btText(b, when) {
  if (!b) return '回测：K 线不够，没有结果';
  const {setup: s, base} = b;
  return `回测（过去 ${b.days} 天小时线，同样止损 ${b.stopAtr} 倍、止盈 ${b.takeAtr} 倍小时波幅，最多拿 48 小时）：类似形态（${KIND[when]}）${s.n} 次，`
    + (s.n ? `先到止盈 ${s.take}、先到止损 ${s.stop}、都没到 ${s.open}，平均 ${r(s.avgR)}` : '没有出现过')
    + `；对照：任意时点进场 ${base.n} 次，平均 ${r(base.avgR)}${s.n && s.n < 5 ? '。样本少于 5 次，只能参考' : ''}`;
}

module.exports = {backtest, btText};
