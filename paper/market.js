// What the AI trader looks at each run.
//   node paper/market.js           → settles positions (stops, take-profits, funding, liquidation), then why the trader was
//                                    woken (WAKE_REASON, paper/wake.js), BTC's daily trend, portfolio, armed orders, today's P&L,
//                                    your track record and risk budget, the daily review's lessons, the mistake ledger, recent decisions (including
//                                    entries the reviewer rejected), the shared news brief (paper/news.js), the focus coins (held,
//                                    armed, majors, gold and the biggest movers: levels, hourly range and the last 12 hourly
//                                    candles each), top movers and futures funding
//   node paper/market.js SOLUSDT   → that coin's 24h stats, hourly range (for the stop), its perpetual (mark, funding),
//                                    last 48 hourly and 30 daily candles
// Candle times are UTC+8 opening times; the last candle of each list is still forming and is marked so.
const fs = require('fs');
const {spawnSync} = require('child_process');
const {MODES, MODE, DAILY_TARGET, ORDERS_ONLY, LESSONS, GOLD, MIN_VOLUME, MIN_FUT_VOLUME, MAX_LEVERAGE, GOLD_MAX_LEVERAGE, START_CASH, RISK_PER_TRADE, DAILY_RISK, MIN_REWARD_RISK, DAILY_LOSS_STOP, SIDE_RISK, BOUNCE_NO_SHORT, BREAKDOWN_SHORT,
  MAX_ORDERS, LOCK_R, orderWhen, utc8, loadState, saveState, readLog, bitget, tickers, futuresTickers, recentChanges, hourlyAtr, atrStop, recentLoss, btcTrend, record, riskBudget, riskToday, dayStart, openRisk, settle, value} = require('./lib');

const pct = (v, d = 2) => `${(+v * 100).toFixed(d)}%`;
const HOUR = 3600000;
// Candles oldest first as numbers. The last one hasn't closed: reading it as a close is how a breakout "closed" that
// later wicked back (the lessons kept saying not to act on an unclosed candle).
const asc = k => k.map(x => x.slice(0, 6).map(Number)).sort((a, b) => a[0] - b[0]);
const forming = (t, span) => `  ← 未收盘，还剩 ${Math.max(1, Math.ceil((t + span - Date.now()) / 60000))} 分钟`;
let ch = {};
const row = t => `${t.symbol.padEnd(14)} last ${t.lastPr}  1h ${ch[t.symbol] ? pct(ch[t.symbol].h1).padStart(7) : '      ?'}  4h ${ch[t.symbol] ? pct(ch[t.symbol].h4).padStart(7) : '      ?'}  24h ${pct(t.change24h).padStart(8)}  vol ${(+t.usdtVolume / 1e6).toFixed(1)}M USDT`;

