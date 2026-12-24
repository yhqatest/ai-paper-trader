// How the code's own stop moves (M16: lock at LOCK_R and trail; M10: same-side alts tightened when BTC's position closes,
// lib.js, rule version 2026-12-24.1) behave, against the stop handling before them (fixed stop and take-profit, plus the
// AI's own logged stop moves). Written 12-24 while the rules are frozen: it only measures, it changes nothing.
//   1. The bot's real futures trades (log.jsonl): the same entry, first stop and take-profit, played on Bitget's 15-minute
//      perpetual candles (1-minute for the part of the entry's quarter-hour after the fill), OLD vs NEW. M16 / M10 run at
//      every quarter-hour close, as settle does each run; swings and hourly ranges come from closed hourly candles.
//      Two variants: A keeps the AI's own closes (at their logged time and price), B holds every trade to its stop or
//      take-profit (at most 48 hours, or until the next entry on that coin), so the rules alone are compared.
//   2. A mechanical proxy over ~12 months of hourly candles for BTC, ETH, SOL and XRP perpetuals. It is NOT the AI's entries:
//      an order is re-armed every hourly close at the 24-hour high (long) / low (short) when that level is within
//      ORDER_NEAR_ATR hourly ranges of the close; it fills at the next hourly close past the level. Stop ATR_STOP (1.5) hourly
//      ranges from the fill, take-profit TAKE_R (2) times that. Breakdown shorts only while BTC is within BREAKDOWN_SHORT of its
//      7-day low (lib.js), no re-entry on the same coin and side within COOLDOWN_HOURS of a losing exit, one position per coin,
//      held at most MAX_HOLD hours. Fees FUT_FEE both ways, stops fill like live ones (stopFill: past a gap, plus slip). Within
//      one hourly candle the stop counts before the take-profit; M16 / M10 are applied at hourly closes only (live: every 15
//      minutes). Portfolio caps (side risk, daily risk, margin) are not modelled, so every signal is taken on each coin.
//      Regimes: consecutive 30-day windows labelled by BTC's return over the window: >+10% uptrend, <−10% downtrend,
//      otherwise range; a trade belongs to the window it was entered in.
//   node paper/rulebacktest.js
// Env: LOG_FILE (default $STATE_DIR/log.jsonl), CANDLE_DIR (candle cache, default the OS temp dir), REPORT_FILE (the full
// report incl. every trade; default next to the cache), DAYS (proxy length, default 365).
const fs = require('fs');
const path = require('path');
const os = require('os');
const {FUT_FEE, GOLD, LOCK_R, TRAIL_ATR, M10_ATR, ORDER_NEAR_ATR, ATR_STOP, BREAKDOWN_SHORT, COOLDOWN_HOURS, MODES, RULE_VERSION, slip, stopFill} = require('./lib');

const MIN = 60000, Q = 15 * MIN, HOUR = 60 * MIN, DAY = 24 * HOUR;
const STATE_DIR = process.env.STATE_DIR || path.join(__dirname, 'state');
const LOG_FILE = process.env.LOG_FILE || path.join(STATE_DIR, 'log.jsonl');
const CACHE = process.env.CANDLE_DIR || path.join(os.tmpdir(), 'rulebacktest-candles');
const REPORT_FILE = process.env.REPORT_FILE || path.join(path.dirname(CACHE), 'rulebacktest-report.txt');
const DAYS = +process.env.DAYS || 365;
const COINS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'];
const TAKE_R = 2, MAX_HOLD = 72, LOOK = 24, B_HOURS = 48;
const RISK_USDT = MODES.trial.risk * 1000; // 1R in USDT for the 1,000 wallet in trial mode (3%)
const LOCK_GRID = [0.5, 0.8, 1.0, 1.2, 1.5, 2.0];

