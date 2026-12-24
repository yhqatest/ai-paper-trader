// Writes the wallet's golive.json at the end of each run (paper/run.sh), for paper.html's 真钱试运行 card: whether the
// current rule set has earned a small real-money trial.
//   node paper/golive.js
// Why: the rules used to change every few days, so no rule set ever ran long enough to judge. The rules are now frozen
// until RULES_FROZEN_UNTIL (lib.js) and this file grades the one rule version on its own record: the window starts at the
// first log line written under the current RULE_VERSION (a version change restarts it) and runs to now.
// The verdict is final only once the freeze is over (RULES_FROZEN_UNTIL 00:00 UTC+8, and at least 28 days in): it is
// worked out once then, stamped decided_at and kept on every later run (a later loss or win doesn't flip it). Before that
// the status is collecting (no trade yet), on_track (every check other than days and trades holds so far) or off_track,
// never pass. At the decision it is pass only if every check holds, trades (≥30) included; otherwise fail.
// A trade is one position, entry to its last exit (a position closed in parts is one trade), and counts only if it was
// opened under the current rule version: a position from an older version that closes inside the window is left out.
// Open positions of the window are marked at their last price (state p.mark, written by settle), or at their stop when
// there is none, and count in the drawdown and the net result.
const fs = require('fs');
const path = require('path');
const lib = require('./lib'), {RULE_VERSION, START_CASH, FEE, FUT_FEE, readLog, loadState} = lib;

const DIR = process.env.STATE_DIR || path.join(__dirname, 'state'), FILE = path.join(DIR, 'golive.json'), DAY = 864e5, HOUR = 36e5;
const FROZEN = lib.RULES_FROZEN_UNTIL || '2027-01-21';
const utc8day = ms => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
const round = (x, d = 2) => x == null || !isFinite(x) ? null : +x.toFixed(d);
const sum = a => a.reduce((t, e) => t + e.pnl, 0);

const log = readLog(), state = loadState(), now = Date.now(), first = log.findIndex(e => e.rule_version === RULE_VERSION);
const win = first < 0 ? [] : log.slice(first), since = first < 0 ? now : Date.parse(log[first].time);

// Positions from the log: an entry opens one (a further entry on the same coin and side adds to it), exits take quantity
// off it until it is flat or liquidated. kind = spot, long or short.
const ENTRY = ['buy', 'long', 'short'], EXIT = ['sell', 'close', 'liquidated'];
const kindOf = e => e.action === 'buy' || e.action === 'sell' ? 'spot' : ENTRY.includes(e.action) ? e.action : e.side;
const held = (sym, kind) => kind === 'spot' ? state.positions[sym] : state.futures[sym]?.side === kind ? state.futures[sym] : null;
const open = {}, trades = [];
for (const e of log) {
  if (!e.symbol || (!ENTRY.includes(e.action) && !EXIT.includes(e.action))) continue;
  const k = `${e.symbol}|${kindOf(e)}`;
  if (ENTRY.includes(e.action)) {
    if (open[k]) { open[k].qty += e.qty; open[k].bought += e.qty; } else open[k] = {symbol: e.symbol, kind: kindOf(e), opened: e.time, rv: e.rule_version, qty: e.qty, bought: e.qty, exits: []};
    continue;
  }
  if (e.pnl == null) continue;
  // An exit with no entry on record (from before the log, or a close logged twice) is a trade of its own with no version.
  const t = open[k] || {symbol: e.symbol, kind: kindOf(e), opened: null, rv: null, qty: e.qty, bought: e.qty, exits: []};
  t.exits.push(e); t.qty -= e.qty;
  if (e.action === 'liquidated' || t.qty <= t.bought * 1e-6) { trades.push(t); delete open[k]; } else open[k] = t;
}
// A position the log still has open but the state no longer holds (rounding dust) is closed.
for (const [k, t] of Object.entries(open)) if (!held(t.symbol, t.kind)) { trades.push(t); delete open[k]; }
const inWindow = t => t.rv === RULE_VERSION && Date.parse(t.opened) >= since;
const closed = trades.filter(inWindow).map(t => ({...t, pnl: sum(t.exits), time: t.exits.at(-1).time}))
  .sort((a, b) => a.time.localeCompare(b.time));
const wins = closed.filter(t => t.pnl > 0), losses = closed.filter(t => t.pnl <= 0);
// Open positions of the window, marked to market: what closing them now would bring back, fees included, less their cost.
// A position the state holds with no entry on record is counted too, unless it was opened before the window: its rule
// version is unknown, and leaving out a position that may be losing is the optimistic choice.
const untracked = [...Object.entries(state.positions).map(([s]) => [s, 'spot']), ...Object.entries(state.futures).map(([s, p]) => [s, p.side])]
  .filter(([s, kind]) => !open[`${s}|${kind}`] && !(Date.parse(held(s, kind).opened) < since))
  .map(([symbol, kind]) => ({symbol, kind, exits: []}));
const marks = [...Object.values(open).filter(inWindow), ...untracked].map(t => {
  const p = held(t.symbol, t.kind), at = p.mark > 0 ? 'mark' : p.stop > 0 ? 'stop' : 'entry';
  const px = at === 'mark' ? p.mark : at === 'stop' ? p.stop : t.kind === 'spot' ? p.cost / p.qty : p.entry;
  const back = t.kind === 'spot' ? p.qty * px * (1 - FEE)
    : Math.max(0, p.margin + (t.kind === 'long' ? 1 : -1) * (px - p.entry) * p.qty - p.qty * px * FUT_FEE);
  return {symbol: t.symbol, kind: t.kind, at, price: px, pnl: back - p.cost, realized: sum(t.exits)};
});
const unrealized = sum(marks);

