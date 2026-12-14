// Fills the wallet's armed orders (placed with `trade.js order …` and approved by the reviewer), run by paper/run.sh
// before the trader. An order fills once an hourly candle that closed after it was placed closed past its level
// (above: close ≥ level, below: close ≤ level; reject: back past the level after price reached the zone, see orderTrigger
// in lib.js), at the live price through trade.js, so every rule is checked again (reward:risk at FILL_REWARD_RISK);
// if one fails, or the order expires first (ORDER_HOURS, extended by `trade.js amend`), it is dropped and logged as cancelled.
// The trader kept writing triggers ("close back under 60,000 → short") and then, a run later, finding a new reason
// not to take them; an order takes the decision when the plan is made.
//   node paper/orders.js
const {spawnSync} = require('child_process');
const {loadState, saveState, appendLog, bitget, orderTrigger, orderWhen, utc8} = require('./lib');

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
    const hit = orderTrigger(o, k.map(x => x.slice(0, 5).map(Number)).sort((a, b) => a[0] - b[0]), placed, now);
    if (!hit) {
      if (now >= Date.parse(o.expires)) drop(`挂单 ${orderText(o)} 到期没有触发，作废`, 'expired');
      else console.log(`${o.symbol}: waiting for ${orderWhen(o)}`);
      continue;
    }
    const why = `挂单触发（${utc8(hit.time)} 小时线收在 ${hit.price}，${orderWhen(o)}）：`;
    const argv = [...o.argv.slice(0, -1), why + o.argv.at(-1)], env = {...process.env, ORDER_FILL: '1', ORDER_LEVEL: String(o.level), ORDER_WHEN: o.when};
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
  return `${o.side === 'short' ? '空' : o.argv[0] === 'buy' ? '买' : '多'} ${o.symbol} ${orderWhen(o)}`;
}