// ---- candles: Bitget USDT-M perpetual history, cached per symbol and granularity -------------------------------------
const GRAN = {'1m': MIN, '15m': Q, '1H': HOUR};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function fetchPage(symbol, gran, end) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(`https://api.bitget.com/api/v2/mix/market/history-candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=${gran}&endTime=${end}&limit=200`, {signal: AbortSignal.timeout(15000)});
      const j = await r.json();
      if (j.code !== '00000') throw new Error(`Bitget ${j.code}: ${j.msg}`);
      return j.data.map(x => x.slice(0, 6).map(Number));
    } catch (e) { if (i >= 4) throw e; await sleep(1500 * i); }
  }
}
// Closed candles [time, open, high, low, close, volume] with from <= time < to, oldest first.
async function candles(symbol, gran, from, to) {
  const step = GRAN[gran], file = path.join(CACHE, `${symbol}_${gran}.json`);
  from -= from % step;
  to = Math.min(to, Math.floor(Date.now() / step) * step); // only closed candles
  // The cache keeps the candles and the spans already asked for, so gaps in Bitget's data aren't fetched again.
  const cache = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {k: [], spans: []};
  const map = new Map(cache.k.map(c => [c[0], c])), covered = t => cache.spans.some(([a, b]) => t >= a && t < b);
  const missing = [];
  for (let t = from; t < to; t += step) if (!covered(t)) missing.push(t);
  if (missing.length) {
    let end = missing.at(-1) + step;
    const first = missing[0];
    while (end > first) {
      const k = await fetchPage(symbol, gran, end);
      await sleep(110);
      if (!k.length) break;
      for (const c of k) map.set(c[0], c);
      const oldest = Math.min(...k.map(c => c[0]));
      if (oldest >= end) break;
      end = oldest;
    }
    cache.spans.push([first, missing.at(-1) + step]);
    fs.mkdirSync(CACHE, {recursive: true});
    fs.writeFileSync(file, JSON.stringify({k: [...map.values()].sort((a, b) => a[0] - b[0]), spans: cache.spans}));
  }
  return [...map.values()].filter(c => c[0] >= from && c[0] < to).sort((a, b) => a[0] - b[0]);
}
// Hourly series with lookups: index by time, average true range of the 24 candles up to i (lib.js rangeOf).
function series(k) {
  const at = new Map(k.map((c, i) => [c[0], i])), atr = new Array(k.length).fill(NaN);
  for (let i = LOOK; i < k.length; i++) {
    let t = 0;
    for (let j = i - LOOK + 1; j <= i; j++) t += Math.max(k[j][2] - k[j][3], Math.abs(k[j][2] - k[j - 1][4]), Math.abs(k[j][3] - k[j - 1][4]));
    atr[i] = t / LOOK;
  }
  return {k, at, atr};
}

// ---- the code's stop moves, as in lib.js -------------------------------------------------------------------------------
// tighten: the tightest of `levels` that is tighter than the stop and still on the safe side of `price`. Never loosens.
function tighten(p, levels, price, auto) {
  const d = p.d, ok = levels.filter(x => x > 0 && d * (x - p.stop) > 0 && d * (price - x) > 0).map(x => +x.toPrecision(6)).filter(x => d * (x - p.stop) > 0);
  if (!ok.length) return false;
  p.stop = d > 0 ? Math.max(...ok) : Math.min(...ok); p.autoStop = auto;
  return true;
}
// M16 at time T (a run): closed hourly candles of `h` before T, `price` the latest price. lockR overrides LOCK_R.
function lockProfit(p, h, T, price, lockR, trail = true) {
  const r = Math.abs(p.entry - p.stop0);
  if (!(r > 0)) return false;
  const bestR = p.d * (p.best - p.entry) / r;
  if (!p.locked && bestR < lockR) return false;
  const last = h.at.get(T - HOUR - (T % HOUR)); // the last hourly candle closed by T
  if (last == null) return false;
  const atr = h.atr[last], k = h.k, at = p.d > 0 ? 3 : 2;
  let swing = null;
  if (trail) for (let i = last - 1; i >= 1 && k[i][0] + HOUR > p.opened; i--)
    if (p.d * (k[i - 1][at] - k[i][at]) >= 0 && p.d * (k[i + 1][at] - k[i][at]) >= 0) { swing = k[i][at]; break; }
  const be = p.entry * (1 + p.d * (2 * FUT_FEE + slip(p.symbol)));
  if (!p.locked) p.lockedAt = T;
  p.locked = true;
  return tighten(p, [be, ...swing != null && atr > 0 ? [swing - p.d * TRAIL_ATR * atr] : []], price, 'M16');
}
// M10 for one same-side position after BTC's position closed at T: its extreme since entry ± M10_ATR hourly ranges.
function m10(p, h, T, price) {
  const last = h.at.get(T - HOUR - (T % HOUR));
  if (last == null || !(p.worst > 0)) return false;
  return tighten(p, [p.worst - p.d * M10_ATR * h.atr[last]], price, 'M10');
}

const pnlOf = (p, exit) => p.qty * (p.d * (exit - p.entry) - FUT_FEE * (p.entry + exit));
const f2 = x => (x >= 0 ? '+' : '') + x.toFixed(2);
const utc8 = ms => new Date(ms + 8 * HOUR).toISOString().slice(5, 16).replace('T', ' ');

