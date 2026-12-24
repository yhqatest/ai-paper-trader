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
//                                                           every rule is checked again, no second review)
//   node paper/trade.js cancel SYMBOL "reason"             (drops that coin's order)
// Decisions:
//   node paper/trade.js hold "reason"                      (records a no-trade decision)
//   node paper/trade.js gold buy|watch|sell "view"         (records this run's view on gold, shown on paper.html;
//                                                           buy = a buy setup is here now, sell = bearish / would sell)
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
const {GOLD, FEE, MIN_VOLUME, MAX_WEIGHT, MAX_TRADES_PER_RUN, FUT_FEE, MIN_FUT_VOLUME, MAX_LEVERAGE, MAX_FUT_MARGIN,
  GOLD_MAX_LEVERAGE, MIN_REWARD_RISK, FILL_REWARD_RISK, LONG_COINS, COOLDOWN_HOURS, DAILY_LOSS_STOP, DAILY_RISK, SIDE_RISK, BOUNCE_NO_SHORT, BREAKDOWN_SHORT, VOLUME_X, LOUD_RISK, ORDER_NEAR_ATR, REJECT_STOP_ATR, GOLD_PAUSED, MAX_ORDERS, ORDER_HOURS, ORDERS_ONLY, orderWhen,
  loadState, saveState, readLog, appendLog, tickers, futuresTickers, hourlyAtr, atrStop, recentLoss, btcTrend, riskBudget, riskToday, dayStart,
  liqPrice, openRisk, sellSpot, closeFutures, sameSideExit, settle, value, bitget} = require('./lib');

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
  let order = null, amending = null;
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
    const a = [...amending.argv], at = a[0] === 'buy' ? 3 : 4;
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
  const run = process.env.RUN_ID || 'local';
  if (action !== 'stops' && !amending && !process.env.ORDER_FILL && readLog().filter(e => e.run === run && TRADES.includes(e.action) && !e.trigger).length + proposals() >= MAX_TRADES_PER_RUN) fail(`每次最多 ${MAX_TRADES_PER_RUN} 笔交易`);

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
    await earlyExit(symbol, state.positions[symbol], 'long', state.positions[symbol].cost / state.positions[symbol].qty, +t.bidPr, false);
    const r = sellSpot(state, symbol, Math.min(pct, 100) / 100, +t.bidPr, {reason});
    saveState(state);
    return console.log(`OK sold ${r.qty} ${symbol} @ ${t.bidPr} for ${r.back.toFixed(2)} USDT (pnl ${r.pnl.toFixed(2)})`);
  }
  if (action === 'close') {
    const [, pctStr, reason] = args, pct = +pctStr, t = ftk[symbol], p = state.futures[symbol];
    if (!(pct > 0) || !reason) fail(USAGE);
    if (!p) fail(`没有 ${symbol} 合约仓位`);
    const price = p.side === 'long' ? +t.bidPr : +t.askPr;
    await earlyExit(symbol, p, p.side, p.entry, price, true);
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
    const long = !f || f.side === 'long', price = +(f ? ftk : tk)[symbol].lastPr;
    if (long ? !(stop < price && take > price) : !(stop > price && take < price)) fail(`止损要在现价 ${price} ${long ? '下方' : '上方'}，止盈在${long ? '上方' : '下方'}`);
    // Once the code has tightened this position's stop (M10 / M16 in lib.js) or locked its profit, the AI may only tighten it further.
    const auto = f && (f.autoStop || (f.locked && 'M16'));
    if (auto && (long ? stop < f.stop : stop > f.stop)) fail(`${symbol} 的止损已由代码按 ${auto} 收紧到 ${f.stop}（${auto === 'M10' ? 'M10：比特币同方向仓位出场后山寨仓止损不动，3 次全亏 −64.70' : 'M16：浮盈到过 0.8R 后止损没动，SOL 空单 +31 变 −35.05'}），只能收紧不能放松：止损要${long ? '不低于' : '不高于'} ${f.stop}；止盈可以照常改`);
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
  if (ORDERS_ONLY && !order && !process.env.ORDER_FILL) fail(`这个钱包只用挂单进场：用 order above|below LEVEL ${action} … 挂在关键位，小时线收过去才成交；区间上沿/下沿被拒用 order reject ZONE LEVEL ${action} …`);
  if (long && !LONG_COINS.includes(symbol)) fail(`只做多主流币和黄金（${LONG_COINS.map(s => s.replace('USDT', '')).join('、')}）：最早 8 笔小币做多全部止损`);
  if (symbol === GOLD && GOLD_PAUSED) fail('黄金暂停开仓（12-20 起）：11 次平仓只赢 3 次，合计 −49.0 USDT，减半风险、3 倍杠杆以内也一样多空都亏；黄金只记录观点（gold buy|watch|sell），不挂单');
  if (long && symbol === GOLD && order?.when === 'above') fail('黄金不做突破多（order above … long/buy）：3 张被挡的黄金突破多单推演全是亏损（−23、−5.5、−30），回测同类 11 次平均 −0.33R、19 次 −0.63R；黄金做多只用回踩被拒单（order reject ZONE LEVEL long …）');
  let exposure = amount * leverage, fee = exposure * (futures ? FUT_FEE : FEE);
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
    // paper/orders.js passes ORDER_WHEN at the fill, when `order` is null.
    const breakdown = !long && (order?.when || process.env.ORDER_WHEN) === 'below';
    if (breakdown && btc.off7 > BREAKDOWN_SHORT) fail(`收破做空只在比特币离 7 天低点 ${fmt(btc.low7)} 不到 ${BREAKDOWN_SHORT * 100}% 时挂和成交，现在上一根小时线收 ${fmt(btc.last)}，高出 ${(btc.off7 * 100).toFixed(1)}%：比特币还在创新低时的 5 笔收破空单全赢（+325.6），反弹进区间后的 10 笔全亏（跌破都被拉回）；区间里改用上沿被拒单（order reject ZONE LEVEL short …）`);
    if (!long && !order && btc.bounce >= BOUNCE_NO_SHORT && !btc.stalled) fail(`比特币已经从 3 天低点 ${fmt(btc.low3)} 反弹了 ${(btc.bounce * 100).toFixed(1)}%（≥${BOUNCE_NO_SHORT * 100}%），而且反弹还没停（12 小时高点 ${fmt(btc.high12)} 是 ${btc.high12Age} 小时前）；等高点至少 3 小时没再创新、小时线收在高点 1% 以下，或比特币跌回低点附近再空`);
  }
  // Gold tracks the metal, not a thin small cap, so it keeps the old 1M floor, spot and perpetual; XAUT often trades under
  // 10M a day, and the perpetual is the only way to short it.
  const minVolume = symbol === GOLD ? 1e6 : futures ? MIN_FUT_VOLUME : MIN_VOLUME;
  if (+t.usdtVolume < minVolume) fail(`${symbol} 24h 成交额 ${(+t.usdtVolume / 1e6).toFixed(1)}M < ${minVolume / 1e6}M USDT`);
  if (long ? !(stop < price && take > price) : !(stop > price && take < price)) fail(`${action} 的止损要在${order ? '触发价' : '现价'} ${price} ${long ? '下方' : '上方'}，止盈在${long ? '上方' : '下方'}`);
  const risk = Math.abs(price - stop), atr = await hourlyAtr(symbol, futures), mult = atrStop(symbol);
  // Placing or amending an order (not its fill, where `order` is null): the trigger must be within ORDER_NEAR_ATR hourly ranges.
  if (order) {
    const at = order.when === 'reject' ? order.zone : order.level, now = +t.lastPr, gap = Math.abs(at - now);
    if (gap > ORDER_NEAR_ATR * atr) fail(`${order.when === 'reject' ? '冲高/下探区' : '触发价'} ${at} 离现价 ${now} 有 ${fmt(gap)}，是小时平均波幅 ${fmt(atr)} 的 ${(gap / atr).toFixed(1)} 倍，超过 ${ORDER_NEAR_ATR} 倍：121 张挂单只成交 18 张，离价 1.0–1.9 倍波幅的 16 小时内成交，3.3–5.7 倍的约 40 小时都没成交。${amending ? '这张单先留着不动（离价超过 3 倍会被自动撤掉），等价格回到 2 倍波幅以内再 amend' : `先不挂，等价格走到离它 ${fmt(ORDER_NEAR_ATR * atr)} 以内再挂，或者挂在离现价 2 倍波幅内的合格位置`}`);
  }
  if (risk < mult * atr) fail(`止损离现价只有 ${fmt(risk)}（${(risk / price * 100).toFixed(2)}%），小于 ${mult} 倍小时平均波动 ${fmt(mult * atr)}（${(mult * atr / price * 100).toFixed(2)}%），正常波动就会打到；止损放远一点、仓位缩小`);
  if (order?.when === 'reject' && Math.abs(stop - order.zone) < REJECT_STOP_ATR * atr) fail(`被拒挂单的止损 ${stop} 离${long ? '下探区' : '冲高区'} ${order.zone} 只有 ${fmt(Math.abs(stop - order.zone))}，要至少 ${REJECT_STOP_ATR} 倍小时波幅 ${fmt(REJECT_STOP_ATR * atr)}：冲到 ${order.zone} 的那根影线常常再多走一点，止损贴着就被一起扫掉；止损放到 ${fmt(order.zone + (long ? -1 : 1) * REJECT_STOP_ATR * atr)} ${long ? '下方' : '上方'}，赚亏比不够就把止盈放远或缩小仓位`);
  const minRR = process.env.ORDER_FILL ? FILL_REWARD_RISK : MIN_REWARD_RISK;
  if (Math.abs(take - price) < minRR * risk) fail(`止盈距离 ${fmt(Math.abs(take - price))} 不到止损距离 ${fmt(risk)} 的 ${minRR} 倍，赚亏比不够`);
  let {streak, halved, budget} = riskBudget(v.total, readLog(), symbol);
  const loud = process.env.ORDER_FILL && +process.env.ORDER_LOUD >= VOLUME_X;
  if (loud) budget *= LOUD_RISK;
  // Today's risk is spent when an entry fills (an order is armed at full size and shrinks at the fill if today is nearly used).
  const dayLeft = day.total * DAILY_RISK - riskToday(readLog());
  if (!order && dayLeft < budget * 0.2) fail(`今天已成交的单打到止损合计会亏 ${(day.total * DAILY_RISK - dayLeft).toFixed(2)} USDT，每日风险额度 ${(day.total * DAILY_RISK).toFixed(2)}（当天起点的 ${DAILY_RISK * 100}%，约 3 笔满额单，不管输赢）只剩 ${Math.max(0, dayLeft).toFixed(2)}，今天不再开新仓`);
  if (!order) budget = Math.min(budget, dayLeft);
  let loss = exposure * risk / price + fee * 2;
  if (loss > budget) {
    const most = budget / (risk / price + (futures ? FUT_FEE : FEE) * 2) / leverage;
    // An order fills past its level, farther from the stop than it was sized for, or with little of today's risk left: it
    // shrinks to fit rather than being dropped (12-07 BTC: refused at 66.89 > 64, re-armed lower, and that one lost −24.65).
    if (process.env.ORDER_FILL) {
      reason += `（${loud ? `触发K线放量 ${process.env.ORDER_LOUD} 倍，风险减到 ${LOUD_RISK * 100}%` : budget < dayLeft ? '成交价离止损比触发价远' : '今天的风险额度只剩这么多'}，${futures ? '保证金' : '金额'}从 ${amount} 缩到 ${most.toFixed(2)}，风险不超过 ${budget.toFixed(2)}）`;
      amount = Math.floor(most * 100) / 100;
      exposure = amount * leverage; fee = exposure * (futures ? FUT_FEE : FEE); loss = exposure * risk / price + fee * 2;
    } else fail(`打到止损会亏 ${loss.toFixed(2)} USDT，超过上限 ${budget.toFixed(2)}（组合的 ${(budget / v.total * 100).toFixed(2)}%${symbol === GOLD ? '，黄金减半' : ''}${halved ? `，${symbol === GOLD ? '黄金' : '币'}已连亏 ${streak} 笔所以减半` : ''}）；${futures ? '保证金' : '金额'}最多 ${most.toFixed(2)} USDT`);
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
    if (PROPOSALS && !amending) return propose(symbol, loss, long, plan(), false);
    if (order) return arm(state, order, symbol, long, plan(), [action, ...args], amending);
    const qty = amount * (1 - FEE) / price, p = state.positions[symbol] || {qty: 0, cost: 0};
    state.positions[symbol] = {qty: p.qty + qty, cost: p.cost + amount, stop, take, checked: new Date().toISOString(), ...exitRule(true, atr, stop)};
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
  const pos = {side: action, qty: exposure / price, entry: price, margin: amount, cost: amount + fee, leverage, stop, take, stop0: stop, best: price, funding: 0, opened: now, checked: now, ...exitRule(long, atr, stop)};
  const liq = liqPrice(pos);
  if (long ? stop <= liq : stop >= liq) fail(`止损 ${stop} 在强平价 ${fmt(liq)} 之外，降低杠杆或把止损挪近`);
  if (PROPOSALS && !amending) return propose(symbol, loss, long, plan(), true);
  if (order) return arm(state, order, symbol, long, plan(), [action, ...args], amending);
  state.futures[symbol] = pos;
  state.cash -= amount + fee;
  saveState(state);
  appendLog({action, symbol, price, qty: pos.qty, leverage, margin: amount, usdt: exposure, fee, stop, take, liq, reason, ...filled()});
  console.log(`OK ${action} ${pos.qty} ${symbol} @ ${price}, ${leverage}x, margin ${amount} USDT, liquidation ${fmt(liq)}, risk ${loss.toFixed(2)} USDT`);
})().catch(e => fail(e.message));

