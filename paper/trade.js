// Executes the AI trader's paper orders at Bitget's live prices and logs them with the reason.
// Spot:
//   node paper/trade.js buy  SYMBOL USDT_AMOUNT STOP TAKE "reason"   (fills at the ask, 0.1% fee)
//   node paper/trade.js sell SYMBOL PERCENT "reason"                 (sells that % of the position at the bid)
// USDT-M perpetual futures (isolated margin, 0.06% fee, one position per coin):
//   node paper/trade.js long  SYMBOL MARGIN_USDT LEVERAGE STOP TAKE "reason"   (opens at the ask)
//   node paper/trade.js short SYMBOL MARGIN_USDT LEVERAGE STOP TAKE "reason"   (opens at the bid)
//   node paper/trade.js close SYMBOL PERCENT "reason"                          (closes that % of the position)
// A position filled from an order keeps a failure level: its trigger level a third of an hourly range back the other way.
// Closing it early (sell / close) is allowed only once an hourly candle has closed past that level, or at ≥1R profit;
// otherwise the stop and take-profit decide. By 12-09 the AI's own early exits were 1 win in 19 (−142.3 USDT), and the
// replay put them about 26 USDT behind simply holding.
// Both:
//   node paper/trade.js stops SYMBOL STOP TAKE "reason"    (moves a position's stop-loss / take-profit)
// Orders (an entry that waits for an hourly close past a level; paper/orders.js fills it at the next run after that close):
//   node paper/trade.js order above|below LEVEL buy|long|short SYMBOL … "reason"   (the entry's own arguments follow;
//                                                           checked as if filled at LEVEL, then reviewed like any entry)
//   node paper/trade.js order reject ZONE LEVEL long|short SYMBOL … "reason"   (a failed push: fills once price has reached
//                                                           ZONE and an hourly candle closes back past LEVEL, e.g. a short
//                                                           after a wick into the top of a range closes back under it)
//   node paper/trade.js amend SYMBOL STOP TAKE [AMOUNT] "reason"   (moves an armed order's stop / take-profit, and its size
//                                                           if given, and extends it ORDER_HOURS from now; the trigger stays,
//                                                           every rule is checked again; with PROPOSALS_FILE a bigger size,
//                                                           looser stop or farther take-profit goes to the reviewer like a new
//                                                           order, shrinking or tightening is direct; counts as a trade per run)
//   node paper/trade.js cancel SYMBOL "reason"             (drops that coin's order)
// Decisions:
//   node paper/trade.js hold "reason"                      (records a no-trade decision)
//   node paper/trade.js gold buy|watch|sell "view"         (records this run's view on gold, shown on paper.html;
//                                                           buy = a buy setup is here now, sell = bearish / would sell)
// The rules below are all checked by one gate, paper/risk.js (risk.check), which every entry, exit and stop move here goes
// through, and with it review.js approvals and orders.js fills (both run this file); a live executor is to call the same gate.
// Kill switch (risk.js): while $STATE_DIR/HALT exists or TRADING_HALT=1, entries, orders, amendments and fills are refused;
// exits, stop tightening, take-profit moves and cancels still work.
// Enforces the rules (the percentages and leverage come from the wallet's mode, MODES in lib.js): liquid coins only,
// a cap per coin (futures: by margin), a cap on futures margin in total, a leverage cap, ≤3 trades per run.
// Every entry (buy, long, short) also needs:
//   - a stop at least 1.5× the coin's average hourly range away (gold 2×; for futures, before the liquidation price),
//   - a take-profit at least 1.5× as far as the stop (an order filling: 1.2× from the fill price, it passed 1.5× from its level),
//   - longs only in the majors and gold (LONG_COINS),
//   - no gold breakout longs (an `order above` buy or long on XAUTUSDT): every one so far fell back; since 12-20 no gold
//     entries at all while GOLD_PAUSED,
//   - a reject order's stop at least REJECT_STOP_ATR hourly ranges beyond its zone,
//   - size such that hitting the stop loses at most the mode's risk per trade (half after 3 losing exits in a row),
//   - no buying or going long while BTC's daily trend is down, and no shorting while BTC is ≥5% above its 3-day low
//     unless that rebound has stalled (its 12-hour high ≥3 closed hours old and the last close ≥1% under it);
//     a short order can still be armed during the rebound, the rule is checked when it fills,
//   - breakdown shorts (`order below … short`) only while BTC is within 5% of its 7-day low, armed and at the fill,
//   - all crypto positions on the same side within the mode's same-side risk if every stop is hit (gold is exempt from these three),
//   - no new entries once the portfolio is down the mode's daily loss limit, and no adding to a losing spot position,
//   - today's filled entries within the mode's daily risk at their stops, win or lose (checked when an entry fills),
//   - an order whose trigger candle traded with loud volume (ORDER_LOUD ≥ VOLUME_X, from paper/orders.js) fills at LOUD_RISK of the budget,
//   - no re-entry on the same coin and side within 2 hours of a losing exit there.
// In a wallet whose mode is orders-only (MODES in lib.js; both wallets since 12-09), every entry must be an order.
// Gold trades at half the risk and at most 3x. The losing streak is counted apart for gold and for crypto.
// Spot coins need ≥10M USDT of 24h volume (gold ≥1M).
// Orders (placed or amended) only with the trigger (a reject order's zone, otherwise its level) within ORDER_NEAR_ATR hourly
// ranges of the price.
// Stops, take-profits, funding and liquidation are applied by settle (lib.js) every run, and so are the code's own stop moves
// (M16: profit locked from 0.8R, then trailed; M10: same-side alts tightened when BTC's position closes, here too on a close).
// A futures entry keeps its first stop (stop0) and best price since entry (best) for M16.
// With PROPOSALS_FILE set (the trader's pass in CI), an entry that passes every rule is queued there instead of
// filled, and a second AI approves or rejects it afterwards (paper/review.js). Exits and stop moves happen at once.
const fs = require('fs');
const {backtest, btText} = require('./backtest');
const {FEE, ORDER_HOURS, orderWhen, loadState, saveState, readLog, appendLog, tickers, futuresTickers,
  sellSpot, closeFutures, sameSideExit, settle} = require('./lib');