(async () => {
  const sym = process.argv[2];
  const [tk, ftk] = await Promise.all([tickers(), futuresTickers()]);
  if (sym) {
    const t = tk[sym], f = ftk[sym];
    if (!t && !f) throw new Error(`${sym} 不是 USDT 现货交易对，也不是永续合约`);
    if (t) {
      ch = await recentChanges([sym]);
      console.log(row(t), `\nhigh24 ${t.high24h} low24 ${t.low24h} bid ${t.bidPr} ask ${t.askPr}`);
    } else console.log(`${sym}: no spot pair, perpetual only`);
    const atr = await hourlyAtr(sym, !t), last = +(t || f).lastPr, mult = atrStop(sym);
    console.log(`average hourly range (24h) ${atr.toPrecision(4)} = ${(atr / last * 100).toFixed(2)}% → stop at least ${mult}× = ${(mult * atr).toPrecision(4)} (${(mult * atr / last * 100).toFixed(2)}%) away, take-profit at least ${MIN_REWARD_RISK}× the stop distance`);
    console.log(f ? `perpetual: last ${f.lastPr} mark ${f.markPrice} bid ${f.bidPr} ask ${f.askPr} funding ${pct(f.fundingRate, 4)}/period vol ${(+f.usdtVolume / 1e6).toFixed(1)}M USDT${+f.usdtVolume < (f.symbol === GOLD ? 1e6 : MIN_FUT_VOLUME) ? ' (too thin to trade)' : ''}` : 'perpetual: none');
    if (!t) return;
    const candles = asc(await bitget(`/api/v2/spot/market/candles?symbol=${sym}&granularity=1h&limit=48`));
    console.log('hourly candles, UTC+8 opening time (time, open, high, low, close, base volume); only closed candles count as a close:');
    candles.forEach((c, i) => console.log(utc8(c[0]), c[1], c[2], c[3], c[4], c[5], i === candles.length - 1 ? forming(c[0], HOUR) : ''));
    const daily = asc(await bitget(`/api/v2/spot/market/candles?symbol=${sym}&granularity=1day&limit=30`));
    console.log('daily candles, UTC+8 days (date, open, high, low, close, base volume):');
    daily.forEach((c, i) => console.log(new Date(c[0] + 8 * HOUR).toISOString().slice(0, 10), c[1], c[2], c[3], c[4], c[5], i === daily.length - 1 ? '  ← 今天，未收盘' : ''));
    return;
  }
  // Saved at once, before anything else here can fail (lib.js saveState then logs settle's closes).
  const state = loadState(), settled = await settle(state);
  saveState(state);
  if (process.env.WAKE_REASON) console.log(`== Why you were woken: ${process.env.WAKE_REASON}\n   (you run after every hourly close and in between only when something happens; positions are settled every 15 minutes without you)\n`);
  if (settled.length) console.log(`== Since your last run\n${settled.map(l => '  ' + l).join('\n')}\n`);
  const v = value(state, tk, ftk), day = dayStart(state, v.total), btc = await btcTrend();
  saveState(state);
  console.log(`== BTC daily trend: ${btc.trend.toUpperCase()} (close ${btc.close}, 20-day average ${btc.sma20.toFixed(0)}, 5 days ago ${btc.sma20Before.toFixed(0)})${btc.trend === 'down' ? '\n   → buys and longs are blocked (gold excepted). Short weak coins or wait.' : ''}`);
  const stall = `12-hour high ${btc.high12} made ${btc.high12Age} closed hours ago${btc.stalled ? ', rebound stalled' : ''}`;
  console.log(`   BTC is ${(btc.bounce * 100).toFixed(1)}% above its 3-day low ${btc.low3}; ${stall}${btc.bounce >= BOUNCE_NO_SHORT ? (btc.stalled ? `\n   → ≥${BOUNCE_NO_SHORT * 100}% off the low but the rebound has stalled: shorts are allowed`
    : `\n   → new shorts are blocked (gold excepted) until the rebound stalls (high ≥3 closed hours old, last close ≥1% under it) or BTC is within ${BOUNCE_NO_SHORT * 100}% of its 3-day low; short orders can still be armed now (checked again when they fill)`) : ''}`);
  console.log(`   BTC's last close ${btc.last} is ${(btc.off7 * 100).toFixed(1)}% above its 7-day low ${btc.low7}${btc.off7 > BREAKDOWN_SHORT
    ? `\n   → breakdown shorts (order below … short) are blocked, armed or filling, until BTC is within ${BREAKDOWN_SHORT * 100}% of its 7-day low: in a range after a crash they all got pulled back (0 of 10). Short the range top with order reject instead.`
    : `: breakdown shorts allowed`}\n`);
  console.log(`== Mode: ${MODE} (${MODES[MODE].label}) — risk ${RISK_PER_TRADE * 100}%/entry (gold half), same-side ${SIDE_RISK * 100}%, daily loss limit ${DAILY_LOSS_STOP * 100}%, leverage ≤${MAX_LEVERAGE}x (gold ≤${Math.min(GOLD_MAX_LEVERAGE, MAX_LEVERAGE)}x)${DAILY_TARGET ? `, target +${DAILY_TARGET} USDT/day` : ''}${ORDERS_ONLY ? ', entries by order only' : ''}\n`);
  console.log(`== Portfolio (${new Date().toISOString()})\ntotal ${v.total.toFixed(2)} USDT (start ${state.start || START_CASH}, ${((v.total / (state.start || START_CASH) - 1) * 100).toFixed(2)}%), cash ${v.cash.toFixed(2)}`);
  v.positions.forEach(p => console.log(`  spot ${p.symbol} qty ${p.qty} value ${p.value.toFixed(2)} cost ${p.cost.toFixed(2)} pnl ${p.pnlPct.toFixed(2)}%`));
  v.futures.forEach(f => console.log(`  ${f.side.toUpperCase()} ${f.symbol} ${f.leverage}x qty ${f.qty} entry ${f.entry} now ${f.price} equity ${f.value.toFixed(2)} cost ${f.cost.toFixed(2)} pnl ${f.pnlPct.toFixed(2)}% stop ${f.stop} take ${f.take} liquidation ${f.liq.toPrecision(6)} funding paid ${f.funding.toFixed(4)}${state.futures[f.symbol].stop0 ? ` initial stop ${state.futures[f.symbol].stop0}${state.futures[f.symbol].locked ? ' (profit locked by code: stop trails, M16)' : ` (code locks profit from ${LOCK_R}R, M16)`}` : ''}${state.futures[f.symbol].invalid ? ` — may close early only after an hourly close ${f.side === 'short' ? '≥' : '≤'} ${state.futures[f.symbol].invalid} (its failure level) or at ≥1R profit` : ''}`));
  console.log(state.orders.length ? `armed orders (${state.orders.length}/${MAX_ORDERS}; filled at the first run after the trigger closes):\n${state.orders.map(o => `  ${o.argv.slice(0, -1).join(' ')} — fills after: ${orderWhen(o)}, expires ${o.expires.slice(5, 16)} UTC (amend to move its stop / take-profit or extend it)`).join('\n')}` : 'armed orders: none');
  const today = v.total / day.total - 1, todayUsdt = v.total - day.total;
  console.log(`today (UTC+8 ${day.date}) ${(today * 100).toFixed(2)}% (${todayUsdt >= 0 ? '+' : ''}${todayUsdt.toFixed(2)} USDT) from ${day.total.toFixed(2)}${today <= -DAILY_LOSS_STOP ? ' → DAILY LOSS LIMIT HIT, no new entries today' : ''}`);
  const used = riskToday(readLog());
  console.log(`daily risk: today's fills risk ${used.toFixed(2)} of ${(day.total * DAILY_RISK).toFixed(2)} USDT at their stops (${DAILY_RISK * 100}% of the day's start, win or lose); an order filling past that shrinks or is dropped`);
  if (DAILY_TARGET) console.log(`daily target +${DAILY_TARGET} USDT: ${todayUsdt >= DAILY_TARGET ? 'HIT — protect it, tighten stops and only take A+ setups' : `${(DAILY_TARGET - todayUsdt).toFixed(2)} USDT to go`}`);
  const rec = record(readLog()), crypto = riskBudget(v.total, readLog(), 'BTCUSDT'), gold = riskBudget(v.total, readLog(), GOLD);
  console.log(`\n== Your track record (${rec.exits.length} exits)\nwins ${rec.wins}, losses ${rec.losses}${rec.exits.length ? `, win rate ${(rec.wins / rec.exits.length * 100).toFixed(0)}%` : ''}, average win ${rec.avgWin.toFixed(2)}, average loss ${rec.avgLoss.toFixed(2)}, total ${rec.total.toFixed(2)} USDT, current losing streak ${rec.streak}`);
  rec.exits.slice(-10).forEach(e => console.log(`  ${e.time.slice(0, 16)} ${e.action}${e.trigger ? '(' + e.trigger + ')' : ''} ${e.symbol}${e.side ? ' ' + e.side : ''} pnl ${e.pnl.toFixed(2)} — ${e.reason.slice(0, 80)}`));
  const b = (r, name) => `${name} ${r.budget.toFixed(2)} USDT${r.halved ? ` (halved: ${r.streak} ${name} losses in a row)` : ''}`;
  console.log(`risk budget per entry if the stop is hit (losing streaks counted apart, break-even scratches skipped): ${b(crypto, 'crypto')}, ${b(gold, 'gold')}`);
  const open = openRisk(state), cap = v.total * SIDE_RISK;
  console.log(`same-side cap ${cap.toFixed(2)} USDT (${SIDE_RISK * 100}%, gold excepted): longs already risk ${open.long.toFixed(2)}, shorts ${open.short.toFixed(2)} → room for ${Math.max(0, cap - open.long).toFixed(2)} more long risk, ${Math.max(0, cap - open.short).toFixed(2)} more short risk`);
  const log = readLog(), cooling = [...new Set(log.filter(e => e.symbol).map(e => e.symbol))].flatMap(s => ['long', 'short'].map(side => [s, side, recentLoss(log, s, side)])).filter(c => c[2]);
  if (cooling.length) console.log(`cooldown (losing exit < 2h ago, same coin and side blocked): ${cooling.map(([s, side, e]) => `${s} ${side} until ${new Date(Date.parse(e.time) + 2 * 3600000).toISOString().slice(11, 16)} UTC`).join(', ')}`);
  if (fs.existsSync(LESSONS)) console.log(`\n== Lessons from your daily review (follow them unless the market clearly changed)\n${fs.readFileSync(LESSONS, 'utf8').replace(/^<!--.*-->\n/, '').trim()}`);
  // The mistake ledger (paper/mistakes.js): every mistake that has cost money, kept for good, unlike the daily lessons.
  const ledger = spawnSync(process.execPath, [require.resolve('./mistakes.js'), 'brief'], {encoding: 'utf8'});
  console.log(`\n== Mistake ledger 错题本 (each one lost money before and is never dropped; check every plan against all of them, the reviewer rejects repeats; \`node paper/mistakes.js\` for the evidence)\n${(ledger.stdout || ledger.stderr).trim()}`);
  console.log('\n== Your last 10 decisions (UTC+8)');
  readLog().filter(e => e.action !== 'gold').slice(-10).forEach(e => console.log(`  ${utc8(Date.parse(e.time))} ${e.action} ${e.symbol || ''}${e.leverage ? ' ' + e.leverage + 'x' : ''} ${e.usdt ? e.usdt.toFixed(2) + ' USDT' : ''}${e.pnl != null ? ' pnl ' + e.pnl.toFixed(2) : ''} — ${e.reason.replace(/〔审核：[\s\S]*?〕/g, '').slice(0, 220)}`));
  const liquid = Object.values(tk).filter(t => +t.usdtVolume >= MIN_VOLUME);
  ch = await recentChanges([...new Set([...liquid.map(t => t.symbol), ...Object.keys(state.positions), GOLD, 'BTCUSDT', 'ETHUSDT'])]);
  const h4 = t => ch[t.symbol]?.h4 ?? 0;
  // One news brief, four times a day (paper/news.js), instead of each wallet searching gold news hourly.
  const news = spawnSync(process.execPath, [require.resolve('./news.js')], {encoding: 'utf8'});
  console.log(`\n== News brief (gold, BTC and crypto, events ahead; shared, refreshed every 6 hours)\n${(news.stdout || news.stderr).trim()}`);
  // The focus coins in one block each, so a run needs one call instead of a market.js SYMBOL per coin (about 9 tool
  // calls a run, each re-reading the whole context, were most of the cost).
  const perps = Object.values(ftk).filter(f => +f.usdtVolume >= MIN_FUT_VOLUME && f.symbol !== GOLD);
  const movers = [...perps.slice().sort((a, b) => a.change24h - b.change24h).slice(0, 2), ...liquid.slice().sort((a, b) => Math.abs(h4(b)) - Math.abs(h4(a))).slice(0, 2)].map(t => t.symbol);
  const list = [...new Set([...Object.keys(state.futures), ...Object.keys(state.positions), ...state.orders.map(o => o.symbol), 'BTCUSDT', 'ETHUSDT', 'SOLUSDT', GOLD, ...movers])].filter(s => tk[s] || ftk[s]).slice(0, 11);
  console.log(`\n== Focus coins (held, armed, majors, gold, biggest movers; UTC+8 times; run market.js SYMBOL only for another coin or the full 48 hourly / 30 daily candles)`);
  for (let i = 0; i < list.length; i += 4) {
    if (i) await new Promise(r => setTimeout(r, 1000));
    for (const text of await Promise.all(list.slice(i, i + 4).map(s => focus(s, tk[s], ftk[s], state)))) console.log(text);
  }
  const by = (key, dir) => liquid.slice().sort((a, b) => dir * (key(b) - key(a))).slice(0, 6).map(row).join('\n');
  console.log(`\n== Top gainers 24h (≥${MIN_VOLUME / 1e6}M volume, ${liquid.length} tradable coins)\n${by(t => +t.change24h, 1)}`);
  console.log(`\n== Top losers 24h\n${by(t => +t.change24h, -1)}`);
  console.log(`\n== Top gainers 4h\n${by(h4, 1)}`);
  console.log(`\n== Top losers 4h\n${by(h4, -1)}`);
  const fr = f => `${f.symbol.padEnd(14)} funding ${pct(f.fundingRate, 4).padStart(9)}  24h ${pct(f.change24h).padStart(8)}  vol ${(+f.usdtVolume / 1e6).toFixed(0)}M`;
  const byRate = dir => perps.slice().sort((a, b) => dir * (b.fundingRate - a.fundingRate)).slice(0, 5).map(fr).join('\n');
  console.log(`\n== Perpetual futures (${perps.length} contracts ≥${MIN_FUT_VOLUME / 1e6}M volume, gold aside)\n${['BTCUSDT', 'ETHUSDT'].filter(s => ftk[s]).map(s => fr(ftk[s])).join('\n')}`);
  console.log(`highest funding (crowded longs):\n${byRate(1)}\nlowest funding (crowded shorts):\n${byRate(-1)}`);
})().catch(e => { console.error(e.message); process.exit(1); });

