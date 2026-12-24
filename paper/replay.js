// Plays out the roads not taken, so the owner can see whether the AI's choices helped: run by paper/run.sh after each
// wallet's turn, it writes $STATE_DIR/replay.json for paper.html's 复盘 section.
//   - exits: the AI closed a position itself; what if it had held to its stop or take-profit?
//   - rejected: the reviewer turned an entry down; what if it had been filled (an order: once its hourly close came)?
//   - cancelled: an order was cancelled by the AI, or triggered but failed a rule at the fill; what if it had filled
//     at that hourly close? Orders that expired untriggered would never have traded and are left out.
// Each case runs against Bitget's 1-minute candles (hourly candles to skip ahead) for up to HORIZON after the entry:
// the first candle to reach the stop or the take-profit decides (both in one minute counts as the stop); if neither
// is reached it is marked at the last price. Unfinished cases are played again on later runs. The stop stays where it was
// (the last `stops` line, the code's M10 / M16 moves included): the code's later stop moves (lib.js) aren't played out.
// Volume (12-09): for every order that triggered, filled or not, the trigger candle's volume against the 24 hours before
// it, with what it made (a fill) or would have made (a case above). Since 12-20 a loud trigger (≥VOLUME_X) fills at half
// risk (LOUD_RISK in lib.js), so keep watching whether loud fills keep losing.
// Rejections before 12-07 carry no levels and can't be replayed; old orders carry no size, so it is estimated from
// the risk budget at the time (marked estimated).
//   node paper/replay.js
const fs = require('fs');
const path = require('path');
const {GOLD, VOLUME_X, FUT_FEE, ORDER_HOURS, loadState, readLog, bitget, futuresTickers, riskBudget, orderTrigger, stopFill} = require('./lib');

const MIN = 60000, HOUR = 60 * MIN, HORIZON = 48 * HOUR, LOOK_HOURS = 24;
// Orders carry no placed / expires before 12-09 (nor do rejected ones): placed when logged, lasting 12 hours until orders
// went to 24 that day. An amended order counts from when it was first placed.
const placedAt = e => Date.parse(e.placed || e.time);
const expiresAt = e => e.expires ? Date.parse(e.expires) : placedAt(e) + (e.time < '2026-12-09T03:00' ? 12 : ORDER_HOURS) * HOUR;
const FILE = path.join(process.env.STATE_DIR || path.join(__dirname, 'state'), 'replay.json');
const OPEN = ['buy', 'long', 'short'], EXIT = ['sell', 'close', 'liquidated'];
// Why the AI closed, cancelled or the reviewer rejected, cut short for the page.
const brief = text => (text || '').replace(/〔审核：[\s\S]*?〕/g, '').trim().slice(0, 140);

// Candles [time, open, high, low, close, volume] from `from` to `to`, oldest first: the perpetual's, or the spot pair's if it has none.
// A failed perpetual request is retried, not answered from spot: falling back on any error (Bitget's rate limit, mostly)
// mixed the two, whose prices and volumes differ (12-09: one HYPE trigger candle read 2.41x volume, then 1.37x).
let perps;
const retry = async (f, n = 3) => { for (let i = 1; ; i++) try { return await f(); } catch (e) { if (i >= n) throw e; await new Promise(r => setTimeout(r, 1500 * i)); } };
async function candles(symbol, hourly, from, to) {
  perps ||= retry(() => futuresTickers()).then(t => new Set(Object.keys(t)));
  const perp = (await perps).has(symbol), step = (hourly ? HOUR : MIN) * 200, out = [];
  for (let end = Math.min(to, Date.now()); end > from; end -= step) {
    const q = `symbol=${symbol}&endTime=${end}&limit=200`;
    const k = await retry(() => perp ? bitget(`/api/v2/mix/market/history-candles?${q}&productType=USDT-FUTURES&granularity=${hourly ? '1H' : '1m'}`)
      : bitget(`/api/v2/spot/market/history-candles?${q}&granularity=${hourly ? '1h' : '1min'}`));
    out.push(...k.map(x => x.slice(0, 6).map(Number)));
    if (k.length < 200) break;
  }
  return [...new Map(out.map(c => [c[0], c])).values()].filter(c => c[0] >= from && c[0] < to).sort((a, b) => a[0] - b[0]);
}