// An order is proposed with its 时光机 backtest (paper/backtest.js), which the reviewer sees and the log keeps.
async function propose(symbol, loss, long, plan, futures) {
  const order = process.argv[2] === 'order', side = long ? 'long' : 'short';
  const bt = order ? await backtest({symbol, futures, side, ...plan}).catch(() => null) : undefined;
  fs.appendFileSync(PROPOSALS, JSON.stringify({time: new Date().toISOString(), argv: process.argv.slice(2), symbol, side, risk: loss, plan, ...order && {backtest: bt}}) + '\n');
  if (order) console.log(btText(bt, plan.when));
  console.log(order ? `OK proposed order: passes every rule at the trigger (risk ${loss.toFixed(2)} USDT). A second AI reviews it after this run; once approved it waits up to ${ORDER_HOURS}h and fills at the first run after the trigger (${orderWhen({...plan, side: long ? 'long' : 'short'})}), with the rules checked again then.`
    : `OK proposed: passes every rule (risk ${loss.toFixed(2)} USDT). A second AI reviews it after this run and fills it at the price then, or rejects it.`);
}

// Arms an order that passed the rules at its trigger (and the review): one per coin, MAX_ORDERS at once. argv = the entry's
// own arguments, which paper/orders.js runs at the fill. An amended order keeps when it was placed (its trigger counts from
// then) and is logged as an order again, marked amended.
function arm(state, {when, level, zone}, symbol, long, {stop, take, qty, risk}, argv, amending) {
  state.orders = state.orders.filter(o => o.symbol !== symbol);
  if (state.orders.length >= MAX_ORDERS) fail(`最多同时挂 ${MAX_ORDERS} 张单，先 cancel 一张`);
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
// The early-exit rule (see the top): a position with a failure level may be closed by the AI only after an hourly candle
// closed past it, or at ≥1R profit.
async function earlyExit(symbol, p, side, entry, price, futures) {
  if (!p.invalid) return;
  const long = side === 'long', gain = (long ? 1 : -1) * (price - entry);
  if (p.risk0 && gain >= p.risk0) return;
  const k = (await bitget(futures ? `/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=1H&limit=2`
    : `/api/v2/spot/market/candles?symbol=${symbol}&granularity=1h&limit=2`)).map(x => x.map(Number)).sort((a, b) => a[0] - b[0]);
  const close = k[0][4]; // the last closed hour
  if (long ? close <= p.invalid : close >= p.invalid) return;
  fail(`提前平仓只在小时线收盘越过失效价 ${p.invalid}（${long ? '收在它下方' : '收在它上方'}）或盈利 ≥1R 时允许；上一根小时线收在 ${close}，现在盈利 ${(gain / (p.risk0 || 1)).toFixed(2)}R。其余交给止损 ${p.stop} 和止盈 ${p.take}：AI 提前平仓 19 笔只赢 1 笔（−142.3 USDT），推演比拿着少赚约 26。要锁利润就用 stops 移止损`);
}
// An entry filled by paper/orders.js is tagged, so it doesn't count toward the trader's trades per run.
const filled = () => process.env.ORDER_FILL ? {trigger: 'order'} : {};
