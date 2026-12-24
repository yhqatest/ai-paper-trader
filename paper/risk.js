// The one pre-trade gate: every rule an entry, exit or stop move must pass, in one place, so the paper trader (trade.js,
// and through it review.js approvals and orders.js fills) and a future live executor run exactly the same checks.
//
//   const risk = require('./risk');
//   const market = risk.market({tk, ftk, log});         // live tickers and the log; BTC trend, hourly ranges, the last
//                                                       // closed hour fetched when a rule needs them
//   const r = await risk.check(state, intent, market);  // after settle (lib.js), with state as it is now
//   r → {ok, reasons, adjusted, info}
//     ok        false = refused; reasons[0] is the refusal (Chinese, shown to the AI as `REJECTED: …`). The rules run in a fixed
//               order and the first one that fails refuses, so reasons has one entry.
//     adjusted  null, or {amount, note} when an order filling is shrunk to fit its risk budget instead of being refused
//               (amount = the new margin / USDT, note = the reason's addition explaining why).
//     info      what the checks worked out, for the caller to execute with: {price, long, futures, amount, leverage,
//               exposure, fee, loss (USDT lost at the stop, fees included), atr (average hourly range), liq (futures)}.
//   check writes nothing except state.day as a fallback (lib.js dayStart): settle records the UTC+8 day's start before
//   any of that day's fills, so check only sets it for a state settle hasn't seen today; the caller saves state.
//
// intent:
//   {action: 'buy' | 'long' | 'short', symbol, amount, leverage (futures), stop, take,
//    order: {when: 'above' | 'below' | 'reject', level, zone} | null   placing or amending an order: checked as if filled at
//                                                                       its trigger (level), arming it in the end
//    amending: true                                                    `trade.js amend` of an armed order
//    propose: true                                                     queued for review (PROPOSALS_FILE), not executed
//    fill: {when, level, loud} | null                                  an armed order filling now (paper/orders.js)
//    run, proposals}                                                   this run's id and the entries already proposed in it
//   {action: 'sell' | 'close', symbol, run, proposals}                 an exit (the AI's own; settle's stops don't come here)
//   {action: 'stops', symbol, stop, take}                              moving a position's stop-loss / take-profit
//
// precheck(intent, log) runs the rules that need neither state nor prices (kill switch, trades per run); trade.js calls it
// before settling so a refused command doesn't settle or fetch, and check runs it again first.
//
// Kill switch: while $STATE_DIR/HALT exists (its text, if any, is shown as the reason) or the environment has TRADING_HALT=1,
// every new entry is refused: market entries, orders being placed or amended, proposals, review approvals and order fills
// (paper/orders.js then drops the triggered order, as for any rule failing at the fill). Exits (sell / close), stop moves
// that tighten the stop or only move the take-profit, cancels, holds and gold views still go through.
//   set:   touch "$STATE_DIR/HALT"   (or echo "why" > "$STATE_DIR/HALT"; in CI the wallet's directory on the paper branch)
//          or run with TRADING_HALT=1
//   clear: rm "$STATE_DIR/HALT" and unset TRADING_HALT
// It is not a rule change: nothing trades differently while it is off (RULE_VERSION stays).
const fs = require('fs');
const path = require('path');
const {GOLD, FEE, MIN_VOLUME, MAX_WEIGHT, MAX_TRADES_PER_RUN, FUT_FEE, MIN_FUT_VOLUME, MAX_LEVERAGE, MAX_FUT_MARGIN,
  GOLD_MAX_LEVERAGE, MIN_REWARD_RISK, FILL_REWARD_RISK, LONG_COINS, COOLDOWN_HOURS, DAILY_LOSS_STOP, DAILY_RISK, SIDE_RISK,
  BOUNCE_NO_SHORT, BREAKDOWN_SHORT, VOLUME_X, LOUD_RISK, ORDER_NEAR_ATR, REJECT_STOP_ATR, GOLD_PAUSED, MAX_ORDERS, FAR_ATR,
  ORDERS_ONLY, STATE_DIR, bitget, hourlyAtr, atrStop, recentLoss, btcTrend, riskBudget, riskToday, dayStart, liqPrice, openRisk, value} = require('./lib');

