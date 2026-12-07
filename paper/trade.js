// Executes the AI trader's paper orders at Bitget's live prices and logs them with the reason.
// Spot:
//   node paper/trade.js buy  SYMBOL USDT_AMOUNT STOP TAKE "reason"   (fills at the ask, 0.1% fee)
//   node paper/trade.js sell SYMBOL PERCENT "reason"                 (sells that % of the position at the bid)
// USDT-M perpetual futures (isolated margin, 0.06% fee, one position per coin):
//   node paper/trade.js long  SYMBOL MARGIN_USDT LEVERAGE STOP TAKE "reason"   (opens at the ask)
//   node paper/trade.js short SYMBOL MARGIN_USDT LEVERAGE STOP TAKE "reason"   (opens at the bid)
//   node paper/trade.js close SYMBOL PERCENT "reason"                          (closes that % of the position)
// Both:
//   node paper/trade.js stops SYMBOL STOP TAKE "reason"    (moves a position's stop-loss / take-profit)
// Orders (an entry that waits for an hourly close past a level; paper/orders.js fills it at the next run after that close):
//   node paper/trade.js order above|below LEVEL buy|long|short SYMBOL … "reason"   (the entry's own arguments follow;
//                                                           checked as if filled at LEVEL, then reviewed like any entry)
//   node paper/trade.js cancel SYMBOL "reason"             (drops that coin's order)
// Decisions:
//   node paper/trade.js hold "reason"                      (records a no-trade decision)
//   node paper/trade.js gold buy|watch|sell "view"         (records this run's view on gold, shown on paper.html;
//                                                           buy = a buy setup is here now, sell = bearish / would sell)
// Enforces the rules (the percentages and leverage come from the wallet's mode, MODES in lib.js): liquid coins only,
// a cap per coin (futures: by margin), a cap on futures margin in total, a leverage cap, ≤3 trades per run.
// Every entry (buy, long, short) also needs:
//   - a stop at least 1.5× the coin's average hourly range away (gold 2×; for futures, before the liquidation price),
//   - a take-profit at least 1.5× as far as the stop,
//   - size such that hitting the stop loses at most the mode's risk per trade (half after 3 losing exits in a row),
//   - no buying or going long while BTC's daily trend is down, and no shorting while BTC is ≥5% above its 3-day low
//     unless that rebound has stalled (its 12-hour high ≥3 closed hours old and the last close ≥1% under it);
//     a short order can still be armed during the rebound, the rule is checked when it fills,
//   - all crypto positions on the same side within the mode's same-side risk if every stop is hit (gold is exempt from these three),
//   - no new entries once the portfolio is down the mode's daily loss limit, and no adding to a losing spot position,
//   - no re-entry on the same coin and side within 2 hours of a losing exit there.
// In a wallet whose mode is orders-only (MODES in lib.js), every entry must be an order.
// Gold trades at half the risk and at most 3x. The losing streak is counted apart for gold and for crypto.
// Spot coins need ≥10M USDT of 24h volume (gold ≥1M).
// Stops, take-profits, funding and liquidation are applied by settle (lib.js) every run.
// With PROPOSALS_FILE set (the trader's pass in CI), an entry that passes every rule is queued there instead of
// filled, and a second AI approves or rejects it afterwards (paper/review.js). Exits and stop moves happen at once.
const fs = require('fs');
const {GOLD, FEE, MIN_VOLUME, MAX_WEIGHT, MAX_TRADES_PER_RUN, FUT_FEE, MIN_FUT_VOLUME, MAX_LEVERAGE, MAX_FUT_MARGIN,
  GOLD_MAX_LEVERAGE, MIN_REWARD_RISK, COOLDOWN_HOURS, DAILY_LOSS_STOP, SIDE_RISK, BOUNCE_NO_SHORT, MAX_ORDERS, ORDER_HOURS, ORDERS_ONLY,
  loadState, saveState, readLog, appendLog, tickers, futuresTickers, hourlyAtr, atrStop, recentLoss, btcTrend, riskBudget, dayStart,
  liqPrice, openRisk, sellSpot, closeFutures, settle, value} = require('./lib');