// One coin's block: price and changes, hourly range and the minimum stop, the last 12 closed hours' high and low, the
// 20-day range and average, funding, any armed order or position on it, and the last 12 hourly candles (the forming one marked).
async function focus(sym, t, f, state) {
  try {
    const q = t ? `/api/v2/spot/market/candles?symbol=${sym}&granularity=` : `/api/v2/mix/market/candles?productType=USDT-FUTURES&symbol=${sym}&granularity=`;
    const [h, d] = (await Promise.all([bitget(q + (t ? '1h' : '1H') + '&limit=25'), bitget(q + (t ? '1day' : '1D') + '&limit=21')])).map(asc);
    const closed = h.slice(0, -1), last = +(t || f).lastPr;
    const atr = h.slice(1).reduce((a, [, , hi, lo], i) => a + Math.max(hi - lo, Math.abs(hi - h[i][4]), Math.abs(lo - h[i][4])), 0) / (h.length - 1);
    const h12 = closed.slice(-12), hi = h12.reduce((a, c) => c[2] > a[2] ? c : a), lo = h12.reduce((a, c) => c[3] < a[3] ? c : a);
    const days = d.slice(0, -1).slice(-20), sma = days.reduce((a, c) => a + c[4], 0) / days.length;
    const px = v => +(+v).toPrecision(6), o = state.orders.find(x => x.symbol === sym), p = state.futures[sym] || state.positions[sym];
    const lines = [`${sym}  last ${px(last)}  1h ${pct(last / closed.at(-1)[4] - 1)}  4h ${pct(last / closed.at(-4)[4] - 1)}  24h ${pct((t || f).change24h)}  hourly range ${px(atr)} (${pct(atr / last)}) → min stop ${px(atrStop(sym) * atr)}${f ? `  funding ${pct(f.fundingRate, 4)}` : ''}`,
      `  last 12 closed hours: high ${px(hi[2])} (${utc8(hi[0]).slice(6)}), low ${px(lo[3])} (${utc8(lo[0]).slice(6)}) · 20 days: high ${px(Math.max(...days.map(c => c[2])))}, low ${px(Math.min(...days.map(c => c[3])))}, average close ${px(sma)} (now ${last > sma ? 'above' : 'below'})`];
    if (o) { const at = o.when === 'reject' ? o.zone : o.level; lines.push(`  armed: ${o.side} ${orderWhen(o)}, stop ${o.stop} take ${o.take} — ${o.when === 'reject' ? 'the zone' : 'the level'} is ${Math.abs((at - last) / atr).toFixed(1)} hourly ranges ${at > last ? 'above' : 'below'} the price`); }
    if (p) lines.push(`  held: ${p.side || 'spot long'} entry ${px(p.entry || p.cost / p.qty)} stop ${p.stop} take ${p.take}${p.invalid ? ` failure level ${p.invalid}` : ''}`);
    lines.push(`  hourly (open time, O H L C vol): ${h.slice(-12).map((c, i, a) => `${utc8(c[0]).slice(6)} ${px(c[1])} ${px(c[2])} ${px(c[3])} ${px(c[4])} ${Math.round(c[5])}${i === a.length - 1 ? forming(c[0], HOUR).replace('  ←', ' ←') : ''}`).join(' | ')}`);
    return lines.join('\n');
  } catch (e) { return `${sym}: no data (${e.message})`; }
}
