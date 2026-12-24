// Writes the wallet's golive.json at the end of each run (paper/run.sh), for paper.html's 真钱试运行 card: whether the
// current rule set has earned a small real-money trial.
//   node paper/golive.js
// Why: the rules used to change every few days, so no rule set ever ran long enough to judge. The rules are now frozen
// until RULES_FROZEN_UNTIL (lib.js) and this file grades the one rule version on its own record: the window starts at the
// first log line written under the current RULE_VERSION (a version change restarts it) and runs to now. The status stays
// collecting until it has both 28 days and 30 closed trades, then is pass only if every check holds.
// Closed trades = log lines with a pnl (spot sells, futures closes, liquidations), as record() in lib.js.
const fs = require('fs');
const path = require('path');
const lib = require('./lib'), {RULE_VERSION, START_CASH, readLog, loadState} = lib;

const DIR = process.env.STATE_DIR || path.join(__dirname, 'state'), DAY = 864e5, HOUR = 36e5;
const FROZEN = lib.RULES_FROZEN_UNTIL || '2027-01-21';
const utc8day = ms => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
const round = (x, d = 2) => x == null || !isFinite(x) ? null : +x.toFixed(d);
const sum = a => a.reduce((t, e) => t + e.pnl, 0);

const log = readLog(), now = Date.now(), first = log.findIndex(e => e.rule_version === RULE_VERSION);
const win = first < 0 ? [] : log.slice(first), since = first < 0 ? now : Date.parse(log[first].time);
const closed = win.filter(e => e.pnl != null), wins = closed.filter(e => e.pnl > 0), losses = closed.filter(e => e.pnl <= 0);

const days = (now - since) / DAY;
// No losing trade leaves the profit factor undefined (null); with wins only it still passes.
const gw = sum(wins), gl = -sum(losses), pf = gl > 0 ? gw / gl : null;
// Net P&L without the best UTC+8 day: a record that is one lucky day isn't a strategy.
const byDay = {};
for (const e of closed) byDay[utc8day(Date.parse(e.time))] = (byDay[utc8day(Date.parse(e.time))] || 0) + e.pnl;
const dayPnl = Object.values(byDay), exBest = dayPnl.length ? sum(closed) - Math.max(...dayPnl) : null;
// Max drawdown of realized equity: the starting cash plus every pnl before the window, then trade by trade, as a share of
// the peak. Open positions aren't marked; a loss counts when it is closed.
let eq = (loadState().start || START_CASH) + sum(log.slice(0, Math.max(first, 0)).filter(e => e.pnl != null)), peak = eq, dd = 0;
for (const e of closed) { eq += e.pnl; peak = Math.max(peak, eq); dd = Math.max(dd, (peak - eq) / peak); }
// Fill rate: entries filled from an order / orders placed. An amended order is logged again (amended: true) but is the
// same order, so it isn't counted twice.
const placed = win.filter(e => e.action === 'order' && !e.amended).length;
const filled = win.filter(e => ['buy', 'long', 'short'].includes(e.action) && e.trigger === 'order').length;
// Uptime: the longest stretch with no log line, up to now. A skipped or failed run leaves no line, and every run that wakes
// the trader logs at least one decision (run.sh adds a hold line otherwise), so the hourly decision lines show the gaps;
// the 15-minute code-only turns write health.json but no log line, so they can't shorten a gap here.
const times = win.map(e => Date.parse(e.time)).concat(first < 0 ? [] : [now]);
const gap = times.length > 1 ? Math.max(...times.slice(1).map((t, i) => t - times[i])) / HOUR : null;