const fmt = v => (+v).toPrecision(6);
const TRADES = ['buy', 'sell', 'long', 'short', 'close'], ENTRIES = ['buy', 'long', 'short'];
const HOUR = 3600000;

// The kill switch: null, or where it was set (and the HALT file's text).
function halted() {
  const file = path.join(STATE_DIR, 'HALT');
  if (fs.existsSync(file)) {
    const why = fs.readFileSync(file, 'utf8').split('\n').map(l => l.trim()).filter(Boolean).join('；');
    return `$STATE_DIR/HALT${why ? `：${why}` : ''}`;
  }
  const env = process.env.TRADING_HALT;
  return env && env !== '0' ? `TRADING_HALT=${env}` : null;
}
const haltText = how => `交易已暂停（${how}）：不开新仓、不挂单改单、挂单触发也不成交；平仓、收紧止损、改止盈、撤单照常。恢复：删除 $STATE_DIR/HALT 并去掉环境变量 TRADING_HALT`;

// The market a check reads: tickers given, the rest fetched from Bitget the first time a rule needs it.
function market({tk, ftk, log}) {
  let btc;
  return {
    tk, ftk, log,
    btcTrend: () => btc ||= btcTrend(),
    hourlyAtr: (symbol, futures) => hourlyAtr(symbol, futures),
    // The last closed hourly candle's close.
    lastClose: async (symbol, futures) => {
      const k = (await bitget(futures ? `/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=1H&limit=2`
        : `/api/v2/spot/market/candles?symbol=${symbol}&granularity=1h&limit=2`)).map(x => x.map(Number)).sort((a, b) => a[0] - b[0]);
      return k[0][4];
    },
    // The hourly candle still forming: [time, open, high, low, close].
    thisHour: async (symbol, futures) => {
      const k = (await bitget(futures ? `/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=1H&limit=2`
        : `/api/v2/spot/market/candles?symbol=${symbol}&granularity=1h&limit=2`)).map(x => x.slice(0, 5).map(Number)).sort((a, b) => a[0] - b[0]);
      return k.at(-1);
    },
  };
}

const refuse = (msg, extra) => ({ok: false, reasons: [msg], adjusted: null, info: {}, ...extra});
const pass = (info, adjusted = null) => ({ok: true, reasons: adjusted ? [adjusted.note] : [], adjusted, info});

// Rules that need neither state nor prices.
function precheck(intent, log) {
  const {action, amending, fill, run = 'local', proposals = 0} = intent;
  if (ENTRIES.includes(action)) {
    const how = halted();
    if (how) return refuse(haltText(how));
  }
  // ≤3 trades per run (exits and order amendments too); stop moves and order fills don't count.
  if (action !== 'stops' && !fill && log.filter(e => e.run === run && (TRADES.includes(e.action) || e.action === 'order' && e.amended) && !e.trigger).length + proposals >= MAX_TRADES_PER_RUN)
    return refuse(`每次最多 ${MAX_TRADES_PER_RUN} 笔交易`);
  return pass({});
}

async function check(state, intent, mkt) {
  const log = mkt.log, pre = precheck(intent, log);
  if (!pre.ok) return pre;
  // Every price and size the AI gives must be a finite positive number (take=Infinity used to pass the side checks).
  const nums = intent.action === 'stops' ? {stop: intent.stop, take: intent.take}
    : ENTRIES.includes(intent.action) ? {amount: intent.amount, stop: intent.stop, take: intent.take, leverage: intent.leverage ?? 1,
      ...intent.order && {level: intent.order.level, ...intent.order.when === 'reject' && {zone: intent.order.zone}}} : {};
  const bad = Object.entries(nums).find(([, x]) => !(Number.isFinite(+x) && +x > 0));
  if (bad) return refuse(`${bad[0]} 要是有限的正数，收到 ${bad[1]}`);
  if (intent.action === 'sell' || intent.action === 'close') return exitRules(state, intent, mkt);
  if (intent.action === 'stops') return stopRules(state, intent, mkt);
  if (ENTRIES.includes(intent.action)) return entryRules(state, intent, mkt, log);
  return refuse(`不认识的操作 ${intent.action}`);
}