// From `from` until `until`, which of stop and take-profit comes first.
async function play({symbol, side, entry, stop, take}, from, until) {
  const long = side !== 'short';
  // A stop fills like a live one (stopFill in lib.js: past a gap, plus slippage); a take-profit at its price.
  const hit = c => (long ? c[3] <= stop : c[2] >= stop) ? ['stop', stopFill(symbol, long, stop, c[1])] : (long ? c[2] >= take : c[3] <= take) ? ['take', take] : null;
  const hours = await candles(symbol, true, from - from % HOUR, until);
  let last = entry;
  for (const h of hours) {
    if (h[0] > from && !hit(h)) { last = h[4]; continue; }
    // The first (partial) hour, or one that reached a level: look minute by minute.
    for (const m of await candles(symbol, false, Math.max(h[0], from), Math.min(h[0] + HOUR, until))) {
      const r = hit(m);
      if (r) return {outcome: r[0], exit: r[1], exitTime: m[0] + MIN};
      last = m[4];
    }
  }
  return {outcome: 'open', exit: last, exitTime: Math.min(until, Date.now())};
}

// The order's trigger (orderTrigger in lib.js) after it was placed, before it expired.
async function trigger(e) {
  const placed = placedAt(e), until = Math.min(expiresAt(e), Date.now());
  return orderTrigger(e, await candles(e.symbol, true, placed - placed % HOUR, until), placed, until);
}

