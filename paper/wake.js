// Decides whether the trader AI runs this time (paper/run.sh); positions are settled every run either way.
// The trader used to run every 15 minutes, but entries only fill on hourly closes and most runs ended in "hold" while
// costing as much as any other (12-09: about 0.58 USD list a run, 150–190 runs a day). Now it runs after each hourly
// close and in between only when something happened:
//   - a stop-loss, take-profit or liquidation, or an order filled, dropped at its trigger or expired, since its last run
//     (the code's own stop moves, M10 / M16 in lib.js, don't wake it: M10 comes with BTC's exit, which does);
//   - a new news brief (paper/news.js);
//   - price within NEAR hourly ranges of an armed order's level (a reject order's zone), at most every GAP;
//   - an open position at least 1R in profit whose stop is not yet past the entry (time to lock it in), at most every GAP.
//   node paper/wake.js        → settles, then exit 0 with the reason if the trader should run, else exit 1 with why not
//   node paper/wake.js ran    → records that the trader ran (paper/run.sh, after a run that finished)
const fs = require('fs');
const path = require('path');
const {loadState, saveState, readLog, settle, tickers, futuresTickers, hourlyAtr} = require('./lib');

const DIR = process.env.STATE_DIR || path.join(__dirname, 'state'), FILE = path.join(DIR, 'wake.json');
const NEWS = process.env.NEWS_FILE || path.join(DIR, 'news.md');
const HOUR = 3600000, NEAR = 0.5, GAP = 30 * 60000;
const go = why => { console.log(why); process.exit(0); };
const quiet = () => { console.log('不用叫醒 AI：这个小时已经看过，之后没有成交、止损止盈、新闻或接近挂单的情况'); process.exit(1); };

(async () => {
  if (process.argv[2] === 'ran') return fs.writeFileSync(FILE, JSON.stringify({last: new Date().toISOString()}) + '\n');
  let last = 0;
  try { last = Date.parse(JSON.parse(fs.readFileSync(FILE, 'utf8')).last) || 0; } catch {}
  const now = Date.now(), state = loadState(), settled = (await settle(state)).filter(l => !l.includes(' funding ') && !l.includes(' auto-stop '));
  saveState(state);
  if (!last) go('第一次按新节奏运行');
  if (Math.floor(last / HOUR) < Math.floor(now / HOUR)) go('新的小时线收盘');
  if (settled.length) go(`仓位被结算：${settled.join('；')}`);
  const since = new Date(last).toISOString();
  const events = readLog().filter(e => e.time > since && (e.trigger || e.action === 'liquidated' || (e.action === 'cancelled' && e.why)));
  if (events.length) go(`挂单或仓位有变化：${events.map(e => `${e.action}${e.trigger ? `（${e.trigger}）` : e.why ? `（${e.why}）` : ''} ${e.symbol}`).join('、')}`);
  const news = fs.existsSync(NEWS) ? Date.parse((fs.readFileSync(NEWS, 'utf8').match(/^<!-- updated (\S+) -->/) || [])[1] || 0) : 0;
  if (news > last) go('新闻简报更新了');
  if (now - last < GAP) quiet();

  const [tk, ftk] = await Promise.all([tickers(), futuresTickers()]);
  for (const o of state.orders) {
    const spot = o.argv[0] === 'buy', price = +((spot ? tk : ftk)[o.symbol]?.lastPr || 0), at = o.when === 'reject' ? o.zone : o.level;
    if (!price) continue;
    const atr = await hourlyAtr(o.symbol, !spot);
    if (Math.abs(price - at) <= NEAR * atr) go(`${o.symbol} 现价 ${price} 离挂单${o.when === 'reject' ? '冲高/下探区' : '触发价'} ${at} 不到 ${NEAR} 倍小时波幅`);
  }
  const held = [
    ...Object.entries(state.futures).map(([s, p]) => [s, p.side, p.entry, p.stop, +(ftk[s]?.lastPr || 0)]),
    ...Object.entries(state.positions).filter(([, p]) => p.stop).map(([s, p]) => [s, 'long', p.cost / p.qty, p.stop, +(tk[s]?.bidPr || 0)]),
  ];
  for (const [s, side, entry, stop, price] of held) {
    const d = side === 'short' ? -1 : 1, locked = d * (stop - entry) >= 0;
    if (price && !locked && d * (price - entry) >= Math.abs(entry - stop)) go(`${s} 盈利已超过 1R，止损还没移到保本`);
  }
  quiet();
})().catch(e => { console.error(e.message); process.exit(0); }); // on an error, let the trader run rather than miss something