// The AI's own exit. A position filled from an order keeps a failure level (invalid) a third of an hourly range back past
// its trigger: closing it early is allowed only once an hourly candle has closed past that level, or at ≥1R profit.
// By 12-09 the AI's early exits were 1 win in 19 (−142.3 USDT). Allowed while halted.
async function exitRules(state, {action, symbol}, mkt) {
  const futures = action === 'close', p = futures ? state.futures[symbol] : state.positions[symbol];
  if (!p) return refuse(futures ? `没有 ${symbol} 合约仓位` : `没有持有 ${symbol}`);
  const side = futures ? p.side : 'long', long = side === 'long';
  const t = (futures ? mkt.ftk : mkt.tk)[symbol], price = futures ? (long ? +t.bidPr : +t.askPr) : +t.bidPr;
  const early = await earlyExit(p, symbol, futures, long, price, mkt);
  if (!early) return pass({price});
  return refuse(`提前平仓只在${early}。其余交给止损 ${p.stop} 和止盈 ${p.take}：AI 提前平仓 19 笔只赢 1 笔（−142.3 USDT），推演比拿着少赚约 26。要锁利润就用 stops 移止损`);
}
// The early-exit rule (exitRules; stopRules for a stop or take-profit squeezed next to the price): null = allowed, otherwise
// the condition and where things stand, in Chinese. price = the exit side's price.
async function earlyExit(p, symbol, futures, long, price, mkt) {
  if (!p.invalid) return null;
  const entry = futures ? p.entry : p.cost / p.qty, gain = (long ? 1 : -1) * (price - entry);
  if (p.risk0 && gain >= p.risk0) return null;
  const close = await mkt.lastClose(symbol, futures);
  if (long ? close <= p.invalid : close >= p.invalid) return null;
  return `小时线收盘越过失效价 ${p.invalid}（${long ? '收在它下方' : '收在它上方'}）或盈利 ≥1R 时允许；上一根小时线收在 ${close}，现在盈利 ${(gain / (p.risk0 || 1)).toFixed(2)}R`;
}

// Moving a position's stop-loss / take-profit.
async function stopRules(state, {symbol, stop, take}, mkt) {
  const f = state.futures[symbol], p = f || state.positions[symbol];
  if (!p) return refuse(`没有 ${symbol} 仓位`);
  const long = !f || f.side === 'long', price = +(f ? mkt.ftk : mkt.tk)[symbol].lastPr;
  if (long ? !(stop < price && take > price) : !(stop > price && take < price)) return refuse(`止损要在现价 ${price} ${long ? '下方' : '上方'}，止盈在${long ? '上方' : '下方'}`);
  // Kill switch: the stop may only be tightened.
  const how = halted(), looser = p.stop && (long ? stop < p.stop : stop > p.stop);
  if (how && looser) return refuse(`${haltText(how)}。${symbol} 的止损只能收紧：要${long ? '不低于' : '不高于'} ${p.stop}`);
  // Once the code has tightened this position's stop (M10 / M16 in lib.js) or locked its profit, the AI may only tighten it further.
  const auto = f && (f.autoStop || (f.locked && 'M16'));
  if (auto && (long ? stop < f.stop : stop > f.stop)) return refuse(`${symbol} 的止损已由代码按 ${auto} 收紧到 ${f.stop}（${auto === 'M10' ? 'M10：比特币同方向仓位出场后山寨仓止损不动，3 次全亏 −64.70' : 'M16：浮盈到过 0.8R 后止损没动，SOL 空单 +31 变 −35.05'}），只能收紧不能放松：止损要${long ? '不低于' : '不高于'} ${f.stop}；止盈可以照常改`);
  // The stop never moves looser than it is: that only adds to what the position loses at its stop (risk checked at entry).
  if (looser) return refuse(`${symbol} 的止损只能收紧不能放松：新止损要${long ? '不低于' : '不高于'}现在的 ${p.stop}；止损是按进场时的风险算的，放松就是加风险。止盈可以照常改`);
  if (f && (long ? stop <= liqPrice(f) : stop >= liqPrice(f))) return refuse(`止损 ${stop} 在强平价 ${fmt(liqPrice(f))} 之外`);
  // A stop or take-profit moved to within one hourly range of the price is an exit by another name: the early-exit rule.
  const atr = await mkt.hourlyAtr(symbol, !!f), dist = x => Math.abs(x - price);
  const squeezed = [['止损', stop, p.stop], ['止盈', take, p.take]].filter(([, x, was]) => dist(x) < atr && !(was && dist(was) <= dist(x)));
  if (squeezed.length) {
    const t = (f ? mkt.ftk : mkt.tk)[symbol], exitPrice = f ? (long ? +t.bidPr : +t.askPr) : +t.bidPr;
    const early = await earlyExit(p, symbol, !!f, long, exitPrice, mkt);
    if (early) return refuse(`${squeezed.map(([n, x]) => `${n} ${x}`).join('、')}离现价 ${price} 不到 1 倍小时波幅 ${fmt(atr)}，下一根K线就会打到，等于提前平仓；提前平仓只在${early}。AI 提前平仓 19 笔只赢 1 笔（−142.3 USDT）：止损和止盈放在 1 倍波幅以外，或者等条件满足`);
  }
  return pass({price});
}