const fail = msg => { console.error('REJECTED: ' + msg); process.exit(1); };
const TRADES = ['buy', 'sell', 'long', 'short', 'close'];
const USAGE = '用法: buy SYMBOL USDT STOP TAKE "reason" | sell SYMBOL PERCENT "reason" | long/short SYMBOL MARGIN LEVERAGE STOP TAKE "reason" | close SYMBOL PERCENT "reason" | stops SYMBOL STOP TAKE "reason" | order above|below LEVEL buy|long|short SYMBOL … "reason" | cancel SYMBOL "reason" | hold "reason" | gold buy|watch|sell "view"';
const fmt = v => (+v).toPrecision(6);
const PROPOSALS = process.env.PROPOSALS_FILE;
const proposals = () => PROPOSALS && fs.existsSync(PROPOSALS) ? fs.readFileSync(PROPOSALS, 'utf8').trim().split('\n').filter(Boolean).length : 0;

(async () => {
  let [action, ...args] = process.argv.slice(2);
  // An order: `order above|below LEVEL` in front of an entry's own arguments.
  let order = null;
  if (action === 'order') {
    const [when, level] = [args.shift(), +args.shift()];
    action = args.shift();
    if (!['above', 'below'].includes(when) || !(level > 0) || !['buy', 'long', 'short'].includes(action)) fail(USAGE);
    order = {when, level};
  }
  if (action === 'cancel') {
    const [symbol, reason] = args, state = loadState(), had = state.orders.filter(o => o.symbol === symbol);
    if (!had.length) fail(`没有 ${symbol} 的挂单`);
    if (!reason) fail(USAGE);
    state.orders = state.orders.filter(o => o.symbol !== symbol);
    saveState(state);
    const {side, when, level, stop, take, qty, risk, placed} = had[0];
    appendLog({action: 'cancelled', symbol, side, when, level, stop, take, qty, risk, placed, reason});
    return console.log(`OK cancelled the ${symbol} order`);
  }
  if (action === 'hold' || action === 'gold') {
    const stance = action === 'gold' ? args.shift() : undefined;
    if (action === 'gold' && !['buy', 'watch', 'sell'].includes(stance)) fail('用法: gold buy|watch|sell "view"');
    if (!args[0]) fail('需要理由');
    appendLog({action, stance, reason: args[0]});
    return console.log(`OK ${action} recorded`);
  }
  const symbol = args[0];
  if (![...TRADES, 'stops'].includes(action) || !/^[A-Z0-9]+USDT$/.test(symbol || '')) fail(USAGE);
  const run = process.env.RUN_ID || 'local';
  if (action !== 'stops' && !process.env.ORDER_FILL && readLog().filter(e => e.run === run && TRADES.includes(e.action) && !e.trigger).length + proposals() >= MAX_TRADES_PER_RUN) fail(`每次最多 ${MAX_TRADES_PER_RUN} 笔交易`);

  const state = loadState();
  // Settle first so a stop or liquidation since the last check can't be traded around.
  (await settle(state)).forEach(l => console.log('SETTLED ' + l));
  saveState(state);
  const [tk, ftk] = await Promise.all([tickers(), futuresTickers()]);
  const v = value(state, tk, ftk);

  if (action === 'sell') {
    const [, pctStr, reason] = args, pct = +pctStr, t = tk[symbol];
    if (!(pct > 0) || !reason) fail(USAGE);
    if (!state.positions[symbol]) fail(`没有持有 ${symbol}`);
    const r = sellSpot(state, symbol, Math.min(pct, 100) / 100, +t.bidPr, {reason});
    saveState(state);
    return console.log(`OK sold ${r.qty} ${symbol} @ ${t.bidPr} for ${r.back.toFixed(2)} USDT (pnl ${r.pnl.toFixed(2)})`);
  }
  if (action === 'close') {
    const [, pctStr, reason] = args, pct = +pctStr, t = ftk[symbol], p = state.futures[symbol];
    if (!(pct > 0) || !reason) fail(USAGE);
    if (!p) fail(`没有 ${symbol} 合约仓位`);
    const price = p.side === 'long' ? +t.bidPr : +t.askPr;
    const r = closeFutures(state, symbol, Math.min(pct, 100) / 100, price, {reason});
    saveState(state);
    return console.log(`OK closed ${Math.min(pct, 100)}% of ${symbol} ${p.side} @ ${price}, got back ${r.back.toFixed(2)} USDT (pnl ${r.pnl.toFixed(2)})`);
  }
  if (action === 'stops') {
    const [stop, take, reason] = [+args[1], +args[2], args[3]], f = state.futures[symbol], p = f || state.positions[symbol];
    if (!p) fail(`没有 ${symbol} 仓位`);
    if (!reason || !(stop > 0) || !(take > 0)) fail(USAGE);
    const long = !f || f.side === 'long', price = +(f ? ftk : tk)[symbol].lastPr;
    if (long ? !(stop < price && take > price) : !(stop > price && take < price)) fail(`止损要在现价 ${price} ${long ? '下方' : '上方'}，止盈在${long ? '上方' : '下方'}`);
    if (f && (long ? stop <= liqPrice(f) : stop >= liqPrice(f))) fail(`止损 ${stop} 在强平价 ${fmt(liqPrice(f))} 之外`);
    Object.assign(p, {stop, take, checked: p.checked || new Date().toISOString()});
    saveState(state);
    appendLog({action, symbol, side: f?.side, stop, take, reason});
    return console.log(`OK ${symbol} stop ${stop} take ${take}`);
  }

  // Entries: buy, long, short.
  const futures = action !== 'buy', t = (futures ? ftk : tk)[symbol];
  if (!t) fail(`${symbol} 不是 USDT ${futures ? '永续合约' : '现货交易对'}`);
  const long = action !== 'short', price = order ? order.level : long ? +t.askPr : +t.bidPr;
  let amount, leverage, stop, take, reason;
  if (futures) [amount, leverage, stop, take, reason] = [+args[1], +args[2], +args[3], +args[4], args[5]];
  else [amount, leverage, stop, take, reason] = [+args[1], 1, +args[2], +args[3], args[4]];
  if (!(amount > 0) || !(stop > 0) || !(take > 0) || !reason) fail(USAGE);
  if (ORDERS_ONLY && !order && !process.env.ORDER_FILL) fail(`这个钱包只用挂单进场：用 order above|below LEVEL ${action} … 挂在关键位，小时线收过去才成交`);
  const exposure = amount * leverage, fee = exposure * (futures ? FUT_FEE : FEE);
  // The entry's levels and size, kept with proposals, orders and their rejections so paper/replay.js can play them out.
  const plan = () => ({price, stop, take, qty: exposure / price, risk: loss, ...order});

  const day = dayStart(state, v.total);
  saveState(state);
  if (v.total < day.total * (1 - DAILY_LOSS_STOP)) fail(`今天已经亏了 ${((1 - v.total / day.total) * 100).toFixed(1)}%（从 ${day.total.toFixed(2)} 到 ${v.total.toFixed(2)}），今天不再开新仓`);
  // An order is checked for the cooldown when it fills, not when it is placed.
  const lost = !order && recentLoss(readLog(), symbol, long ? 'long' : 'short');
  if (lost) fail(`${symbol} ${new Date(lost.time).toISOString().slice(11, 16)}（UTC）刚${long ? '多单' : '空单'}亏损出场（${lost.pnl.toFixed(2)} USDT），${COOLDOWN_HOURS} 小时内不再开同方向的仓；之前止损后马上重进的三笔全亏了，等新的结构出来再说`);
  if (symbol !== GOLD) {
    const btc = await btcTrend();
    if (long && btc.trend === 'down') fail(`比特币日线是下跌趋势（${fmt(btc.close)} 低于正在下降的 20 日均线 ${fmt(btc.sma20)}），不做多；可以做空弱势币，或等比特币站回 20 日均线`);
    // Arming a short order is allowed during the rebound: the rule is checked again when it fills (paper/orders.js).
    // Blocking it left no order armed for when the rebound stalled (12-05/06: 37 hours with nothing placed).
    if (!long && !order && btc.bounce >= BOUNCE_NO_SHORT && !btc.stalled) fail(`比特币已经从 3 天低点 ${fmt(btc.low3)} 反弹了 ${(btc.bounce * 100).toFixed(1)}%（≥${BOUNCE_NO_SHORT * 100}%），而且反弹还没停（12 小时高点 ${fmt(btc.high12)} 是 ${btc.high12Age} 小时前）；等高点至少 3 小时没再创新、小时线收在高点 1% 以下，或比特币跌回低点附近再空`);
  }
  // Gold tracks the metal, not a thin small cap, so it keeps the old 1M floor; XAUT often trades under 10M a day.
  const minVolume = futures ? MIN_FUT_VOLUME : symbol === GOLD ? 1e6 : MIN_VOLUME;
  if (+t.usdtVolume < minVolume) fail(`${symbol} 24h 成交额 ${(+t.usdtVolume / 1e6).toFixed(1)}M < ${minVolume / 1e6}M USDT`);
  if (long ? !(stop < price && take > price) : !(stop > price && take < price)) fail(`${action} 的止损要在${order ? '触发价' : '现价'} ${price} ${long ? '下方' : '上方'}，止盈在${long ? '上方' : '下方'}`);
  const risk = Math.abs(price - stop), atr = await hourlyAtr(symbol, futures), mult = atrStop(symbol);
  if (risk < mult * atr) fail(`止损离现价只有 ${fmt(risk)}（${(risk / price * 100).toFixed(2)}%），小于 ${mult} 倍小时平均波动 ${fmt(mult * atr)}（${(mult * atr / price * 100).toFixed(2)}%），正常波动就会打到；止损放远一点、仓位缩小`);
  if (Math.abs(take - price) < MIN_REWARD_RISK * risk) fail(`止盈距离 ${fmt(Math.abs(take - price))} 不到止损距离 ${fmt(risk)} 的 ${MIN_REWARD_RISK} 倍，赚亏比不够`);
  const {streak, halved, budget} = riskBudget(v.total, readLog(), symbol);
  const loss = exposure * risk / price + fee * 2;
  if (loss > budget) {
    const most = budget / (risk / price + (futures ? FUT_FEE : FEE) * 2) / leverage;
    fail(`打到止损会亏 ${loss.toFixed(2)} USDT，超过上限 ${budget.toFixed(2)}（组合的 ${(budget / v.total * 100).toFixed(2)}%${symbol === GOLD ? '，黄金减半' : ''}${halved ? `，${symbol === GOLD ? '黄金' : '币'}已连亏 ${streak} 笔所以减半` : ''}）；${futures ? '保证金' : '金额'}最多 ${most.toFixed(2)} USDT`);
  }
  if (symbol !== GOLD) {
    const side = long ? 'long' : 'short', open = openRisk(state)[side], cap = v.total * SIDE_RISK;
    if (open + loss > cap) fail(`同方向（${long ? '做多' : '做空'}）的仓位打到止损已经会亏 ${open.toFixed(2)} USDT，加上这笔 ${loss.toFixed(2)} 超过组合的 ${SIDE_RISK * 100}%（${cap.toFixed(2)}）；比特币和山寨币通常一起涨跌，这笔打到止损最多只能亏 ${Math.max(0, cap - open).toFixed(2)} USDT`);
  }

  if (!futures) {
    if (amount > state.cash) fail(`现金只有 ${state.cash.toFixed(2)} USDT`);
    if (amount < 1) fail('Bitget 现货每笔至少 1 USDT');
    const held = v.positions.find(p => p.symbol === symbol);
    if (held && held.pnlPct < 0) fail(`${symbol} 现在亏 ${held.pnlPct.toFixed(2)}%，不在亏损的仓位上加码`);
    if ((held?.value || 0) + amount > v.total * MAX_WEIGHT) fail(`${symbol} 会超过组合的 ${MAX_WEIGHT * 100}%（最多再买 ${(v.total * MAX_WEIGHT - (held?.value || 0)).toFixed(2)} USDT）`);
    if (PROPOSALS) return propose(symbol, loss, long, plan());
    if (order) return arm(state, order, symbol, long, plan(), reason);
    const qty = amount * (1 - FEE) / price, p = state.positions[symbol] || {qty: 0, cost: 0};
    state.positions[symbol] = {qty: p.qty + qty, cost: p.cost + amount, stop, take, checked: new Date().toISOString()};
    state.cash -= amount;
    saveState(state);
    appendLog({action, symbol, price, qty, usdt: amount, fee, stop, take, reason, ...filled()});
    return console.log(`OK bought ${qty} ${symbol} @ ${price} for ${amount} USDT, stop ${stop} take ${take}, risk ${loss.toFixed(2)} USDT`);
  }

  const maxLev = symbol === GOLD ? Math.min(GOLD_MAX_LEVERAGE, MAX_LEVERAGE) : MAX_LEVERAGE;
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > maxLev) fail(`${symbol === GOLD ? '黄金' : ''}杠杆要是 1 到 ${maxLev} 的整数`);
  if (state.futures[symbol]) fail(`已经有 ${symbol} ${state.futures[symbol].side} 仓位，先 close 再开`);
  if (exposure < 5) fail('仓位价值至少 5 USDT');
  if (amount + fee > state.cash) fail(`现金只有 ${state.cash.toFixed(2)} USDT（保证金 + 手续费 ${(amount + fee).toFixed(2)}）`);
  const used = v.futures.reduce((a, f) => a + f.margin, 0);
  if (amount > v.total * MAX_WEIGHT) fail(`保证金会超过组合的 ${MAX_WEIGHT * 100}%（最多 ${(v.total * MAX_WEIGHT).toFixed(2)} USDT）`);
  if (used + amount > v.total * MAX_FUT_MARGIN) fail(`合约保证金合计会超过组合的 ${MAX_FUT_MARGIN * 100}%（还能用 ${(v.total * MAX_FUT_MARGIN - used).toFixed(2)} USDT）`);
  const now = new Date().toISOString();
  const pos = {side: action, qty: exposure / price, entry: price, margin: amount, cost: amount + fee, leverage, stop, take, funding: 0, opened: now, checked: now};
  const liq = liqPrice(pos);
  if (long ? stop <= liq : stop >= liq) fail(`止损 ${stop} 在强平价 ${fmt(liq)} 之外，降低杠杆或把止损挪近`);
  if (PROPOSALS) return propose(symbol, loss, long, plan());
  if (order) return arm(state, order, symbol, long, plan(), reason);
  state.futures[symbol] = pos;
  state.cash -= amount + fee;
  saveState(state);
  appendLog({action, symbol, price, qty: pos.qty, leverage, margin: amount, usdt: exposure, fee, stop, take, liq, reason, ...filled()});
  console.log(`OK ${action} ${pos.qty} ${symbol} @ ${price}, ${leverage}x, margin ${amount} USDT, liquidation ${fmt(liq)}, risk ${loss.toFixed(2)} USDT`);
})().catch(e => fail(e.message));

