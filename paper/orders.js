// Fills the wallet's armed orders (placed with `trade.js order …` and approved by the reviewer), run by paper/run.sh
// before the trader. An order fills once an hourly candle that closed after it was placed closed past its level
// (above: close ≥ level, below: close ≤ level), at the live price through trade.js, so every rule is checked again;
// if one fails, or ORDER_HOURS pass first, the order is dropped and logged as cancelled.
// The trader kept writing triggers ("close back under 60,000 → short") and then, a run later, finding a new reason
// not to take them; an order takes the decision when the plan is made.
//   node paper/orders.js
const {spawnSync} = require('child_process');
const {loadState, saveState, appendLog, bitget, utc8} = require('./lib');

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
      const {side, when, level, stop, take, qty, risk, placed} = o;
      appendLog({action: 'cancelled', symbol: o.symbol, side, when, level, stop, take, qty, risk, placed, why, reason});
      console.log(`${o.symbol}: cancelled — ${reason}`);
    };
    const spot = o.argv[0] === 'buy', placed = Date.parse(o.placed);
    const k = await bitget(spot ? `/api/v2/spot/market/candles?symbol=${o.symbol}&granularity=1h&limit=24`
      : `/api/v2/mix/market/candles?symbol=${o.symbol}&productType=USDT-FUTURES&granularity=1H&limit=24`);
    const hit = k.map(x => [+x[0], +x[4]]).sort((a, b) => a[0] - b[0])
      .find(([t, c]) => t + HOUR > placed && t + HOUR <= now && (o.when === 'above' ? c >= o.level : c <= o.level));
    if (!hit) {
      if (now >= Date.parse(o.expires)) drop(`挂单 ${orderText(o)} 到期没有触发，作废`, 'expired');
      else console.log(`${o.symbol}: waiting for an hourly close ${o.when} ${o.level}`);
      continue;
    }
    const why = `挂单触发（${utc8(hit[0] + HOUR)} 小时线收在 ${hit[1]}，${o.when === 'above' ? '≥' : '≤'} ${o.level}）：`;
    const argv = [...o.argv.slice(0, -1), why + o.argv.at(-1)], env = {...process.env, ORDER_FILL: '1'};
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

function orderText(o) {
  return `${o.side === 'short' ? '空' : o.argv[0] === 'buy' ? '买' : '多'} ${o.symbol} 小时线收${o.when === 'above' ? '上' : '下'} ${o.level}`;
}