const risk = require('./risk');

const fail = msg => { console.error('REJECTED: ' + msg); process.exit(1); };
const TRADES = ['buy', 'sell', 'long', 'short', 'close'];
const USAGE = '用法: buy SYMBOL USDT STOP TAKE "reason" | sell SYMBOL PERCENT "reason" | long/short SYMBOL MARGIN LEVERAGE STOP TAKE "reason" | close SYMBOL PERCENT "reason" | stops SYMBOL STOP TAKE "reason" | order above|below LEVEL buy|long|short SYMBOL … "reason" | order reject ZONE LEVEL long|short SYMBOL … "reason" | amend SYMBOL STOP TAKE [AMOUNT] "reason" | cancel SYMBOL "reason" | hold "reason" | gold buy|watch|sell "view"';
const fmt = v => (+v).toPrecision(6);
const PROPOSALS = process.env.PROPOSALS_FILE;
const proposals = () => PROPOSALS && fs.existsSync(PROPOSALS) ? fs.readFileSync(PROPOSALS, 'utf8').trim().split('\n').filter(Boolean).length : 0;

(async () => {
  let [action, ...args] = process.argv.slice(2);
  // An order: `order above|below LEVEL` or `order reject ZONE LEVEL` in front of an entry's own arguments.
  // amending = the armed order being amended, its entry arguments rebuilt with the new stop, take-profit and size.
  let order = null, amending = null, riskier = false;
  if (action === 'order') {
    const when = args.shift(), zone = when === 'reject' ? +args.shift() : undefined, level = +args.shift();
    action = args.shift();
    if (!['above', 'below', 'reject'].includes(when) || !(level > 0) || !['buy', 'long', 'short'].includes(action)) fail(USAGE);
    order = {when, level};
    if (when === 'reject') {
      if (action === 'buy') fail('被拒挂单只用合约（long / short）');
      if (action === 'short' ? !(zone > level) : !(zone > 0 && zone < level)) fail(`被拒挂单：空单的冲高区 ZONE 要在 LEVEL 上方，多单的下探区要在 LEVEL 下方`);
      order.zone = zone;
    }
  }
  if (action === 'amend') {
    const [symbol, stop, take, ...rest] = args, reason = rest.pop(), amount = rest[0];
    amending = loadState().orders.find(o => o.symbol === symbol);
    if (!amending) fail(`没有 ${symbol} 的挂单`);
    if (!(+stop > 0) || !(+take > 0) || !reason || (amount != null && !(+amount > 0))) fail(USAGE);
    const a = [...amending.argv], at = a[0] === 'buy' ? 3 : 4, long = amending.side !== 'short';
    // A bigger size, a looser stop or a farther take-profit is a new risk decision: with PROPOSALS_FILE it goes to the
    // reviewer like a new order; shrinking or tightening stays direct.
    riskier = (amount != null && +amount > +a[2]) || (long ? +stop < +a[at] : +stop > +a[at]) || (long ? +take > +a[at + 1] : +take < +a[at + 1]);
    [a[at], a[at + 1]] = [stop, take];
    if (amount != null) a[2] = amount;
    a[a.length - 1] = `${a.at(-1).replace(/〔改单：[\s\S]*?〕/g, '')}〔改单：${reason}〕`;
    [action, ...args] = a;
    order = {when: amending.when, level: amending.level, zone: amending.zone};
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
  // Every rule is checked by paper/risk.js. paper/orders.js passes ORDER_FILL (with the order's level, trigger and the
  // trigger candle's volume ratio) when an armed order fills.
  const fill = process.env.ORDER_FILL ? {when: process.env.ORDER_WHEN, level: +process.env.ORDER_LEVEL, loud: process.env.ORDER_LOUD} : null;
  const intent = {action, symbol, amending: !!amending, fill, run: process.env.RUN_ID || 'local', proposals: proposals()};
  // The kill switch and the trades per run first, before settling.
  const pre = risk.precheck(intent, readLog());
  if (!pre.ok) fail(pre.reasons[0]);

  const state = loadState();
  // Settle first so a stop or liquidation since the last check can't be traded around.
  (await settle(state)).forEach(l => console.log('SETTLED ' + l));
  saveState(state);
  const [tk, ftk] = await Promise.all([tickers(), futuresTickers()]);
  const mkt = risk.market({tk, ftk, log: readLog()});
  // The gate; it may note the day's starting value in state (lib.js dayStart), saved whatever it decides.
  const gate = async more => {
    let r;
    try { r = await risk.check(state, {...intent, ...more}, mkt); } finally { saveState(state); }
    if (!r.ok) fail(r.reasons[0]);
    return r;
  };

  if (action === 'sell') {
    const [, pctStr, reason] = args, pct = +pctStr;
    if (!(pct > 0) || !reason) fail(USAGE);
    const {info: {price}} = await gate();
    const r = sellSpot(state, symbol, Math.min(pct, 100) / 100, price, {reason});
    saveState(state);
    return console.log(`OK sold ${r.qty} ${symbol} @ ${tk[symbol].bidPr} for ${r.back.toFixed(2)} USDT (pnl ${r.pnl.toFixed(2)})`);
  }
  if (action === 'close') {
    const [, pctStr, reason] = args, pct = +pctStr, p = state.futures[symbol];
    if (!(pct > 0) || !reason) fail(USAGE);
    const {info: {price}} = await gate();
    const r = closeFutures(state, symbol, Math.min(pct, 100) / 100, price, {reason});
    saveState(state);
    console.log(`OK closed ${Math.min(pct, 100)}% of ${symbol} ${p.side} @ ${price}, got back ${r.back.toFixed(2)} USDT (pnl ${r.pnl.toFixed(2)})`);
    // M10 (lib.js): BTC's position is gone, so the same-side alts' stops are tightened as after a stop or take-profit.
    if (symbol === 'BTCUSDT' && !state.futures[symbol]) {
      (await sameSideExit(state, p.side, '手动平仓')).forEach(l => console.log('AUTO ' + l));
      saveState(state);
    }
    return;
  }
  if (action === 'stops') {
    const [stop, take, reason] = [+args[1], +args[2], args[3]], f = state.futures[symbol], p = f || state.positions[symbol];
    if (!p) fail(`没有 ${symbol} 仓位`);
    if (!reason || !(stop > 0) || !(take > 0)) fail(USAGE);
    await gate({stop, take});
    Object.assign(p, {stop, take, checked: p.checked || new Date().toISOString()});
    saveState(state);
    appendLog({action, symbol, side: f?.side, stop, take, reason});
    return console.log(`OK ${symbol} stop ${stop} take ${take}`);
  }

  // Entries: buy, long, short.
  const futures = action !== 'buy', t = (futures ? ftk : tk)[symbol];
  if (!t) fail(`${symbol} 不是 USDT ${futures ? '永续合约' : '现货交易对'}`);
  let amount, leverage, stop, take, reason;
  if (futures) [amount, leverage, stop, take, reason] = [+args[1], +args[2], +args[3], +args[4], args[5]];
  else [amount, leverage, stop, take, reason] = [+args[1], 1, +args[2], +args[3], args[4]];
  if (!(amount > 0) || !(stop > 0) || !(take > 0) || !reason) fail(USAGE);
  const proposing = !!PROPOSALS && (!amending || riskier);
  const {info, adjusted} = await gate({amount, leverage, stop, take, order, propose: proposing});
  const {price, long, exposure, fee, loss, atr} = info;
  // An order filling past its level or with little of today's risk left is shrunk to fit (risk.js).
  if (adjusted) { reason += adjusted.note; amount = adjusted.amount; }
  // The entry's levels and size, kept with proposals, orders and their rejections so paper/replay.js can play them out.
  const plan = () => ({price, stop, take, qty: exposure / price, risk: loss, ...order});

  if (!futures) {
    if (proposing) return propose(symbol, loss, long, plan(), false);
    if (order) return arm(state, order, symbol, long, plan(), [action, ...args], amending);
    const qty = amount * (1 - FEE) / price, p = state.positions[symbol] || {qty: 0, cost: 0};
    // An add-on keeps the old part's failure level and 1R (invalid / risk0) if it has them: the early-exit rule stays the
    // one the position was opened with (the gate refuses an add-on with a looser stop); a first fill sets its own.
    const rule = p.invalid ? {invalid: p.invalid, risk0: p.risk0} : exitRule(true, atr, stop);
    state.positions[symbol] = {qty: p.qty + qty, cost: p.cost + amount, stop, take, checked: new Date().toISOString(), ...rule};
    state.cash -= amount;
    saveState(state);
    appendLog({action, symbol, price, qty, usdt: amount, fee, stop, take, reason, ...filled()});
    return console.log(`OK bought ${qty} ${symbol} @ ${price} for ${amount} USDT, stop ${stop} take ${take}, risk ${loss.toFixed(2)} USDT`);
  }

  const now = new Date().toISOString(), liq = info.liq;
  const pos = {side: action, qty: exposure / price, entry: price, margin: amount, cost: amount + fee, leverage, stop, take, stop0: stop, best: price, funding: 0, opened: now, checked: now, ...exitRule(long, atr, stop)};
  if (proposing) return propose(symbol, loss, long, plan(), true);
  if (order) return arm(state, order, symbol, long, plan(), [action, ...args], amending);
  state.futures[symbol] = pos;
  state.cash -= amount + fee;
  saveState(state);
  appendLog({action, symbol, price, qty: pos.qty, leverage, margin: amount, usdt: exposure, fee, stop, take, liq, reason, ...filled()});
  console.log(`OK ${action} ${pos.qty} ${symbol} @ ${price}, ${leverage}x, margin ${amount} USDT, liquidation ${fmt(liq)}, risk ${loss.toFixed(2)} USDT`);
})().catch(e => fail(e.message));

// An order is proposed with its 时光机 backtest (paper/backtest.js), which the reviewer sees and the log keeps.
async function propose(symbol, loss, long, plan, futures) {
  const amend = process.argv[2] === 'amend', order = amend || process.argv[2] === 'order', side = long ? 'long' : 'short';
  const bt = order ? await backtest({symbol, futures, side, ...plan}).catch(() => null) : undefined;
  fs.appendFileSync(PROPOSALS, JSON.stringify({time: new Date().toISOString(), argv: process.argv.slice(2), symbol, side, risk: loss, plan, ...order && {backtest: bt}}) + '\n');
  if (order) console.log(btText(bt, plan.when));
  console.log(amend ? `OK proposed amendment (bigger size, looser stop or farther take-profit): passes every rule at the trigger (risk ${loss.toFixed(2)} USDT). A second AI reviews it after this run; until then the armed order stays as it was.`
    : order ? `OK proposed order: passes every rule at the trigger (risk ${loss.toFixed(2)} USDT). A second AI reviews it after this run; once approved it waits up to ${ORDER_HOURS}h and fills at the first run after the trigger (${orderWhen({...plan, side: long ? 'long' : 'short'})}), with the rules checked again then.`
    : `OK proposed: passes every rule (risk ${loss.toFixed(2)} USDT). A second AI reviews it after this run and fills it at the price then, or rejects it.`);
}

// Arms an order that passed the rules at its trigger (and the review): one per coin, replacing that coin's order (risk.js
// keeps it to MAX_ORDERS at once). argv = the entry's
// own arguments, which paper/orders.js runs at the fill. An amended order keeps when it was placed (its trigger counts from
// then) and is logged as an order again, marked amended.
function arm(state, {when, level, zone}, symbol, long, {stop, take, qty, risk}, argv, amending) {
  state.orders = state.orders.filter(o => o.symbol !== symbol);
  const now = Date.now(), side = long ? 'long' : 'short', placed = amending?.placed || new Date(now).toISOString(), expires = new Date(now + ORDER_HOURS * 3600000).toISOString();
  state.orders.push({symbol, side, when, zone, level, stop, take, qty, risk, argv, placed, expires});
  saveState(state);
  // The backtest the reviewer saw comes along from review.js.
  const backtest = process.env.BACKTEST ? JSON.parse(process.env.BACKTEST) : undefined;
  appendLog({action: 'order', symbol, side, when, zone, level, stop, take, qty, risk, placed, expires, ...amending && {amended: true}, ...backtest && {backtest}, reason: argv.at(-1)});
  console.log(`OK order ${amending ? 'amended' : 'armed'}: ${argv[0]} ${symbol} at the first run after the trigger (${orderWhen({when, zone, level, side})}), until ${expires.slice(5, 16)} UTC; stop ${stop} take ${take}, risk ${risk.toFixed(2)} USDT`);
}
// At an order's fill (paper/orders.js passes its level): the failure level, a third of an hourly range back past the
// trigger level, and the risk at entry (1R) for the early-exit rule.
function exitRule(long, atr, stop) {
  const level = +process.env.ORDER_LEVEL;
  if (!process.env.ORDER_FILL || !(level > 0)) return {};
  const fmtLevel = v => +v.toPrecision(6);
  return {invalid: fmtLevel(level + (long ? -1 : 1) * atr / 3), risk0: Math.abs(level - stop)};
}
// An entry filled by paper/orders.js is tagged, so it doesn't count toward the trader's trades per run.
const filled = () => process.env.ORDER_FILL ? {trigger: 'order'} : {};
