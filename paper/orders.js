// Fills the wallet's armed orders (placed with `trade.js order …` and approved by the reviewer), run by paper/run.sh
// before the trader. An order fills once an hourly candle that closed after it was placed closed past its level
// (above: close ≥ level, below: close ≤ level; reject: back past the level after price reached the zone, see orderTrigger
// in lib.js), at the live price through trade.js, so every rule is checked again (reward:risk at FILL_REWARD_RISK);
// if one fails (the pre-trade gate, paper/risk.js; the kill switch too), or the order expires first (ORDER_HOURS, extended by
// `trade.js amend`), it is dropped and logged as cancelled.
// An untriggered order is also dropped once the last two hourly closes were both more than FAR_ATR hourly ranges from its
// trigger, and a trigger candle with loud volume (≥VOLUME_X) fills at reduced risk (trade.js, ORDER_LOUD).
// The trader kept writing triggers ("close back under 60,000 → short") and then, a run later, finding a new reason
// not to take them; an order takes the decision when the plan is made.
//   node paper/orders.js
const {spawnSync} = require('child_process');
const {FAR_ATR, loadState, saveState, appendLog, bitget, orderTrigger, orderWhen, utc8} = require('./lib');
const {staleOrder, isLoud} = require('./risk');
const HOUR = 3600000;

(async () => {
  const state = loadState(), now = Date.now();
  if (!state.orders.length) return console.log('No orders armed.');
  for (const o of [...state.orders]) {
    // why: expired, or triggered (its hourly close was reached but a rule failed at the fill); the levels go along for paper/replay.js.
    const drop = (reason, why) => {
      const s = loadState();
      s.orders = s.orders.filter(x => !(x.symbol === o.symbol && x.placed === o.placed));
      saveState(s);
      const {side, when, zone, level, stop, take, qty, risk, placed} = o;
      appendLog({action: 'cancelled', symbol: o.symbol, side, when, zone, level, stop, take, qty, risk, placed, why, reason});
      console.log(`${o.symbol}: cancelled — ${reason}`);
    };
    const spot = o.argv[0] === 'buy', placed = Date.parse(o.placed);
    // An amended order still counts from when it was placed, so a reject order's touch of the zone can be days back
    // (1,000 hours, Bitget's most per request, is about 41 days).
    const k = await bitget(spot ? `/api/v2/spot/market/candles?symbol=${o.symbol}&granularity=1h&limit=1000`
      : `/api/v2/mix/market/candles?symbol=${o.symbol}&productType=USDT-FUTURES&granularity=1H&limit=1000`);
    const c = k.map(x => x.slice(0, 6).map(Number)).sort((a, b) => a[0] - b[0]), hit = orderTrigger(o, c, placed, now);
    if (!hit) {
      // Expired, or too far from the price (risk.js staleOrder).
      const closed = c.filter(x => x[0] + HOUR <= now), atr = range(closed.slice(-25)), stale = staleOrder(o, closed, atr, now);
      if (stale?.why === 'expired') drop(`挂单 ${orderText(o)} 到期没有触发，作废`, 'expired');
      else if (stale?.why === 'far') drop(`挂单 ${orderText(o)} 离价太远，自动撤单：最近两根小时线收 ${stale.closes.join('、')}，离${o.when === 'reject' ? '冲高区' : '触发价'} ${stale.at} 都超过 ${FAR_ATR} 倍小时波幅（${(FAR_ATR * atr).toPrecision(4)}）；在离价 2 倍波幅内的合格位置重挂`, 'far');
      else console.log(`${o.symbol}: waiting for ${orderWhen(o)}`);
      continue;
    }
    // The trigger candle's volume against the 24 hours before it (as paper/replay.js measures it).
    const i = c.findIndex(x => x[0] + HOUR === hit.time), prior = c.slice(Math.max(0, i - 24), i);
    const ratio = i >= 12 ? c[i][5] / (prior.reduce((a, x) => a + x[5], 0) / prior.length) : 0;
    const why = `挂单触发（${utc8(hit.time)} 小时线收在 ${hit.price}，${orderWhen(o)}${isLoud(ratio) ? `，触发K线放量 ${ratio.toFixed(2)} 倍` : ''}）：`;
    const argv = [...o.argv.slice(0, -1), why + o.argv.at(-1)], env = {...process.env, ORDER_FILL: '1', ORDER_LEVEL: String(o.level), ORDER_WHEN: o.when, ORDER_LOUD: ratio.toFixed(2)};
    delete env.PROPOSALS_FILE;
    const r = spawnSync(process.execPath, [require.resolve('./trade.js'), ...argv], {env, encoding: 'utf8'});
    if (r.status === 0) {
      const s = loadState();
      s.orders = s.orders.filter(x => !(x.symbol === o.symbol && x.placed === o.placed));
      saveState(s);
      process.stdout.write(`${o.symbol}: filled — ${r.stdout}`);
    } else drop(`挂单 ${orderText(o)} 已触发，但成交时规则没通过：${(r.stderr || r.stdout).replace(/^REJECTED: /, '').trim()}`, 'triggered');
  }
})().catch(e => { console.error(e.message); process.exit(1); });

// Average hourly true range of candles [time, open, high, low, close, …], oldest first (as lib.js hourlyAtr).
function range(c) {
  const tr = c.slice(1).map(([, , h, l], i) => Math.max(h - l, Math.abs(h - c[i][4]), Math.abs(l - c[i][4])));
  return tr.reduce((a, b) => a + b, 0) / tr.length;
}
function orderText(o) {
  return `${o.side === 'short' ? '空' : o.argv[0] === 'buy' ? '买' : '多'} ${o.symbol} ${orderWhen(o)}`;
}