function propose(symbol, loss, long, plan) {
  const order = process.argv[2] === 'order';
  fs.appendFileSync(PROPOSALS, JSON.stringify({time: new Date().toISOString(), argv: process.argv.slice(2), symbol, side: long ? 'long' : 'short', risk: loss, plan}) + '\n');
  console.log(order ? `OK proposed order: passes every rule at the trigger (risk ${loss.toFixed(2)} USDT). A second AI reviews it after this run; once approved it waits up to ${ORDER_HOURS}h and fills at the first run after an hourly close ${process.argv[3]} ${process.argv[4]}, with the rules checked again then.`
    : `OK proposed: passes every rule (risk ${loss.toFixed(2)} USDT). A second AI reviews it after this run and fills it at the price then, or rejects it.`);
}

// Arms an order that passed the rules at its trigger (and the review): one per coin, MAX_ORDERS at once.
function arm(state, {when, level}, symbol, long, {stop, take, qty, risk}, reason) {
  state.orders = state.orders.filter(o => o.symbol !== symbol);
  if (state.orders.length >= MAX_ORDERS) fail(`最多同时挂 ${MAX_ORDERS} 张单，先 cancel 一张`);
  const now = Date.now(), side = long ? 'long' : 'short';
  state.orders.push({symbol, side, when, level, stop, take, qty, risk, argv: process.argv.slice(5), placed: new Date(now).toISOString(), expires: new Date(now + ORDER_HOURS * 3600000).toISOString()});
  saveState(state);
  appendLog({action: 'order', symbol, side, when, level, stop, take, qty, risk, reason});
  console.log(`OK order armed: ${process.argv[5]} ${symbol} once an hourly candle closes ${when} ${level}, for ${ORDER_HOURS}h`);
}
// An entry filled by paper/orders.js is tagged, so it doesn't count toward the trader's trades per run.
const filled = () => process.env.ORDER_FILL ? {trigger: 'order'} : {};