const days = (now - since) / DAY;
// No losing trade leaves the profit factor undefined (null); with wins only it still passes.
const gw = sum(wins), gl = -sum(losses), pf = gl > 0 ? gw / gl : null;
// Equity over the window: the starting cash plus every pnl before it (E0), then each exit of the window's positions in
// time order, then the open ones marked now. Drawdown runs from E0 (the peak starts there), as a share of the peak.
const e0 = (state.start || START_CASH) + sum(log.slice(0, Math.max(first, 0)).filter(e => e.pnl != null));
const exits = [...closed.flatMap(t => t.exits), ...Object.values(open).filter(inWindow).flatMap(t => t.exits)].sort((a, b) => a.time.localeCompare(b.time));
let eq = e0, peak = e0, dd = 0;
for (const e of exits) { eq += e.pnl; peak = Math.max(peak, eq); dd = Math.max(dd, (peak - eq) / peak); }
const eqNow = eq + unrealized, net = eqNow - e0;
dd = Math.max(dd, (peak - eqNow) / peak);
// Net result without the best UTC+8 day (by each trade's last exit), open positions included: a record that is one lucky
// day isn't a strategy.
const byDay = {};
for (const t of closed) byDay[utc8day(Date.parse(t.time))] = (byDay[utc8day(Date.parse(t.time))] || 0) + t.pnl;
const dayPnl = Object.values(byDay), exBest = closed.length || marks.length ? net - Math.max(0, ...dayPnl) : null;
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
const has = closed.length > 0 || marks.length > 0;
const checks = [
  check('days', '规则版本已运行天数', round(days, 1), '≥ 28 天', days >= 28),
  check('trades', '已平仓交易笔数（分批平仓算一笔）', closed.length, '≥ 30 笔', closed.length >= 30),
  check('pf', '盈亏比（总盈利 ÷ 总亏损）', round(pf), '≥ 1.3', pf == null ? gw > 0 : pf >= 1.3),
  check('net', '本版本资金变化（含未平仓按现价，USDT）', has ? round(net) : null, '> 0 USDT', has && net > 0),
  check('ex_best_day', '去掉最赚的一天后净盈亏（含未平仓，USDT）', round(exBest), '> 0 USDT', exBest != null && exBest > 0),
  check('max_dd', '资金最大回撤（含未平仓，从本版本起点算，%）', has ? round(dd * 100, 1) : null, '≤ 10%', has && dd <= 0.1),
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
const failed = checks.filter(c => !c.ok);
// The decision: at the end of the freeze, and no earlier than 28 days in; once made it is kept for this version and window.
const decideAt = Math.max(Date.parse(FROZEN + 'T00:00:00+08:00'), since + 28 * DAY), earliest = utc8day(decideAt);
const sinceIso = new Date(since).toISOString();
let prev = null;
try { prev = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
let out;
if (prev?.decided_at && prev.rule_version === RULE_VERSION && prev.since === sinceIso) out = {...prev, checked_at: new Date(now).toISOString()};
else {
  const final = first >= 0 && now >= decideAt;
  const perf = checks.filter(c => !['days', 'trades'].includes(c.key));
  const status = final ? (failed.length ? 'fail' : 'pass') : !has ? 'collecting' : perf.every(c => c.ok) ? 'on_track' : 'off_track';
  const sofar = `已跑 ${Math.floor(days)} 天、平仓 ${closed.length} 笔${marks.length ? `、持仓 ${marks.length} 个` : ''}`;
  const summary = {
    collecting: `规则 ${RULE_VERSION} 还在积累记录：${sofar}，${earliest} 出最终结论（规则冻结到 ${FROZEN}，要满 28 天且 30 笔）`,
    on_track: `规则 ${RULE_VERSION} 目前达标（暂定，不是结论）：${sofar}，${earliest} 出最终结论`,
    off_track: `规则 ${RULE_VERSION} 目前没达标（暂定）：${perf.filter(c => !c.ok).map(c => c.label).join('、')}；${sofar}，${earliest} 出最终结论`,
    pass: `规则 ${RULE_VERSION} 跑满 ${Math.floor(days)} 天、${closed.length} 笔，${checks.length} 项检查全部通过（${utc8day(now)} 定论）`,
    fail: `规则 ${RULE_VERSION} 没过（${utc8day(now)} 定论）：${failed.map(c => c.label).join('、')}`,
  }[status];
  const next = {
    pass: '可以开始真钱小额试运行：200 USDT、每笔风险减半，跑满 4 周再决定加不加钱',
    fail: '不上真钱：按复盘改规则、换新的规则版本，再完整跑一个冻结期',
  }[status] || `规则冻结中，继续跑到 ${earliest} 出最终结论；之前不上真钱`;
  out = {rule_version: RULE_VERSION, since: sinceIso, frozen_until: FROZEN, checked_at: new Date(now).toISOString(), status,
    ...final && {decided_at: new Date(now).toISOString()}, earliest, checks, summary, next,
    open_marks: marks.map(m => ({symbol: m.symbol, kind: m.kind, at: m.at, price: m.price, pnl: round(m.pnl)}))};
}
fs.mkdirSync(DIR, {recursive: true});
fs.writeFileSync(FILE, JSON.stringify(out, null, 2) + '\n');
console.log(`golive: ${out.status} — ${out.summary}`);