(async () => {
  const log = readLog(), start = loadState().start || +process.env.START_CASH || 1000;
  const old = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {cases: []};
  const done = new Map(old.cases.filter(c => c.done).map(c => [c.id, c]));
  const doneVolume = new Map((old.volume || []).filter(v => v.done).map(v => [v.id, v]));
  const cases = [];
  let noLevels = 0;
  const before = t => log.filter(e => e.time < t);
  const totalAt = t => start + before(t).filter(e => e.pnl != null).reduce((a, e) => a + e.pnl, 0);

  for (const e of log) {
    const id = `${e.action}|${e.time}|${e.symbol}`, t = Date.parse(e.time);
    if (done.has(id)) { cases.push(done.get(id)); continue; }
    let c = null;
    try {
      if (EXIT.includes(e.action) && !e.trigger && e.action !== 'liquidated') {
        // The position's stop and take-profit when the AI closed it: from the entry, or the last move since.
        const open = before(e.time).filter(x => OPEN.includes(x.action) && x.symbol === e.symbol).at(-1);
        const moved = open && before(e.time).filter(x => x.action === 'stops' && x.symbol === e.symbol && x.time > open.time).at(-1);
        const {stop, take} = moved || open || {};
        if (!stop || !take) continue; // the first spot buys had none
        const side = e.side || 'long', r = await play({symbol: e.symbol, side, entry: e.price, stop, take}, t, t + HORIZON);
        const alt = e.pnl + (side === 'short' ? -1 : 1) * e.qty * (r.exit - e.price);
        c = {kind: 'exit', side, entry: open.price, at: e.price, stop, take, qty: e.qty, actual: e.pnl, alt, note: brief(e.reason), ...r, done: r.outcome !== 'open' || t + HORIZON <= Date.now()};
      } else if (e.action === 'rejected' || e.action === 'order') {
        // An order is followed to its fate: filled (a real trade), expired, replaced (re-armed, or cancelled and re-armed
        // in the same run: a change of levels, not a cancel) or left armed are skipped; a manual cancel, or a trigger that
        // failed a rule at the fill, is played out.
        let why, at = e;
        if (e.action === 'order') {
          const fate = log.find(x => x.time > e.time && x.symbol === e.symbol && (x.action === 'order' || (x.action === 'cancelled' && x.side === e.side) || x.trigger === 'order'));
          if (fate?.action !== 'cancelled') continue;
          why = fate.why || (/到期/.test(fate.reason) ? 'expired' : /已触发/.test(fate.reason) ? 'triggered' : 'manual');
          if (why === 'expired' || (why === 'manual' && log.some(x => x.action === 'order' && x.symbol === e.symbol && x.run === fate.run && x.time > fate.time))) continue;
          at = fate;
        } else if (!e.stop) { noLevels++; continue; }
        // A failed trigger: the price when the fill was tried (the cancel); otherwise the first hourly close past the level.
        const priceAt = async t => (await candles(e.symbol, false, t - t % MIN, t - t % MIN + MIN))[0]?.[1];
        const fill = why === 'triggered' ? {time: Date.parse(at.time), price: await priceAt(Date.parse(at.time))}
          : e.when ? await trigger(e) : {time: t, price: e.price};
        const base = {kind: e.action === 'order' ? 'cancelled' : 'rejected', why, side: e.side, when: e.when, zone: e.zone, level: e.level, stop: e.stop, take: e.take, actual: 0,
          note: brief(e.action === 'rejected' ? e.reason.replace(/^审核(否决：|没有处理，)/, '').replace(/（原计划：[\s\S]*$/, '') || '审核没有处理' : at.reason.replace(/^.*规则没通过：/, ''))};
        // No trigger in time, or the price already past the stop or take-profit there (the fill would be refused): no trade.
        const past = fill?.price && (e.side === 'short' ? fill.price <= e.take || fill.price >= e.stop : fill.price >= e.take || fill.price <= e.stop);
        if (!fill?.price || past) c = {...base, outcome: 'none', alt: 0, done: !!past || (e.when ? expiresAt(e) : t) <= Date.now()};
        else {
          // Old orders don't record a size: use the risk budget the AI had then, as it usually sized to the full budget.
          const estimated = !e.qty, qty = e.qty || riskBudget(totalAt(e.time), before(e.time), e.symbol).budget / Math.abs((e.level || e.price) - e.stop);
          const r = await play({symbol: e.symbol, side: e.side, entry: fill.price, stop: e.stop, take: e.take}, fill.time, fill.time + HORIZON);
          const alt = (e.side === 'short' ? -1 : 1) * qty * (r.exit - fill.price) - 2 * FUT_FEE * qty * fill.price;
          c = {...base, entry: fill.price, entryTime: fill.time, qty, estimated, alt, ...r, done: r.outcome !== 'open' || fill.time + HORIZON <= Date.now()};
        }
        if (at !== e) c.cancelled = at.time;
      }
    } catch (err) { console.error(`${id}: ${err.message}`); continue; }
    if (c) cases.push({id, time: e.time, symbol: e.symbol, gold: e.symbol === GOLD, ...c});
  }
  // Trigger candles: a fill's is the hour that closed just before it (orders fill at the first run after the close); a case's
  // closed at its entry (an hourly close past the level) or, triggered but blocked, just before the attempt.
  const volume = [];
  const triggers = [
    ...log.filter(e => e.trigger === 'order' && OPEN.includes(e.action)).map(e => {
      const exit = log.find(x => x.time > e.time && x.symbol === e.symbol && EXIT.includes(x.action));
      return {id: `fill|${e.time}|${e.symbol}`, time: e.time, symbol: e.symbol, side: e.action === 'short' ? 'short' : 'long', source: 'filled',
        close: Date.parse(e.time) - Date.parse(e.time) % HOUR, pnl: exit?.pnl ?? null, done: !!exit};
    }),
    ...cases.filter(c => c.kind !== 'exit' && c.when && c.entryTime).map(c => ({id: c.id, time: c.time, symbol: c.symbol, side: c.side, source: c.kind,
      close: c.why === 'triggered' ? c.entryTime - c.entryTime % HOUR : c.entryTime, pnl: c.alt, done: c.done})),
  ];
  for (const t of triggers) {
    if (doneVolume.has(t.id)) { volume.push(doneVolume.get(t.id)); continue; }
    try {
      const k = await candles(t.symbol, true, t.close - (LOOK_HOURS + 1) * HOUR, t.close), bar = k.at(-1), prior = k.slice(0, -1);
      if (!bar || bar[0] !== t.close - HOUR || prior.length < 12) continue;
      const ratio = bar[5] / (prior.reduce((a, c) => a + c[5], 0) / prior.length);
      volume.push({...t, ratio: +ratio.toFixed(2), loud: ratio >= VOLUME_X});
    } catch (err) { console.error(`${t.id}: ${err.message}`); }
  }
  fs.writeFileSync(FILE, JSON.stringify({updated: new Date().toISOString(), noLevels, cases, volumeX: VOLUME_X, volume}, null, 1) + '\n');
  const vs = loud => volume.filter(v => v.loud === loud && v.pnl != null), tot = a => a.reduce((x, v) => x + v.pnl, 0).toFixed(2);
  console.log(`volume ≥${VOLUME_X}x on the trigger candle: ${vs(true).length} trades ${tot(vs(true))} USDT; quieter: ${vs(false).length} trades ${tot(vs(false))} USDT`);
  const sum = k => cases.filter(c => c.kind === k).reduce((a, c) => a + c.alt - c.actual, 0);
  console.log(`replay: ${cases.length} cases; held instead of closing ${sum('exit').toFixed(2)}, filling rejected ${sum('rejected').toFixed(2)}, keeping cancelled orders ${sum('cancelled').toFixed(2)} USDT; ${noLevels} rejections without levels`);
})().catch(e => { console.error(e.message); process.exit(1); });