// ---- part 1: the bot's real futures trades -----------------------------------------------------------------------------
function realTrades(log) {
  const open = {}, out = [];
  for (const e of log) {
    const t = Date.parse(e.time);
    if ((e.action === 'short' || e.action === 'long') && e.stop && e.take) {
      open[e.symbol] = {symbol: e.symbol, d: e.action === 'long' ? 1 : -1, side: e.action, entry: e.price, qty: e.qty, stop0: e.stop, take0: e.take,
        opened: t, order: e.trigger === 'order', moves: []};
    } else if (e.action === 'stops' && open[e.symbol] && !e.auto) open[e.symbol].moves.push({t, stop: e.stop, take: e.take});
    else if (['close', 'liquidated'].includes(e.action) && open[e.symbol]) {
      const tr = open[e.symbol];
      Object.assign(tr, {closed: t, actual: e.pnl, how: e.action === 'liquidated' ? 'liq' : e.trigger || 'ai', closePrice: e.price});
      out.push(tr); delete open[e.symbol];
    }
  }
  out.forEach(tr => { tr.next = out.find(x => x.symbol === tr.symbol && x.opened > tr.opened)?.opened ?? Infinity; });
  return out;
}

// One scenario over every real trade together (M10 links them): {m16, lockR, trail, m10, ai: keep the AI's closes}.
function playReal(trades, data, s) {
  const res = new Map(), open = new Map();
  const start = Math.min(...trades.map(t => t.opened)), end = Math.max(...trades.map(t => s.ai ? t.closed : Math.min(t.opened + B_HOURS * HOUR, t.next))) + Q;
  const close = (p, exit, T, how) => { res.set(p.tr, {pnl: pnlOf(p, exit), exit, at: T, how, locked: !!p.locked, auto: p.autoStop}); open.delete(p.symbol); };
  const btcClosed = (side, T) => {
    if (!s.m10) return;
    for (const p of open.values()) if (p.symbol !== 'BTCUSDT' && p.symbol !== GOLD && p.d === side) {
      const q = data[p.symbol].q.at(-1) && data[p.symbol].qAt.get(T - Q);
      m10(p, data[p.symbol].h, T, q != null ? data[p.symbol].q[q][4] : p.entry);
    }
  };
  // Hit test on one candle: stop first (filled like a live stop), then take-profit.
  const hit = (p, c) => {
    if (p.d > 0 ? c[3] <= p.stop : c[2] >= p.stop) return ['stop', stopFill(p.symbol, p.d > 0, p.stop, c[1])];
    if (p.d > 0 ? c[2] >= p.take : c[3] <= p.take) return ['take', p.take];
    return null;
  };
  const track = (p, c) => { p.best = p.d > 0 ? Math.max(p.best, c[2]) : Math.min(p.best, c[3]); p.worst = p.d > 0 ? Math.min(p.worst, c[3]) : Math.max(p.worst, c[2]); };
  for (let t = start - start % Q; t < end; t += Q) {
    const T = t + Q;
    // 1. the AI's stop moves and closes logged in this quarter-hour (they come a minute or two after it opens).
    for (const p of [...open.values()]) {
      for (const m of p.tr.moves) if (m.t >= t && m.t < T) {
        if (!(p.autoStop || p.locked) || p.d * (m.stop - p.stop) > 0) p.stop = m.stop; // after a code move the AI may only tighten
        if (m.take) p.take = m.take;
      }
      if (s.ai && p.tr.how === 'ai' && p.tr.closed >= t && p.tr.closed < T) {
        close(p, p.tr.closePrice, p.tr.closed, 'ai');
        if (p.symbol === 'BTCUSDT') btcClosed(p.d, t);
      }
    }
    // 2. entries in this quarter-hour: the rest of it on 1-minute candles.
    let btcExit = null;
    for (const tr of trades) if (tr.opened >= t && tr.opened < T) {
      const prev = open.get(tr.symbol); // still open in this scenario at the coin's next real entry: closed at that price
      if (prev) close(prev, tr.entry, tr.opened, 'next');
      const p = {tr, symbol: tr.symbol, d: tr.d, entry: tr.entry, qty: tr.qty, stop: tr.stop0, stop0: tr.stop0, take: tr.take0, opened: tr.opened, best: tr.entry, worst: tr.entry};
      open.set(p.symbol, p);
      for (const c of data[p.symbol].m.filter(c => c[0] >= tr.opened - tr.opened % MIN + MIN && c[0] < T)) {
        const r = hit(p, c);
        if (r) { close(p, r[1], c[0] + MIN, r[0]); if (p.symbol === 'BTCUSDT') btcExit = p.d; break; }
        track(p, c);
      }
      p.fresh = true;
    }
    // 3. the quarter-hour's candle for every other open position.
    for (const p of [...open.values()]) {
      if (p.fresh) { delete p.fresh; continue; }
      const i = data[p.symbol].qAt.get(t);
      if (i == null) continue;
      const c = data[p.symbol].q[i], r = hit(p, c);
      if (r) { close(p, r[1], T, r[0]); if (p.symbol === 'BTCUSDT') btcExit = p.d; continue; }
      track(p, c);
    }
    // 4. variant B: held trades end at 48 hours or the next entry on the coin, at the quarter-hour's close.
    if (!s.ai) for (const p of [...open.values()]) if (T >= Math.min(p.opened + B_HOURS * HOUR, p.tr.next - Q)) {
      const i = data[p.symbol].qAt.get(t);
      if (i != null) { close(p, data[p.symbol].q[i][4], T, 'time'); if (p.symbol === 'BTCUSDT') btcExit = p.d; }
    }
    // 5. the run at T: M16 per position, then M10 after a BTC exit (settle's order).
    if (s.m16) for (const p of open.values()) {
      const i = data[p.symbol].qAt.get(t);
      lockProfit(p, data[p.symbol].h, T, i != null ? data[p.symbol].q[i][4] : p.entry, s.lockR ?? LOCK_R, s.trail !== false);
    }
    if (btcExit) btcClosed(btcExit, T);
  }
  for (const p of open.values()) close(p, p.entry, end, 'open?');
  return res;
}