// Entries: buy (spot), long / short (futures), as a market entry, an order being placed or amended, a proposal, or an
// order filling. The order of the rules is the order trade.js always checked them in.
async function entryRules(state, intent, mkt, log) {
  const {action, symbol, order, amending, propose, fill} = intent;
  const futures = action !== 'buy', t = (futures ? mkt.ftk : mkt.tk)[symbol];
  if (!t) return refuse(`${symbol} 不是 USDT ${futures ? '永续合约' : '现货交易对'}`);
  const long = action !== 'short', price = order ? order.level : long ? +t.askPr : +t.bidPr;
  let {amount} = intent;
  const leverage = futures ? intent.leverage : 1, {stop, take} = intent;
  // Orders only (the wallet's mode, MODES in lib.js).
  if (ORDERS_ONLY && !order && !fill) return refuse(`这个钱包只用挂单进场：用 order above|below LEVEL ${action} … 挂在关键位，小时线收过去才成交；区间上沿/下沿被拒用 order reject ZONE LEVEL ${action} …`);
  if (long && !LONG_COINS.includes(symbol)) return refuse(`只做多主流币和黄金（${LONG_COINS.map(s => s.replace('USDT', '')).join('、')}）：最早 8 笔小币做多全部止损`);
  if (symbol === GOLD && GOLD_PAUSED) return refuse('黄金暂停开仓（12-20 起）：11 次平仓只赢 3 次，合计 −49.0 USDT，减半风险、3 倍杠杆以内也一样多空都亏；黄金只记录观点（gold buy|watch|sell），不挂单');
  if (long && symbol === GOLD && order?.when === 'above') return refuse('黄金不做突破多（order above … long/buy）：3 张被挡的黄金突破多单推演全是亏损（−23、−5.5、−30），回测同类 11 次平均 −0.33R、19 次 −0.63R；黄金做多只用回踩被拒单（order reject ZONE LEVEL long …）');
  let exposure = amount * leverage, fee = exposure * (futures ? FUT_FEE : FEE);

  const v = value(state, mkt.tk, mkt.ftk), day = dayStart(state, v.total);
  // Daily loss stop.
  if (v.total < day.total * (1 - DAILY_LOSS_STOP)) return refuse(`今天已经亏了 ${((1 - v.total / day.total) * 100).toFixed(1)}%（从 ${day.total.toFixed(2)} 到 ${v.total.toFixed(2)}），今天不再开新仓`);
  // Cooldown after a losing exit on this coin and side; an order is checked when it fills, not when it is placed.
  const lost = !order && recentLoss(log, symbol, long ? 'long' : 'short');
  if (lost) return refuse(`${symbol} ${new Date(lost.time).toISOString().slice(11, 16)}（UTC）刚${long ? '多单' : '空单'}亏损出场（${lost.pnl.toFixed(2)} USDT），${COOLDOWN_HOURS} 小时内不再开同方向的仓；之前止损后马上重进的三笔全亏了，等新的结构出来再说`);
  // BTC rules (crypto only): no longs in BTC's daily downtrend, breakdown shorts only near BTC's 7-day low, no shorts into a
  // rebound that hasn't stalled. Arming a short order is allowed during the rebound: it is checked again when it fills
  // (blocking it left no order armed for when the rebound stalled, 12-05/06: 37 hours with nothing placed).
  // An above / below order whose trigger is already met at placement is a market entry by another name (refused below);
  // a short like that, or an `order above` short filling back under its level, is held to the breakdown rule too.
  const now = +t.lastPr, met = order && !fill && order.when !== 'reject' && (order.when === 'above' ? order.level <= now : order.level >= now);
  if (symbol !== GOLD) {
    const btc = await mkt.btcTrend();
    if (long && btc.trend === 'down') return refuse(`比特币日线是下跌趋势（${fmt(btc.close)} 低于正在下降的 20 日均线 ${fmt(btc.sma20)}），不做多；可以做空弱势币，或等比特币站回 20 日均线`);
    const breakdown = !long && ((order?.when || fill?.when) === 'below' || met || (fill?.when === 'above' && +t.bidPr < fill.level));
    if (breakdown && btc.off7 > BREAKDOWN_SHORT) return refuse(`收破做空只在比特币离 7 天低点 ${fmt(btc.low7)} 不到 ${BREAKDOWN_SHORT * 100}% 时挂和成交，现在上一根小时线收 ${fmt(btc.last)}，高出 ${(btc.off7 * 100).toFixed(1)}%：比特币还在创新低时的 5 笔收破空单全赢（+325.6），反弹进区间后的 10 笔全亏（跌破都被拉回）；区间里改用上沿被拒单（order reject ZONE LEVEL short …）`);
    if (!long && !order && btc.bounce >= BOUNCE_NO_SHORT && !btc.stalled) return refuse(`比特币已经从 3 天低点 ${fmt(btc.low3)} 反弹了 ${(btc.bounce * 100).toFixed(1)}%（≥${BOUNCE_NO_SHORT * 100}%），而且反弹还没停（12 小时高点 ${fmt(btc.high12)} 是 ${btc.high12Age} 小时前）；等高点至少 3 小时没再创新、小时线收在高点 1% 以下，或比特币跌回低点附近再空`);
  }
  // Liquid coins only. Gold keeps the old 1M floor, spot and perpetual: XAUT often trades under 10M a day.
  const minVolume = symbol === GOLD ? 1e6 : futures ? MIN_FUT_VOLUME : MIN_VOLUME;
  if (+t.usdtVolume < minVolume) return refuse(`${symbol} 24h 成交额 ${(+t.usdtVolume / 1e6).toFixed(1)}M < ${minVolume / 1e6}M USDT`);
  if (long ? !(stop < price && take > price) : !(stop > price && take < price)) return refuse(`${action} 的止损要在${order ? '触发价' : '现价'} ${price} ${long ? '下方' : '上方'}，止盈在${long ? '上方' : '下方'}`);
  // Adding to a spot position: the whole position moves to the new stop (trade.js), so it can't be looser than the old one.
  const old = !futures && state.positions[symbol];
  if (old?.stop && stop < old.stop) return refuse(`加仓会把整个 ${symbol} 仓位的止损改成 ${stop}，比现在的 ${old.stop} 低，等于放松老仓位的止损：加仓的止损要不低于 ${old.stop}`);
  const risk = Math.abs(price - stop), atr = await mkt.hourlyAtr(symbol, futures), mult = atrStop(symbol);
  // Placing or amending an order (not its fill): the trigger within ORDER_NEAR_ATR hourly ranges of the price.
  if (order) {
    if (met) return refuse(`order ${order.when} ${order.level} 的触发条件现在就已满足（现价 ${now} ${order.when === 'above' ? '已在它上方' : '已在它下方'}），下一根小时线收盘就成交，等于市价进场：${order.when === 'above' ? '收上单的触发价要高于现价' : '收下单的触发价要低于现价'}；价格已经过了就等回踩，用 order reject ZONE LEVEL …，或换一个还没到的位置`);
    if (order.when === 'reject') {
      // A reject order fills once a candle crossed into the zone and an hourly candle closes back past the level (lib.js
      // orderTrigger): the forming candle counts, so it must not have done both already.
      const [, open, high, low] = await mkt.thisHour(symbol, futures);
      const touched = long ? open > order.zone && low <= order.zone : open < order.zone && high >= order.zone;
      if (touched && (long ? now >= order.level : now <= order.level)) return refuse(`被拒挂单的触发条件现在就已满足：这根小时线已经${long ? `跌到 ${order.zone}` : `冲到 ${order.zone}`}，现价 ${now} 也已${long ? `回到 ${order.level} 上方` : `回到 ${order.level} 下方`}，这根收盘就成交，等于市价进场；等下一次${long ? '下探' : '冲高'}再挂`);
    }
    const at = order.when === 'reject' ? order.zone : order.level, gap = Math.abs(at - now);
    if (gap > ORDER_NEAR_ATR * atr) return refuse(`${order.when === 'reject' ? '冲高/下探区' : '触发价'} ${at} 离现价 ${now} 有 ${fmt(gap)}，是小时平均波幅 ${fmt(atr)} 的 ${(gap / atr).toFixed(1)} 倍，超过 ${ORDER_NEAR_ATR} 倍：121 张挂单只成交 18 张，离价 1.0–1.9 倍波幅的 16 小时内成交，3.3–5.7 倍的约 40 小时都没成交。${amending ? '这张单先留着不动（离价超过 3 倍会被自动撤掉），等价格回到 2 倍波幅以内再 amend' : `先不挂，等价格走到离它 ${fmt(ORDER_NEAR_ATR * atr)} 以内再挂，或者挂在离现价 2 倍波幅内的合格位置`}`);
  }
  // Minimum stop distance in hourly ranges (gold 2×).
  if (risk < mult * atr) return refuse(`止损离现价只有 ${fmt(risk)}（${(risk / price * 100).toFixed(2)}%），小于 ${mult} 倍小时平均波动 ${fmt(mult * atr)}（${(mult * atr / price * 100).toFixed(2)}%），正常波动就会打到；止损放远一点、仓位缩小`);
  // A reject order's stop beyond its zone.
  if (order?.when === 'reject' && Math.abs(stop - order.zone) < REJECT_STOP_ATR * atr) return refuse(`被拒挂单的止损 ${stop} 离${long ? '下探区' : '冲高区'} ${order.zone} 只有 ${fmt(Math.abs(stop - order.zone))}，要至少 ${REJECT_STOP_ATR} 倍小时波幅 ${fmt(REJECT_STOP_ATR * atr)}：冲到 ${order.zone} 的那根影线常常再多走一点，止损贴着就被一起扫掉；止损放到 ${fmt(order.zone + (long ? -1 : 1) * REJECT_STOP_ATR * atr)} ${long ? '下方' : '上方'}，赚亏比不够就把止盈放远或缩小仓位`);
  // Reward:risk (an order filling: FILL_REWARD_RISK from the fill price; it passed MIN_REWARD_RISK from its level).
  const minRR = fill ? FILL_REWARD_RISK : MIN_REWARD_RISK;
  if (Math.abs(take - price) < minRR * risk) return refuse(`止盈距离 ${fmt(Math.abs(take - price))} 不到止损距离 ${fmt(risk)} 的 ${minRR} 倍，赚亏比不够`);
  // Risk per trade (gold half, halved after a losing streak in its book, a loud trigger candle LOUD_RISK of it), within what
  // is left of today's risk (spent when an entry fills: an order is armed at full size and shrinks at the fill).
  let {streak, halved, budget} = riskBudget(v.total, log, symbol);
  const loud = fill && isLoud(+fill.loud);
  if (loud) budget *= LOUD_RISK;
  const dayLeft = day.total * DAILY_RISK - riskToday(log);
  if (!order && dayLeft < budget * 0.2) return refuse(`今天已成交的单打到止损合计会亏 ${(day.total * DAILY_RISK - dayLeft).toFixed(2)} USDT，每日风险额度 ${(day.total * DAILY_RISK).toFixed(2)}（当天起点的 ${DAILY_RISK * 100}%，约 3 笔满额单，不管输赢）只剩 ${Math.max(0, dayLeft).toFixed(2)}，今天不再开新仓`);
  if (!order) budget = Math.min(budget, dayLeft);
  // An add-on counts as the combined position: what (old + new) loses from here at the new stop, minus what the old part
  // already loses from here at its own stop (credit = what the tighter stop saves on the old part; 0 for the same stop).
  const credit = old?.stop ? old.qty * (stop - old.stop) * (1 - FEE) : 0;
  let loss = Math.max(0, exposure * risk / price + fee * 2 - credit), adjusted = null;
  if (loss > budget) {
    const most = (budget + credit) / (risk / price + (futures ? FUT_FEE : FEE) * 2) / leverage;
    // An order fills past its level, farther from the stop than it was sized for, or with little of today's risk left: it
    // shrinks to fit rather than being dropped (12-07 BTC: refused at 66.89 > 64, re-armed lower, and that one lost −24.65).
    if (!fill) return refuse(`打到止损会亏 ${loss.toFixed(2)} USDT，超过上限 ${budget.toFixed(2)}（组合的 ${(budget / v.total * 100).toFixed(2)}%${symbol === GOLD ? '，黄金减半' : ''}${halved ? `，${symbol === GOLD ? '黄金' : '币'}已连亏 ${streak} 笔所以减半` : ''}）；${futures ? '保证金' : '金额'}最多 ${most.toFixed(2)} USDT`);
    const note = `（${loud ? `触发K线放量 ${fill.loud} 倍，风险减到 ${LOUD_RISK * 100}%` : budget < dayLeft ? '成交价离止损比触发价远' : '今天的风险额度只剩这么多'}，${futures ? '保证金' : '金额'}从 ${amount} 缩到 ${most.toFixed(2)}，风险不超过 ${budget.toFixed(2)}）`;
    amount = Math.floor(most * 100) / 100;
    exposure = amount * leverage; fee = exposure * (futures ? FUT_FEE : FEE); loss = Math.max(0, exposure * risk / price + fee * 2 - credit);
    adjusted = {amount, note};
  }
  // Same-side risk: every crypto position on this side losing at its stop (gold exempt; BTC and alts move together).
  if (symbol !== GOLD) {
    const side = long ? 'long' : 'short', cap = v.total * SIDE_RISK;
    // An add-on: the old spot position is counted again at the new stop together with the new part, in lib.js openRisk's
    // measure (from cost), in place of what it counted at its own stop.
    const open = openRisk(state)[side] - (old?.stop ? Math.max(0, old.cost - old.qty * old.stop * (1 - FEE)) : 0);
    const adds = old ? Math.max(0, old.cost + amount - (old.qty + exposure * (1 - FEE) / price) * stop * (1 - FEE)) : loss;
    if (open + adds > cap) return refuse(`同方向（${long ? '做多' : '做空'}）的仓位打到止损已经会亏 ${open.toFixed(2)} USDT，加上这笔 ${adds.toFixed(2)}${old ? '（加仓后整个仓位按新止损算）' : ''} 超过组合的 ${SIDE_RISK * 100}%（${cap.toFixed(2)}）；比特币和山寨币通常一起涨跌，这笔打到止损最多只能亏 ${Math.max(0, cap - open).toFixed(2)} USDT`);
  }
  const info = {price, long, futures, amount, leverage, exposure, fee, loss, atr};
  const armed = () => {
    // One armed order per coin (a new one replaces it), MAX_ORDERS at once; checked when armed, not when proposed.
    if (order && !propose && state.orders.filter(o => o.symbol !== symbol).length >= MAX_ORDERS) return refuse(`最多同时挂 ${MAX_ORDERS} 张单，先 cancel 一张`);
    return pass(info, adjusted);
  };

  // A cap per coin: its spot value and futures margin together.
  const coin = (v.positions.find(p => p.symbol === symbol)?.value || 0) + (v.futures.find(f => f.symbol === symbol)?.margin || 0);
  if (!futures) {
    if (amount > state.cash) return refuse(`现金只有 ${state.cash.toFixed(2)} USDT`);
    if (amount < 1) return refuse('Bitget 现货每笔至少 1 USDT');
    // No adding to a losing spot position; a cap per coin.
    const held = v.positions.find(p => p.symbol === symbol);
    if (held && held.pnlPct < 0) return refuse(`${symbol} 现在亏 ${held.pnlPct.toFixed(2)}%，不在亏损的仓位上加码`);
    if (coin + amount > v.total * MAX_WEIGHT) return refuse(`${symbol} 会超过组合的 ${MAX_WEIGHT * 100}%（现货市值加合约保证金合计，已有 ${coin.toFixed(2)}，最多再买 ${Math.max(0, v.total * MAX_WEIGHT - coin).toFixed(2)} USDT）`);
    return armed();
  }
  const maxLev = symbol === GOLD ? Math.min(GOLD_MAX_LEVERAGE, MAX_LEVERAGE) : MAX_LEVERAGE;
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > maxLev) return refuse(`${symbol === GOLD ? '黄金' : ''}杠杆要是 1 到 ${maxLev} 的整数`);
  if (state.futures[symbol]) return refuse(`已经有 ${symbol} ${state.futures[symbol].side} 仓位，先 close 再开`);
  if (exposure < 5) return refuse('仓位价值至少 5 USDT');
  if (amount + fee > state.cash) return refuse(`现金只有 ${state.cash.toFixed(2)} USDT（保证金 + 手续费 ${(amount + fee).toFixed(2)}）`);
  // A cap per coin (by margin) and on futures margin in total.
  const used = v.futures.reduce((a, f) => a + f.margin, 0);
  if (coin + amount > v.total * MAX_WEIGHT) return refuse(`${symbol} 的保证金${coin ? `加上现货市值 ${coin.toFixed(2)} ` : ''}会超过组合的 ${MAX_WEIGHT * 100}%（最多 ${Math.max(0, v.total * MAX_WEIGHT - coin).toFixed(2)} USDT）`);
  if (used + amount > v.total * MAX_FUT_MARGIN) return refuse(`合约保证金合计会超过组合的 ${MAX_FUT_MARGIN * 100}%（还能用 ${(v.total * MAX_FUT_MARGIN - used).toFixed(2)} USDT）`);
  // The stop before the liquidation price.
  info.liq = liqPrice({side: action, qty: exposure / price, entry: price, margin: amount});
  if (long ? stop <= info.liq : stop >= info.liq) return refuse(`止损 ${stop} 在强平价 ${fmt(info.liq)} 之外，降低杠杆或把止损挪近`);
  return armed();
}

// A trigger candle that traded ≥VOLUME_X its last 24 hours' average volume (paper/orders.js measures it): the fill gets
// LOUD_RISK of the risk budget.
const isLoud = ratio => ratio >= VOLUME_X;

// paper/orders.js: whether an untriggered order is dropped. closed = hourly candles [time, open, high, low, close, …] that
// have closed, oldest first; atr = their average hourly range (last 25). Returns null (keep waiting), {why: 'expired'}, or
// {why: 'far', closes, at}: the last two closes since it was placed both more than FAR_ATR hourly ranges from its trigger
// (a reject order's zone, otherwise its level).
function staleOrder(o, closed, atr, now) {
  const placed = Date.parse(o.placed), at = o.when === 'reject' ? o.zone : o.level;
  const far = closed.slice(-2).filter(x => x[0] + HOUR > placed && Math.abs(at - x[4]) > FAR_ATR * atr);
  if (now >= Date.parse(o.expires)) return {why: 'expired'};
  if (far.length === 2) return {why: 'far', closes: far.map(x => x[4]), at};
  return null;
}

module.exports = {check, precheck, market, halted, isLoud, staleOrder};