// A value that can't be computed yet (no trades, no orders) is null and never ok, except the profit factor with wins only.
const check = (key, label, value, target, ok) => ({key, label, value, target, ok: !!ok});
const has = closed.length > 0;
const checks = [
  check('days', '规则版本已运行天数', round(days, 1), '≥ 28 天', days >= 28),
  check('trades', '已平仓交易笔数', closed.length, '≥ 30 笔', closed.length >= 30),
  check('pf', '盈亏比（总盈利 ÷ 总亏损）', round(pf), '≥ 1.3', pf == null ? gw > 0 : pf >= 1.3),
  check('ex_best_day', '去掉最赚的一天后净盈亏（USDT）', round(exBest), '> 0 USDT', exBest != null && exBest > 0),
  check('max_dd', '已实现资金最大回撤（%）', has ? round(dd * 100, 1) : null, '≤ 10%', has && dd <= 0.1),
  check('fill_rate', '挂单成交率（%）', placed ? round(filled / placed * 100, 1) : null, '≥ 25%', placed && filled / placed >= 0.25),
  check('uptime', '最长断档（小时）', round(gap, 1), '≤ 3 小时', gap != null && gap <= 3),
];
// Engineering checks for real money (value 1 = done, 0 = not, null = couldn't tell; ok only at 1):
//   risk_gate: paper/risk.js, the one risk gate every entry passes, loads and exports a check function.
//   exchange_stops / reconcile: live/test.js against its local Bitget mock (no network, no keys, ~2 s): stops and takes held
//   at the exchange and moved there (exchange_stops), startup reconciliation with HALT (reconcile). live/ is kept in a private
//   repo, not this public one: where it is absent these two checks are left out, not counted as failed.
const riskGate = (() => {
  try {
    const m = require('./risk');
    return typeof m === 'function' || typeof m?.check === 'function' || Object.entries(m || {}).some(([k, f]) => /check/i.test(k) && typeof f === 'function') ? 1 : 0;
  } catch { return fs.existsSync(path.join(__dirname, 'risk.js')) ? 0 : null; }
})();
const liveTest = path.join(__dirname, '..', 'live', 'test.js');
const liveTests = !fs.existsSync(liveTest) ? undefined : (() => {
  try {
    const r = require('child_process').spawnSync(process.execPath, [liveTest, '--json'], {encoding: 'utf8', timeout: 30000});
    return JSON.parse(r.stdout.trim().split('\n').at(-1)).results;
  } catch { return null; }
})();
const tagged = tag => { const t = liveTests?.filter(r => r.tags.includes(tag)); return t?.length ? (t.every(r => r.ok) ? 1 : 0) : null; };
const stops = tagged('exchange_stops'), recon = tagged('reconcile');
checks.push(
  check('risk_gate', '统一风控', riskGate, '已完成', riskGate === 1),
  ...liveTests === undefined ? [] : [
    check('exchange_stops', '止损挂在交易所', stops, '已完成', stops === 1),
    check('reconcile', '启动对账', recon, '已完成', recon === 1),
  ],
);
const ok = k => checks.find(c => c.key === k).ok, failed = checks.filter(c => !c.ok);
const status = !ok('days') || !ok('trades') ? 'collecting' : failed.length ? 'fail' : 'pass';
const earliest = utc8day(since + 28 * DAY);
const summary = {
  collecting: `规则 ${RULE_VERSION} 还在积累记录：已跑 ${Math.floor(days)} 天、平仓 ${closed.length} 笔，最早 ${earliest} 出结论（要满 28 天且 30 笔）`,
  pass: `规则 ${RULE_VERSION} 跑满 ${Math.floor(days)} 天、${closed.length} 笔，${checks.length} 项检查全部通过`,
  fail: `规则 ${RULE_VERSION} 已够天数和笔数，但没过：${failed.map(c => c.label).join('、')}`,
}[status];

const out = {rule_version: RULE_VERSION, since: new Date(since).toISOString(), frozen_until: FROZEN, checked_at: new Date(now).toISOString(), status,
  earliest, checks, summary, next: '可以开始真钱小额试运行：200 USDT、每笔风险减半，跑满 4 周再决定加不加钱'};
fs.mkdirSync(DIR, {recursive: true});
fs.writeFileSync(path.join(DIR, 'golive.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`golive: ${status} — ${summary}`);