async function partOne(out) {
  if (!fs.existsSync(LOG_FILE)) { out.both(`一、实盘交易重放：找不到交易日志 ${LOG_FILE}（用 LOG_FILE= 指定），跳过。`); return null; }
  const log = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const trades = realTrades(log), exits = log.filter(e => e.pnl != null).length;
  const data = {};
  for (const sym of [...new Set(trades.map(t => t.symbol))]) {
    const ts = trades.filter(t => t.symbol === sym), from = Math.min(...ts.map(t => t.opened)), to = Math.max(...ts.map(t => Math.max(t.closed, t.opened + B_HOURS * HOUR)));
    const q = await candles(sym, '15m', from - from % Q, to + Q), h = series(await candles(sym, '1H', from - 60 * HOUR, to + HOUR));
    const m = [];
    for (const t of ts) m.push(...await candles(sym, '1m', t.opened - t.opened % MIN, t.opened - t.opened % Q + Q));
    data[sym] = {q, qAt: new Map(q.map((c, i) => [c[0], i])), h, m};
  }
  const sc = {
    oldA: {ai: true}, newA: {ai: true, m16: true, m10: true}, m16A: {ai: true, m16: true}, m10A: {ai: true, m10: true},
    oldB: {ai: false}, newB: {ai: false, m16: true, m10: true}, m16B: {ai: false, m16: true}, m10B: {ai: false, m10: true},
  };
  for (const L of LOCK_GRID) { sc[`lockA${L}`] = {ai: true, m16: true, m10: true, lockR: L}; sc[`lockB${L}`] = {ai: false, m16: true, m10: true, lockR: L}; }
  sc.beA = {ai: true, m16: true, m10: true, trail: false}; sc.beB = {ai: false, m16: true, m10: true, trail: false};
  const R = Object.fromEntries(Object.entries(sc).map(([k, s]) => [k, playReal(trades, data, s)]));
  const tot = k => trades.reduce((a, t) => a + R[k].get(t).pnl, 0), actual = trades.reduce((a, t) => a + t.actual, 0);
  const effect = (o, n) => {
    const e = {cut: 0, cutUsd: 0, saved: 0, savedUsd: 0, hurtLoser: 0, hurtLoserUsd: 0, betterWin: 0, betterWinUsd: 0};
    for (const t of trades) {
      const a = R[o].get(t).pnl, b = R[n].get(t).pnl, d = b - a;
      if (Math.abs(d) < 0.01) continue;
      if (a > 0) d < 0 ? (e.cut++, e.cutUsd += d) : (e.betterWin++, e.betterWinUsd += d);
      else d > 0 ? (e.saved++, e.savedUsd += d) : (e.hurtLoser++, e.hurtLoserUsd += d);
    }
    return e;
  };
  const eText = e => `赢单被砍短 ${e.cut} 笔（${f2(e.cutUsd)}），亏单被救 ${e.saved} 笔（${f2(e.savedUsd)}）` + (e.betterWin || e.hurtLoser ? `，赢单变多 ${e.betterWin} 笔（${f2(e.betterWinUsd)}），亏单变多 ${e.hurtLoser} 笔（${f2(e.hurtLoserUsd)}）` : '');
  const eA = effect('oldA', 'newA'), eB = effect('oldB', 'newB');
  out.both(`一、实盘合约交易重放（${trades.length} 笔合约交易；日志共 ${exits} 笔平仓，另 ${exits - trades.length} 笔现货卖出不在 M16/M10 范围内，不重放）`);
  out.both(`  15 分钟永续 K 线（入场那一刻钟用 1 分钟线），M16/M10 每 15 分钟跑一次，手续费 0.06%×2，不含资金费。`);
  out.both(`  A 保留 AI 自己的移止损和手动平仓：实际 ${f2(actual)} | 旧规则模拟 ${f2(tot('oldA'))} | 新规则 ${f2(tot('newA'))}（差 ${f2(tot('newA') - tot('oldA'))}；只 M16 ${f2(tot('m16A') - tot('oldA'))}，只 M10 ${f2(tot('m10A') - tot('oldA'))}）`);
  out.both(`    ${eText(eA)}`);
  out.both(`  B 不手动平仓、拿到止损/止盈（最多 48 小时）：旧 ${f2(tot('oldB'))} | 新 ${f2(tot('newB'))}（差 ${f2(tot('newB') - tot('oldB'))}；只 M16 ${f2(tot('m16B') - tot('oldB'))}，只 M10 ${f2(tot('m10B') - tot('oldB'))}）`);
  out.both(`    ${eText(eB)}`);
  out.both(`  LOCK_R 敏感度（含 M10，A / B 相对旧规则）：${LOCK_GRID.map(L => `${L}R ${f2(tot(`lockA${L}`) - tot('oldA'))} / ${f2(tot(`lockB${L}`) - tot('oldB'))}`).join('，')}；只保本不跟踪（0.8R）${f2(tot('beA') - tot('oldA'))} / ${f2(tot('beB') - tot('oldB'))}`);
  out.full('');
  out.full('  逐笔（USDT；实际 = 日志 pnl，含资金费；旧/新 = 模拟；出场：stop 止损 take 止盈 ai 手动 time 到期；* = M16 已锁，M10 = M10 收紧过）');
  out.full('  入场(UTC+8)   币种       方向  入场价      初始止损    止盈       实际      A旧      A新      A差     B旧      B新      B差   出场 A旧/A新/B旧/B新');
  for (const t of trades) {
    const g = k => R[k].get(t), mark = x => `${x.how}${x.locked ? '*' : ''}${x.auto === 'M10' ? '(M10)' : ''}`;
    out.full(`  ${utc8(t.opened)}  ${t.symbol.padEnd(9)}  ${t.side.padEnd(5)} ${String(t.entry).padEnd(10)}  ${String(t.stop0).padEnd(10)}  ${String(t.take0).padEnd(9)} ${f2(t.actual).padStart(7)}  ${f2(g('oldA').pnl).padStart(7)}  ${f2(g('newA').pnl).padStart(7)}  ${f2(g('newA').pnl - g('oldA').pnl).padStart(7)} ${f2(g('oldB').pnl).padStart(7)}  ${f2(g('newB').pnl).padStart(7)}  ${f2(g('newB').pnl - g('oldB').pnl).padStart(7)}  ${mark(g('oldA'))}/${mark(g('newA'))}/${mark(g('oldB'))}/${mark(g('newB'))}`);
  }
  const fit = trades.filter(t => Math.abs(R.oldA.get(t).pnl - t.actual) > Math.max(2, 0.15 * Math.abs(t.actual)));
  out.full(`  校验：旧规则 A 与实际相差 >2 USDT 且 >15% 的 ${fit.length} 笔：${fit.map(t => `${utc8(t.opened)} ${t.symbol} 实际 ${f2(t.actual)} 模拟 ${f2(R.oldA.get(t).pnl)}`).join('；') || '无'}`);
  return {actual, oldA: tot('oldA'), newA: tot('newA'), oldB: tot('oldB'), newB: tot('newB'), eA, eB};
}

// ---- part 2: the mechanical proxy --------------------------------------------------------------------------------------
async function partTwo(out) {
  const end = Math.floor(Date.now() / HOUR) * HOUR, from = end - (DAYS + 8) * DAY;
  const S = {};
  for (const c of COINS) S[c] = series(await candles(c, '1H', from, end));
  const btc = S.BTCUSDT, times = btc.k.map(c => c[0]);
  const t0 = times[0] + 8 * DAY; // warm-up: ATR and BTC's 7-day low
  // Regime windows over BTC.
  const windows = [];
  for (let w = t0; w + 30 * DAY <= end + HOUR; w += 30 * DAY) {
    const a = btc.at.get(w), b = btc.at.get(w + 30 * DAY - HOUR);
    if (a == null || b == null) continue;
    const ret = btc.k[b][4] / btc.k[a][1] - 1;
    windows.push({from: w, to: w + 30 * DAY, ret, regime: ret > 0.1 ? 'up' : ret < -0.1 ? 'down' : 'range'});
  }
  const regimeAt = t => windows.find(w => t >= w.from && t < w.to)?.regime;
  // A second labelling, as a check: BTC's own trailing 30-day return at the entry, same thresholds.
  const trendAt = t => { const a = btc.at.get(t - 30 * DAY), b = btc.at.get(t); if (a == null || b == null) return null; const r = btc.k[b][4] / btc.k[a][4] - 1; return r > 0.1 ? 'up' : r < -0.1 ? 'down' : 'range'; };
  // BTC within BREAKDOWN_SHORT of its 7-day low (168 closed hours) at BTC candle i.
  const btcLowOk = i => { let lo = Infinity; for (let j = Math.max(0, i - 167); j <= i; j++) lo = Math.min(lo, btc.k[j][3]); return btc.k[i][4] <= lo * (1 + BREAKDOWN_SHORT); };

  function run(s) {
    const trades = [], open = {}, lastLoss = {};
    for (let n = 0; n < times.length; n++) {
      const t = times[n], T = t + HOUR;
      if (t < t0 - LOOK * HOUR) continue;
      let btcExit = null;
      // Open positions: this hour's candle, then M16 at its close.
      for (const sym of COINS) {
        const p = open[sym], h = S[sym], i = h.at.get(t);
        if (!p || i == null) continue;
        const c = h.k[i];
        let ex = null;
        if (p.d > 0 ? c[3] <= p.stop : c[2] >= p.stop) ex = ['stop', stopFill(sym, p.d > 0, p.stop, c[1])];
        else if (p.d > 0 ? c[2] >= p.take : c[3] <= p.take) ex = ['take', p.take];
        else if (T - p.opened >= MAX_HOLD * HOUR) ex = ['time', c[4]];
        if (!ex) {
          p.best = p.d > 0 ? Math.max(p.best, c[2]) : Math.min(p.best, c[3]);
          p.worst = p.d > 0 ? Math.min(p.worst, c[3]) : Math.max(p.worst, c[2]);
          if (s.m16) lockProfit(p, h, T, c[4], s.lockR ?? LOCK_R, s.trail !== false);
          continue;
        }
        const R = (p.d * (ex[1] - p.entry) - FUT_FEE * (p.entry + ex[1])) / p.r;
        trades.push({sym, side: p.d, opened: p.opened, closed: T, R, how: ex[0], locked: !!p.locked, m10: p.autoStop === 'M10', regime: p.regime, trend: p.trend});
        if (R <= 0) lastLoss[sym + p.d] = T;
        delete open[sym];
        if (sym === 'BTCUSDT') btcExit = p.d;
      }
      if (btcExit && s.m10) for (const sym of COINS) {
        const p = open[sym];
        if (sym !== 'BTCUSDT' && p && p.d === btcExit) { const i = S[sym].at.get(t); if (i != null) m10(p, S[sym], T, S[sym].k[i][4]); }
      }
      // Entries at this close: an order armed at the previous close at the 24-hour high / low, within ORDER_NEAR_ATR.
      if (t < t0) continue;
      for (const sym of COINS) {
        const h = S[sym], i = h.at.get(t);
        if (open[sym] || i == null || i < LOOK + 1 || h.k[i - 1][0] !== t - HOUR) continue;
        let hi = -Infinity, lo = Infinity;
        for (let j = i - LOOK; j <= i - 1; j++) { hi = Math.max(hi, h.k[j][2]); lo = Math.min(lo, h.k[j][3]); }
        const prev = h.k[i - 1][4], a0 = h.atr[i - 1], close = h.k[i][4];
        let d = 0;
        if (close > hi && hi - prev <= ORDER_NEAR_ATR * a0) d = 1;
        else if (close < lo && prev - lo <= ORDER_NEAR_ATR * a0) { const bi = btc.at.get(t); if (bi != null && btcLowOk(bi)) d = -1; }
        if (!d || (lastLoss[sym + d] && T - lastLoss[sym + d] < COOLDOWN_HOURS * HOUR)) continue;
        const r = ATR_STOP * h.atr[i];
        if (!(r > 0)) continue;
        open[sym] = {symbol: sym, d, entry: close, r, stop: close - d * r, stop0: close - d * r, take: close + d * (s.takeR ?? TAKE_R) * r, opened: T, best: close, worst: close, regime: regimeAt(T), trend: trendAt(t)};
      }
    }
    return trades.filter(x => x.regime);
  }
  const stats = list => {
    const n = list.length, sum = list.reduce((a, x) => a + x.R, 0), pos = list.filter(x => x.R > 0).reduce((a, x) => a + x.R, 0), neg = -list.filter(x => x.R <= 0).reduce((a, x) => a + x.R, 0);
    let eq = 0, peak = 0, dd = 0;
    for (const x of [...list].sort((a, b) => a.closed - b.closed)) { eq += x.R; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
    return {n, win: n ? list.filter(x => x.R > 0).length / n : 0, pf: neg ? pos / neg : Infinity, exp: n ? sum / n : 0, sum, dd};
  };
  const REG = {up: '上涨', range: '震荡', down: '下跌', all: '全部'};
  const by = (list, g) => g === 'all' ? list : list.filter(x => x.regime === g);
  const sc = {old: {}, neu: {m16: true, m10: true}, m16: {m16: true}, m10: {m10: true}, be: {m16: true, m10: true, trail: false},
    old15: {takeR: 1.5}, neu15: {takeR: 1.5, m16: true, m10: true}};
  for (const L of LOCK_GRID) sc[`lock${L}`] = {m16: true, m10: true, lockR: L};
  const R = Object.fromEntries(Object.entries(sc).map(([k, s]) => [k, run(s)]));
  const cnt = {up: 0, down: 0, range: 0};
  windows.forEach(w => cnt[w.regime]++);
  out.both('');
  out.both(`二、机械代理回测（不是 AI 的入场！）BTC/ETH/SOL/XRP 永续 1 小时线，${utc8(t0).slice(0, 5)} 起约 ${DAYS} 天`);
  out.both(`  入场：上一根收盘离 24 小时高/低点 ≤${ORDER_NEAR_ATR} 倍小时波幅时挂单，下一根小时线收破即成交（空单另需 BTC 距 7 日低点 ≤5%）；止损 ${ATR_STOP} 倍小时波幅，止盈 ${TAKE_R}R，最多拿 ${MAX_HOLD} 小时；手续费 0.06%×2，止损含滑点。1R = ${RISK_USDT} USDT（试运行 3%）。`);
  out.both(`  30 天窗口按 BTC 涨跌分：上涨 ${cnt.up} 个、下跌 ${cnt.down} 个、震荡 ${cnt.range} 个（${windows.map(w => `${utc8(w.from).slice(0, 5)} ${(w.ret * 100).toFixed(0)}%`).join(' ')}）`);
  const row = (k, g) => { const x = stats(by(R[k], g)); return `${String(x.n).padStart(3)} 笔 胜率 ${(x.win * 100).toFixed(0).padStart(2)}% PF ${x.pf === Infinity ? ' ∞ ' : x.pf.toFixed(2)} 期望 ${f2(x.exp)}R 合计 ${f2(x.sum).padStart(6)}R 最大回撤 ${x.dd.toFixed(1)}R`; };
  for (const g of ['up', 'range', 'down', 'all']) {
    out.both(`  ${REG[g]}  旧：${row('old', g)}`);
    out.both(`  ${' '.repeat(REG[g].length * 2)}  新：${row('neu', g)}`);
  }
  // Pairing: the same entries under OLD and NEW (entries can shift when an exit time changes, so pair by coin + entry time).
  const pair = (o, n, g) => {
    const m = new Map(by(R[o], g).map(x => [x.sym + x.opened, x])), e = {cut: 0, cutR: 0, saved: 0, savedR: 0, other: 0, otherR: 0, unpaired: 0, ds: []};
    for (const x of by(R[n], g)) {
      const y = m.get(x.sym + x.opened);
      if (!y) { e.unpaired++; continue; }
      const d = x.R - y.R;
      e.ds.push(d);
      if (Math.abs(d) < 1e-9) continue;
      if (y.R > 0 && d < 0) { e.cut++; e.cutR += d; } else if (y.R <= 0 && d > 0) { e.saved++; e.savedR += d; } else { e.other++; e.otherR += d; }
    }
    return e;
  };
  out.both(`  M16/M10 对同一笔入场的影响（旧→新）：`);
  for (const g of ['up', 'range', 'down', 'all']) {
    const e = pair('old', 'neu', g);
    const n = e.ds.length, mean = e.ds.reduce((a, b) => a + b, 0) / n, se = Math.sqrt(e.ds.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) / n);
    out.both(`    ${REG[g]}：赢单被砍短 ${e.cut} 笔（${f2(e.cutR)}R），亏单被救 ${e.saved} 笔（${f2(e.savedR)}R）${e.other ? `，其他 ${e.other} 笔（${f2(e.otherR)}R）` : ''}；同入场 ${n} 笔平均 ${f2(mean)}R ±${se.toFixed(3)}（1 个标准误）${e.unpaired ? `，新规则多出/不同的入场 ${e.unpaired} 笔` : ''}`);
  }
  out.both(`  拆开看（期望 R，上涨/震荡/下跌/全部）：`);
  const line = k => ['up', 'range', 'down', 'all'].map(g => f2(stats(by(R[k], g)).exp)).join(' / ');
  out.both(`    旧 ${line('old')}；只 M16 ${line('m16')}；只 M10 ${line('m10')}；M16+M10 ${line('neu')}；0.8R 只保本不跟踪 ${line('be')}`);
  out.both(`  LOCK_R（含 M10 与跟踪）期望 R，上涨/震荡/下跌/全部：`);
  for (const L of LOCK_GRID) out.both(`    ${L.toFixed(1)}R${L === LOCK_R ? '（现行）' : ''}：${line(`lock${L}`)}；最大回撤 ${['up', 'range', 'down', 'all'].map(g => stats(by(R[`lock${L}`], g)).dd.toFixed(1)).join('/')}R`);
  const tl = k => ['up', 'range', 'down'].map(g => { const x = stats(R[k].filter(t => t.trend === g)); return `${x.n}笔 ${f2(x.exp)}R`; }).join(' / ');
  out.both(`  换个分法（入场时 BTC 过去 30 天涨跌，上涨/震荡/下跌）：旧 ${tl('old')}；新 ${tl('neu')}`);
  out.both(`  止盈改 1.5R 的对照：旧 ${line('old15')}；新 ${line('neu15')}`);
  out.full('');
  out.full('  代理逐笔（新规则）：' + R.neu.length + ' 笔，按币：' + COINS.map(c => `${c.replace('USDT', '')} ${R.neu.filter(x => x.sym === c).length} 笔 ${f2(stats(R.neu.filter(x => x.sym === c)).exp)}R`).join('，'));
  out.full('  旧规则：' + COINS.map(c => `${c.replace('USDT', '')} ${R.old.filter(x => x.sym === c).length} 笔 ${f2(stats(R.old.filter(x => x.sym === c)).exp)}R`).join('，'));
  for (const side of [1, -1]) out.full(`  ${side > 0 ? '多单' : '空单'}：旧 ${line2(R.old, side)}；新 ${line2(R.neu, side)}`);
  function line2(list, side) { return ['up', 'range', 'down', 'all'].map(g => { const x = stats(by(list, g).filter(t => t.side === side)); return `${x.n}笔 ${f2(x.exp)}R`; }).join(' / '); }
  return {stats: Object.fromEntries(['old', 'neu'].map(k => [k, Object.fromEntries(['up', 'range', 'down', 'all'].map(g => [g, stats(by(R[k], g))]))]))};
}

(async () => {
  const full = [];
  const out = {both: s => { console.log(s); full.push(s); }, full: s => full.push(s)};
  out.both(`止损规则回测（规则版本 ${RULE_VERSION}：M16 ${LOCK_R}R 锁利并跟踪 ${TRAIL_ATR} 倍小时波幅，M10 ${M10_ATR} 倍；只测量，不改规则）`);
  await partOne(out);
  await partTwo(out);
  out.both('');
  out.both('局限：代理入场是简单的 24 小时区间突破，不等于 AI 的判断；没模拟仓位上限/每日风险/资金费；M16 在代理里只在小时收盘检查（实盘每 15 分钟），同一根 K 线里先算止损。');
  fs.mkdirSync(path.dirname(REPORT_FILE), {recursive: true});
  fs.writeFileSync(REPORT_FILE, full.join('\n') + '\n');
  console.log(`完整报告（含逐笔）：${REPORT_FILE}`);
})().catch(e => { console.error(e.stack || e.message); process.exit(1); });
