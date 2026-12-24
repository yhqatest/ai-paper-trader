// Shared helpers for the AI paper-trading bot (paper/market.js, paper/trade.js).
// A copy lives in yinghui02/t-monitor for the dashboard API; keep the two in step.
// State lives in $STATE_DIR (the `paper` branch in CI): state.json = cash + spot positions + futures
// positions, log.jsonl = one line per trade or hold decision. Prices come from Bitget's public spot and
// USDT-M perpetual futures APIs.
const fs = require('fs');
const path = require('path');

const DIR = process.env.STATE_DIR || path.join(__dirname, 'state');
const STATE = path.join(DIR, 'state.json');
const LOG = path.join(DIR, 'log.jsonl');
const START_CASH = +process.env.START_CASH || 1000; // virtual USDT for a new wallet (the second wallet starts with 50); kept in state.start
const FEE = 0.001;            // Bitget spot taker fee
const MIN_VOLUME = 1e7;       // only coins with ≥10M USDT traded in 24h, which keeps out thin small caps
// Each wallet trades in a mode (env MODE, set per wallet in the workflow). On 2026-11-30 the owner put the 1,000 USDT
// wallet on aggressive, chasing +20 USDT a day, and the 50 USDT one on steady. Normal is the rules before that.
// On 2026-12-07 steady became the orders-only control: by then the 5 filled orders had made +325.6 USDT (5 wins) and the
// 21 market-entry shorts +16.4, so the 50 wallet enters only through orders, at 2% risk so its results are big enough to read
// (at 1% and 2x its trades moved cents). ordersOnly = every entry must be an order.
const MODES = {
// On 2026-12-09 aggressive went orders-only too: by then its 38 market entries had made −44.3 USDT and its 6 order fills +300.9.
// dailyRisk (12-09, from Jakeschincariol/day-trader-skill): the losses at the stop of every entry filled today, win or lose,
// stay within this share of the day's start, three full-size entries. At 10% the 1,000 wallet's 12-04 would have lost its
// third and fourth fills (+68, +62.5); at 15% only part of the fourth.
  aggressive: {label: '激进', risk: 0.05, side: 0.08, leverage: 10, futMargin: 0.8, weight: 0.5, dailyLoss: 0.1, dailyRisk: 0.15, target: 20, ordersOnly: true},
  steady: {label: '稳健', risk: 0.02, side: 0.04, leverage: 5, futMargin: 0.6, weight: 0.6, dailyLoss: 0.05, dailyRisk: 0.06, target: 0, ordersOnly: true},
// trial (12-24): the go-live trial. The +20 USDT/day target pushed every entry to ~64 USDT of risk, and since 12-16 the
// wallet averaged about −5 USDT a day; the trial trades smaller, without a target, for the 4-week evaluation (RULES_FROZEN_UNTIL).
  trial: {label: '试运行', risk: 0.03, side: 0.06, leverage: 5, futMargin: 0.6, weight: 0.5, dailyLoss: 0.06, dailyRisk: 0.09, target: 0, ordersOnly: true},
  normal: {label: '标准', risk: 0.025, side: 0.04, leverage: 5, futMargin: 0.5, weight: 0.3, dailyLoss: 0.05, dailyRisk: 0.075, target: 0},
};
const MODE = MODES[process.env.MODE] ? process.env.MODE : 'normal', M = MODES[MODE];
const DAILY_TARGET = M.target; // USDT a day the wallet aims for (0 = no target)
const ORDERS_ONLY = !!M.ordersOnly; // entries only as orders (trade.js order …), no market entries
const MAX_WEIGHT = M.weight;  // one coin ≤ this share of portfolio value
const MAX_TRADES_PER_RUN = 3;
// Futures: USDT-M perpetuals, isolated margin, one position per coin.
const FUT_FEE = 0.0006;       // Bitget futures taker fee
const MIN_FUT_VOLUME = 1e7;   // futures contracts with ≥10M USDT traded in 24h (≈50 contracts)
const MAX_LEVERAGE = M.leverage;
const MAX_FUT_MARGIN = M.futMargin; // all futures margin together ≤ this share of portfolio value
const MMR = 0.005;            // maintenance margin rate used for the liquidation price
// Risk rules, partly from JakeNesler/Claude_Prophet's TRADING_RULES.md (the owner asked to learn from it).
const RISK_PER_TRADE = M.risk; // a stopped-out entry loses ≤ this share of the portfolio (half that after a losing streak)
const LOSS_STREAK = 3;        // this many losing exits in a row halves the risk until a win
const MIN_REWARD_RISK = 1.5;  // take-profit distance ≥1.5× the stop distance
// An order is checked at 1.5× from its trigger level when armed; at the fill the price is a little past the level, which
// eats into the ratio. By 12-09 eleven triggered orders had been dropped at 1.3–1.48×, and played out they would have
// made about +284 USDT (take-profits +486, stops −183), so the fill only needs this much.
const FILL_REWARD_RISK = 1.2;
const ATR_STOP = 1.5;         // stop ≥1.5× the coin's average hourly range away, so normal swings don't hit it
const GOLD_ATR_STOP = 2;      // gold's breakouts kept wicking back through stops at 1.5×, so it needs 2×
// Gold is exempt from the BTC rules, so it became where the bot went when crypto was blocked: 2 wins in 8, −33 USDT
// by 12-02, the last two 5x shorts −31.7. Until it earns more, gold trades at half the risk and ≤3x.
const GOLD_RISK = 0.5;        // gold's risk per trade = this × the mode's
const GOLD_MAX_LEVERAGE = 3;
// Longs, spot or futures, only in the majors and gold: the first 8 longs, all in small coins, were all stopped out.
const LONG_COINS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'XAUTUSDT'];
const SCRATCH = 0.002;        // a losing exit smaller than this share of the starting cash (a stop moved to break-even) doesn't count toward a losing streak
const STALL_HOURS = 3;        // BTC's rebound counts as stalled once its 12-hour high is this many closed hours old…
const STALL_DROP = 0.01;      // …and the last hourly close is at least this far below that high
// Orders: an entry that fills on its own once an hourly candle closes past a level (paper/orders.js, every run).
const MAX_ORDERS = 3;         // armed at once per wallet
// An order not triggered by then is dropped. 12 hours had the trader cancelling and re-placing the same order every few
// hours (12-05 to 12-08: 35 placed, 32 cancelled, 2 filled); now it amends one instead (trade.js amend), which also extends it.
const ORDER_HOURS = 24;
const COOLDOWN_HOURS = 2;     // no re-entry on the same coin and side within 2h of a losing exit: all three instant re-entries lost
const DAILY_RISK = M.dailyRisk;      // today's filled entries together may lose ≤ this share of the day's start at their stops
const DAILY_LOSS_STOP = M.dailyLoss; // no new entries once the portfolio is this far below where it started the day (UTC+8)
const SIDE_RISK = M.side;     // all crypto positions on one side together lose ≤ this share if every stop is hit (BTC and alts move together)
const BOUNCE_NO_SHORT = 0.05; // no new crypto shorts while BTC is ≥5% above its 3-day low: shorts into the rebound after a crash kept failing
// A breakdown short (`order below … short`, crypto) only while BTC is within 5% of its 7-day low (168 closed hours), armed
// and at the fill, stalled rebound or not. The 5 winning fills (12-02~04, +325.6) came with BTC 0.3–3.6% off its 7-day low,
// still making new lows; all 10 losers in both wallets (12-05~11, −95.5 in the 1,000 one) came with BTC 6.8–17% off it,
// bouncing in a range where every breakdown was pulled back. Range-top reject shorts are left alone.
const BREAKDOWN_SHORT = 0.05;
// A triggered order whose trigger candle traded ≥VOLUME_X its last 24 hours' average volume fills at LOUD_RISK of the risk
// budget (12-20). By then such loud triggers, filled or played out, were 25 for −345 USDT (7 wins) and the quieter ones 27 for
// +741 (16 wins); only 4 of the loud ones had actually filled (+6.8), so it halves them rather than dropping them.
const VOLUME_X = 1.5, LOUD_RISK = 0.5;
// An untriggered order whose trigger (a reject order's zone, otherwise its level) was more than FAR_ATR hourly ranges from
// the last two hourly closes is dropped (paper/orders.js): far orders held a slot without filling (12-20: a 48000 order kept
// for 22 hours at 2.3–5.7 ranges away). Played back from 12-09, it would have dropped 5 orders, none of which ever filled.
const FAR_ATR = 3;
// An order can only be placed or amended while its trigger (a reject order's zone, otherwise its level) is within this many
// hourly ranges of the price (12-24). By then 121 orders had been placed and 18 filled (14.9%), and 57 cancels were "too far
// from price" or "cancel and re-place elsewhere": orders 1.0–1.9 ranges away filled within 16 hours, 3.3–5.7 away never in ~40.
const ORDER_NEAR_ATR = 2;
// Stops the code moves by itself in settle (12-24), from the mistake ledger:
// M10: when a BTC futures position closes (stop, take-profit, liquidation or the AI's own close), every other crypto futures
// position on the same side gets its stop pulled to its swing extreme since entry (short: highest high, long: lowest low)
// plus M10_ATR hourly ranges, if that is tighter. Three alts left with their stops after BTC's exit all lost (−64.70, SOL −35.05).
const M10_ATR = 1;
// M16: once a futures position's best open profit has reached LOCK_R of its initial risk (entry to its first stop), the stop goes
// to at least break-even after fees and slippage, then trails the latest hourly swing extreme ± TRAIL_ATR hourly ranges. The
// same SOL short was +31 before closing −35.05, and a BTC short that was +87 banked only +27.99.
const LOCK_R = 0.8, TRAIL_ATR = 1;
// A reject order's stop is at least this many hourly ranges beyond its zone, so the wick that reaches the zone doesn't take
// the stop too (12-20; the reviewer twice caught stops 54 and 60 past the high). Measured from the 12-hour high instead it
// would have blocked the NEAR fill (+26.9), so it is measured from the zone; no fill since 12-09 had less than 1.2.
const REJECT_STOP_ATR = 1;
// Gold entries are paused (12-20): 3 wins in 11 exits, −49.0 USDT, losing on both sides even at half risk and ≤3x. The gold
// view is still recorded every run; lift this once the view has called gold right for a while.
const GOLD_PAUSED = true;
const LESSONS = path.join(DIR, 'lessons.md'); // the daily review's lessons, read by every run
// The rules this run trades under, stamped on every log line and in experiment.json (paper/health.js) so results from
// different rule sets aren't mixed up. Bump it with every material change to the rules, prompts, model or fills.
const RULE_VERSION = '2026-12-24.2';
// The rules are frozen for a 4-week evaluation until this date (UTC+8): only bug fixes that don't change trading behaviour may
// land before then, and they must NOT bump RULE_VERSION — a version bump restarts the go-live clock (paper/golive.js).
const RULES_FROZEN_UNTIL = '2027-01-21';
const GOLD = 'XAUTUSDT';      // Tether Gold, 1 token = 1 troy oz; the owner wants gold watched every run

// State is written atomically (a temp file renamed over state.json), so a crash mid-write can't leave half a file.
// Log lines for changes settle (and sellSpot / closeFutures) make to the state are not appended at once: they wait on the
// state object (logLater) and saveState writes them only after the state that contains the change is on disk. Before
// 12-24 a close was appended first and the state saved later by the caller; when anything in between failed (a Bitget
// timeout on the next coin), the position was still open in state.json and the next run closed and logged it again.
// For a crash between the two writes, the waiting lines are saved inside state.json (pendingLog) first, and loadState
// appends any of them the log doesn't have yet, so each line is logged exactly once.
const PENDING = Symbol('pendingLog'); // not enumerable to JSON.stringify, so never written as such
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
function appendLines(lines) {
  if (!lines.length) return;
  // A log whose last line was cut off (a crash mid-append) gets a newline first, so the next line stays parseable.
  let prefix = '';
  try { const fd = fs.openSync(LOG, 'r'), b = Buffer.alloc(1), size = fs.fstatSync(fd).size; if (size) fs.readSync(fd, b, 0, 1, size - 1); fs.closeSync(fd); if (size && b[0] !== 10) prefix = '\n'; } catch {}
  fs.appendFileSync(LOG, prefix + lines.map(l => l + '\n').join(''));
}
function loadState() {
  const s = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {cash: START_CASH, start: START_CASH, positions: {}, started: new Date().toISOString()};
  s.futures ||= {};
  s.orders ||= [];
  if (s.pendingLog) { // the last save stopped between state.json and the log
    const have = new Set(fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n') : []);
    appendLines(s.pendingLog.filter(l => !have.has(l)));
    delete s.pendingLog;
    writeAtomic(STATE, JSON.stringify(s, null, 2) + '\n');
  }
  return s;
}
function saveState(s) {
  fs.mkdirSync(DIR, {recursive: true});
  const lines = s[PENDING] || [];
  if (!lines.length) return writeAtomic(STATE, JSON.stringify(s, null, 2) + '\n');
  writeAtomic(STATE, JSON.stringify({...s, pendingLog: lines}, null, 2) + '\n');
  appendLines(lines);
  s[PENDING] = [];
  writeAtomic(STATE, JSON.stringify(s, null, 2) + '\n');
}
function readLog() {
  return fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}
// Each line also gets the rule version, whether it is a simulated fill (execution) or a decision, and the time of the
// latest Bitget data this process read, when it read any (holds and gold views don't fetch).
const EXECUTIONS = ['buy', 'sell', 'long', 'short', 'close', 'liquidated'];
let marketAt = null;
// That time is also kept in market.json when the process ends, for health.json (paper/health.js): the 15-minute
// settling reads Bitget without logging anything, so the log alone left the dashboard's market time hours behind.
const MARKET = path.join(DIR, 'market.json');
process.on('exit', () => {
  if (!marketAt) return;
  try {
    const old = JSON.parse(fs.existsSync(MARKET) ? fs.readFileSync(MARKET, 'utf8') : '{}').market_data_at;
    if (!old || old < marketAt) fs.writeFileSync(MARKET, JSON.stringify({market_data_at: marketAt}) + '\n');
  } catch {}
});
const logLine = entry => JSON.stringify({time: new Date().toISOString(), run: process.env.RUN_ID || 'local', ...entry, rule_version: RULE_VERSION,
  event_type: EXECUTIONS.includes(entry.action) ? 'execution' : 'decision', ...marketAt && {market_data_at: marketAt}});
function appendLog(entry) {
  fs.mkdirSync(DIR, {recursive: true});
  appendLines([logLine(entry)]);
}
// A line about a change to `state`, written by the next saveState(state) after the state itself (see PENDING above).
function logLater(state, entry) {
  (state[PENDING] ||= []).push(logLine(entry));
}

async function bitget(pathAndQuery) {
  const r = await fetch('https://api.bitget.com' + pathAndQuery, {signal: AbortSignal.timeout(15000)});
  const j = await r.json();
  if (j.code !== '00000') throw new Error(`Bitget ${j.code}: ${j.msg}`);
  if (j.requestTime) marketAt = new Date(+j.requestTime).toISOString();
  return j.data;
}
// symbol → ticker, online crypto/USDT pairs only (Bitget's tokenized stocks have base coins like `rNVDA`).
async function tickers() {
  const [all, symbols] = await Promise.all([bitget('/api/v2/spot/market/tickers'), bitget('/api/v2/spot/public/symbols')]);
  const crypto = new Set(symbols.filter(s => s.quoteCoin === 'USDT' && s.status === 'online' && !/^r[A-Z0-9]/.test(s.baseCoin)).map(s => s.symbol));
  return Object.fromEntries(all.filter(t => crypto.has(t.symbol) && +t.lastPr > 0).map(t => [t.symbol, t]));
}

// symbol → USDT-M perpetual ticker (lastPr, bidPr, askPr, markPrice, fundingRate, usdtVolume, …), crypto and gold only
// (contracts on stocks and other real-world assets are marked isRwa).
async function futuresTickers() {
  const [all, contracts] = await Promise.all([bitget('/api/v2/mix/market/tickers?productType=USDT-FUTURES'), bitget('/api/v2/mix/market/contracts?productType=USDT-FUTURES')]);
  // Real-world-asset contracts (stock tokens and the like) are left out, except the gold one the owner wants traded.
  const ok = new Set(contracts.filter(c => (c.isRwa !== 'YES' || c.symbol === GOLD) && c.symbolStatus === 'normal' && c.symbolType === 'perpetual').map(c => c.symbol));
  return Object.fromEntries(all.filter(t => ok.has(t.symbol) && +t.lastPr > 0).map(t => [t.symbol, t]));
}

// symbol → {h1, h4}: price change over the last 1 and 4 hours, from hourly closes.
// 10 requests per second keeps under Bitget's public rate limit (it answers 429 at ~20/s).
async function recentChanges(symbols) {
  const out = {};
  for (let i = 0; i < symbols.length; i += 10) {
    if (i) await new Promise(r => setTimeout(r, 1000));
    await Promise.all(symbols.slice(i, i + 10).map(async sym => {
      const c = (await bitget(`/api/v2/spot/market/candles?symbol=${sym}&granularity=1h&limit=5`).catch(() => [])).map(k => +k[4]);
      if (c.length === 5) out[sym] = {h1: c[4] / c[3] - 1, h4: c[4] / c[0] - 1};
    }));
  }
  return out;
}

// Average hourly true range over the last 24 hours, spot or perpetual candles.
async function hourlyAtr(symbol, futures) {
  const k = await bitget(futures ? `/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=1H&limit=25`
    : `/api/v2/spot/market/candles?symbol=${symbol}&granularity=1h&limit=25`);
  const c = k.sort((a, b) => a[0] - b[0]).map(x => x.slice(1, 5).map(Number));
  const tr = c.slice(1).map(([, h, l], i) => Math.max(h - l, Math.abs(h - c[i][3]), Math.abs(l - c[i][3])));
  return tr.reduce((a, b) => a + b, 0) / tr.length;
}

// How far the stop must be, in multiples of the hourly range, for this coin.
const atrStop = symbol => symbol === GOLD ? GOLD_ATR_STOP : ATR_STOP;

// When an order triggers, given hourly candles [time, open, high, low, close] oldest first: the first candle closing after
// `from` and by `to` that closes at or past the level (above / below), or, for a reject order, that closes back under
// (short) / over (long) the level once price has reached the zone since `from`, in that candle or an earlier one: a push
// into resistance (support) that failed. Returns {time: the close's time, price: the close} or null.
// The candle reaching the zone must open on the near side of it (short: below the zone), so it was a push into it; a candle
// that opens above the zone and falls through is a breakdown, not a rejection (12-22, mistake M02: 12-18 07:00 opened at
// 45740 over a 45400 zone, filled, −22.11). Played back over every reject order since 12-09, only that fill changes.
const HOUR = 3600000;
function orderTrigger(o, candles, from, to) {
  let touched = false;
  for (const [t, open, high, low, close] of candles) {
    if (t + HOUR <= from || t + HOUR > to) continue;
    if (o.when === 'reject') {
      touched ||= o.side === 'short' ? open < o.zone && high >= o.zone : open > o.zone && low <= o.zone;
      if (!touched || (o.side === 'short' ? close > o.level : close < o.level)) continue;
    } else if (o.when === 'above' ? close < o.level : close > o.level) continue;
    return {time: t + HOUR, price: close};
  }
  return null;
}
// An order's trigger in Chinese, for logs and messages.
const orderWhen = o => o.when === 'reject'
  ? `${o.side === 'short' ? `冲到 ${o.zone} 以上后小时线收回 ${o.level} 下方` : `跌到 ${o.zone} 以下后小时线收回 ${o.level} 上方`}`
  : `小时线收${o.when === 'above' ? '上' : '下'} ${o.level}`;

// The most recent losing exit on this coin and side (spot sells count as long) within the cooldown, if any.
function recentLoss(log, symbol, side, now = Date.now()) {
  return log.filter(e => e.symbol === symbol && e.pnl != null && e.pnl <= 0 && (e.action === 'sell' ? 'long' : e.side) === side
    && ['sell', 'close', 'liquidated'].includes(e.action) && now - Date.parse(e.time) < COOLDOWN_HOURS * 3600000).pop();
}

// BTC's daily trend: down = below a falling 20-day average, up = above a rising one, otherwise sideways.
// bounce = how far BTC is above the lowest low of the last 3 daily candles (today included).
async function btcTrend() {
  const k = (await bitget('/api/v2/spot/market/candles?symbol=BTCUSDT&granularity=1day&limit=30')).sort((a, b) => a[0] - b[0]), c = k.map(x => +x[4]);
  const sma = end => c.slice(end - 20, end).reduce((a, b) => a + b, 0) / 20;
  const close = c.at(-1), now = sma(c.length), before = sma(c.length - 5);
  const trend = close < now && now < before ? 'down' : close > now && now > before ? 'up' : 'sideways';
  const low3 = Math.min(...k.slice(-3).map(x => +x[3]));
  // Stalled rebound: the high of the last 12 closed hours is ≥3 hours old and the last close is ≥1% under it.
  // Then shorts are allowed again even ≥5% off the low: the lower-highs short from the top of the range is the one
  // the bot kept writing down and missing (12-01, about +19).
  // The last 168 closed hours give the 7-day low (BREAKDOWN_SHORT); the last 12 of them the rebound's high.
  const week = (await bitget('/api/v2/spot/market/candles?symbol=BTCUSDT&granularity=1h&limit=169')).sort((a, b) => a[0] - b[0]).slice(0, -1), h = week.slice(-12);
  const highs = h.map(x => +x[2]), high12 = Math.max(...highs), age = highs.length - 1 - highs.lastIndexOf(high12), last = +h.at(-1)[4];
  const stalled = age >= STALL_HOURS && last <= high12 * (1 - STALL_DROP), low7 = Math.min(...week.map(x => +x[3]));
  return {trend, close, sma20: now, sma20Before: before, low3, bounce: close / low3 - 1, high12, high12Age: age, stalled, low7, last, off7: last / low7 - 1};
}

// The bot's record from its exits (spot sells, futures closes, liquidations): win rate, average win and loss,
// and how many losses in a row it ended on.
function record(log) {
  const exits = log.filter(e => ['sell', 'close', 'liquidated'].includes(e.action) && e.pnl != null);
  const wins = exits.filter(e => e.pnl > 0), losses = exits.filter(e => e.pnl <= 0), avg = a => a.length ? a.reduce((t, e) => t + e.pnl, 0) / a.length : 0;
  let streak = 0;
  for (let i = exits.length - 1; i >= 0 && exits[i].pnl <= 0; i--) streak++;
  return {exits, wins: wins.length, losses: losses.length, avgWin: avg(wins), avgLoss: avg(losses), total: exits.reduce((t, e) => t + e.pnl, 0), streak};
}

// Losing exits in a row on gold, or on crypto (each its own book, so gold's losses don't shrink crypto trades
// and the other way round). Scratches (a loss under SCRATCH of the starting cash) are skipped, neither counting nor breaking it.
function lossStreak(log, symbol) {
  const gold = symbol === GOLD, exits = log.filter(e => ['sell', 'close', 'liquidated'].includes(e.action) && e.pnl != null && (e.symbol === GOLD) === gold);
  let streak = 0;
  for (let i = exits.length - 1; i >= 0; i--) {
    if (exits[i].pnl > 0) break;
    if (exits[i].pnl < -START_CASH * SCRATCH) streak++;
  }
  return streak;
}
// What a stopped-out entry on this coin may lose: the mode's risk (gold half), halved again after LOSS_STREAK
// losses in a row in its book.
function riskBudget(total, log, symbol) {
  const streak = lossStreak(log, symbol);
  return {streak, halved: streak >= LOSS_STREAK, budget: total * RISK_PER_TRADE * (symbol === GOLD ? GOLD_RISK : 1) * (streak >= LOSS_STREAK ? 0.5 : 1)};
}

// What today's (UTC+8) filled entries would lose at their stops as filled, win or lose, gold included.
function riskToday(log, now = Date.now()) {
  const start = new Date(new Date(now + 8 * 3600000).toISOString().slice(0, 10) + 'T00:00:00+08:00').toISOString();
  return log.filter(e => ['buy', 'long', 'short'].includes(e.action) && e.time >= start && e.stop)
    .reduce((a, e) => a + e.qty * Math.abs(e.price - e.stop) + 2 * (e.fee || 0), 0);
}

// Where the portfolio stood when today (UTC+8) began. settle records it first thing on a new day (dayOpen below), before
// any of today's stops or take-profits, valued at the prices of 00:00 UTC+8. This is the fallback for a state settle
// hasn't seen yet today: then the value the caller passes is recorded, the first time it's asked for each day.
function dayStart(state, total) {
  const date = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  if (state.day?.date !== date) state.day = {date, total};
  return state.day;
}

// BTC price at a past moment (the close of that minute), for the buy-and-hold benchmark.
async function btcAt(time) {
  const t = Date.parse(time);
  const c = await bitget(`/api/v2/spot/market/history-candles?symbol=BTCUSDT&granularity=1min&endTime=${t + 60000}&limit=2`);
  const k = c.filter(k => +k[0] <= t).pop() || c[0];
  return +k[4];
}

// A spot position: {qty, cost, stop, take, checked}. Positions bought before stops existed have none.
// Sells `frac` of a spot position at `price` and logs it; extra = {reason, trigger?}.
function sellSpot(state, symbol, frac, price, extra) {
  const p = state.positions[symbol], qty = p.qty * frac, gross = qty * price, cost = p.cost * frac, back = gross * (1 - FEE);
  state.cash += back;
  if (frac >= 1) delete state.positions[symbol];
  else Object.assign(p, {qty: p.qty - qty, cost: p.cost - cost});
  logLater(state, {action: 'sell', symbol, price, qty, usdt: back, fee: gross * FEE, pnl: back - cost, ...extra});
  return {qty, back, pnl: back - cost};
}

// A futures position: {side: 'long'|'short', qty, entry, margin, cost (margin + opening fee), leverage, stop, take,
// funding (paid so far, negative = received), opened, checked}. Margin shrinks as funding is paid.
const dir = p => p.side === 'long' ? 1 : -1;
// Isolated liquidation: margin + unrealised pnl falls to the maintenance margin.
function liqPrice(p) {
  return p.side === 'long' ? (p.entry * p.qty - p.margin) / (p.qty * (1 - MMR)) : (p.entry * p.qty + p.margin) / (p.qty * (1 + MMR));
}
const equity = (p, price) => Math.max(0, p.margin + dir(p) * (price - p.entry) * p.qty);

// What the open crypto positions would lose if every stop were hit, by side; gold is left out since it doesn't move
// with BTC. A stop already past the entry has locked in a gain and counts as 0.
function openRisk(state) {
  const r = {long: 0, short: 0};
  for (const [sym, p] of Object.entries(state.positions)) if (sym !== GOLD && p.stop) r.long += Math.max(0, p.cost - p.qty * p.stop * (1 - FEE));
  for (const [sym, p] of Object.entries(state.futures || {})) if (sym !== GOLD && p.stop) r[p.side] += Math.max(0, dir(p) * (p.entry - p.stop) * p.qty + p.qty * p.stop * FUT_FEE);
  return r;
}

// Closes `frac` of a futures position at `price` and logs it; extra = {reason, trigger?}.
function closeFutures(state, symbol, frac, price, extra) {
  const p = state.futures[symbol], qty = p.qty * frac, margin = p.margin * frac, cost = p.cost * frac;
  const fee = qty * price * FUT_FEE, back = Math.max(0, margin + dir(p) * (price - p.entry) * qty - fee);
  state.cash += back;
  if (frac >= 1) delete state.futures[symbol];
  else Object.assign(p, {qty: p.qty - qty, margin: p.margin - margin, cost: p.cost - cost});
  logLater(state, {action: 'close', symbol, side: p.side, leverage: p.leverage, price, qty, usdt: back, fee, pnl: back - cost, ...extra});
  return {back, pnl: back - cost};
}

// Hourly perpetual candles [time, open, high, low, close], oldest first; the last one is still forming.
async function futHourly(symbol, limit) {
  return (await bitget(`/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=1H&limit=${limit}`))
    .map(x => x.slice(0, 5).map(Number)).sort((a, b) => a[0] - b[0]);
}
// Average hourly true range of the last 25 of those candles, the same measure as hourlyAtr.
function rangeOf(c) {
  c = c.slice(-25);
  const tr = c.slice(1).map(([, , h, l], i) => Math.max(h - l, Math.abs(h - c[i][4]), Math.abs(l - c[i][4])));
  return tr.reduce((a, b) => a + b, 0) / tr.length;
}
// The code's own stop moves (M10, M16): the tightest of `levels` that is tighter than the stop and still on the safe side of
// `price` (a stop past the price would fill at once), logged like the AI's `stops`. Never loosens. Returns a settle line or null.
function tighten(state, symbol, levels, price, auto, why) {
  const p = state.futures[symbol], d = dir(p);
  const ok = levels.filter(x => x > 0 && d * (x - p.stop) > 0 && d * (price - x) > 0).map(x => +x.toPrecision(6)).filter(x => d * (x - p.stop) > 0);
  if (!ok.length) return null;
  const stop = d > 0 ? Math.max(...ok) : Math.min(...ok), from = p.stop;
  p.stop = stop; p.autoStop = auto; // trade.js stops refuses to loosen it from here on
  logLater(state, {action: 'stops', symbol, side: p.side, stop, take: p.take, auto, reason: `${auto}：${why}，止损 ${from} → ${stop}（代码自动收紧，只收不放）`});
  return `${symbol} ${p.side} auto-stop ${auto}: ${from} → ${stop}`;
}
// M10 (see M10_ATR above): after BTC's `side` position closed, `how` saying how (Chinese). Gold is left alone, as in the
// same-side rule: it doesn't move with BTC. Returns settle lines.
async function sameSideExit(state, side, how) {
  const out = [];
  for (const [symbol, p] of Object.entries(state.futures)) {
    if (symbol === 'BTCUSDT' || symbol === GOLD || p.side !== side) continue;
    const opened = Date.parse(p.opened), c = await futHourly(symbol, Math.min(1000, Math.max(25, Math.ceil((Date.now() - opened) / HOUR) + 2)));
    const since = c.filter(k => k[0] + HOUR > opened), atr = rangeOf(c), long = side === 'long';
    if (!since.length || !(atr > 0)) continue;
    const ext = long ? Math.min(...since.map(k => k[3])) : Math.max(...since.map(k => k[2]));
    const line = tighten(state, symbol, [ext - dir(p) * M10_ATR * atr], c.at(-1)[4], 'M10',
      `比特币${long ? '多' : '空'}单已出场（${how}），同方向的 ${symbol} 止损收到入场以来${long ? '最低' : '最高'}点 ${ext} ${long ? '下' : '上'}方 ${M10_ATR} 倍小时波幅（${atr.toPrecision(4)}）；之前 BTC 出场后山寨仓止损不动 3 次全亏（−64.70，SOL 空单 −35.05）`);
    if (line) out.push(line);
  }
  return out;
}
// M16 (see LOCK_R above), for an open futures position whose best price since entry is p.best. The initial stop is p.stop0
// (set at entry; for older positions the stop as first seen, unless it was already past the entry). Returns a settle line or null.
async function lockProfit(state, symbol) {
  const p = state.futures[symbol], d = dir(p), r = Math.abs(p.entry - p.stop0);
  if (!(r > 0) || !(p.best > 0)) return null;
  const bestR = d * (p.best - p.entry) / r;
  if (!p.locked && bestR < LOCK_R) return null;
  const c = await futHourly(symbol, 49), atr = rangeOf(c), price = c.at(-1)[4], opened = Date.parse(p.opened);
  // The latest swing since entry: a closed hour whose low (long) / high (short) is at or past both neighbours', also closed.
  const closed = c.slice(0, -1), at = d > 0 ? 3 : 2;
  let swing = null;
  for (let i = closed.length - 2; i >= 1 && closed[i][0] + HOUR > opened; i--)
    if (d * (closed[i - 1][at] - closed[i][at]) >= 0 && d * (closed[i + 1][at] - closed[i][at]) >= 0) { swing = closed[i][at]; break; }
  const be = p.entry * (1 + d * (2 * FUT_FEE + slip(symbol)));
  const first = !p.locked;
  p.locked = true;
  return tighten(state, symbol, [be, ...swing != null ? [swing - d * TRAIL_ATR * atr] : []], price, 'M16',
    `${first ? `最佳浮盈到过 ${bestR.toFixed(2)}R（≥${LOCK_R}R，1R = ${+r.toPrecision(6)}），止损至少移到保本加手续费 ${+be.toPrecision(6)}` : '浮盈已锁'}${swing != null ? `，再跟到最近小时线摆动${d > 0 ? '低' : '高'}点 ${swing} ${d > 0 ? '下' : '上'}方 ${TRAIL_ATR} 倍小时波幅（${atr.toPrecision(4)}）` : ''}；之前 SOL 空单浮盈 +31 最后亏 −35.05，BTC 空单浮盈 +87 只拿到 +27.99`);
}

// Catches positions up with what happened since they were last checked, against 1-minute candles (15-minute
// when the gap is over 1000 minutes), in time order: spot stop-loss / take-profit, and for futures funding
// settlements, stop-loss / take-profit and liquidation. Within one candle the stop counts before the take-profit.
// Then the code's own stop moves, at the end of each settle (not candle by candle, as a bot checking every run would):
// M16 locks in a futures position's profit, and M10 tightens the same-side alts after BTC's position closed.
// Times in log reasons are UTC+8. Returns lines describing what happened.
// A stop-loss is a market order once touched, so it fills worse than its price: at the candle's open if price gapped past
// it, then STOP_SLIP further (12-09, after NautilusTrader's fill models; filling every stop at its exact price flattered
// the record, most on fast days like 12-04). On the stops so far it would have cost about 4.6 USDT. Take-profits are
// limit orders and fill at their price.
const STOP_SLIP = {BTCUSDT: 0.0005, ETHUSDT: 0.0005, XAUTUSDT: 0.0005}, OTHER_SLIP = 0.001;
const slip = symbol => STOP_SLIP[symbol] ?? OTHER_SLIP;
function stopFill(symbol, long, stop, open) {
  const worst = long ? Math.min(stop, open) : Math.max(stop, open);
  return +(worst * (1 + (long ? -1 : 1) * slip(symbol))).toPrecision(8);
}
const utc8 = ms => new Date(ms + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
// The price of a coin at `at` (ms): the open of the first 1-minute candle starting at or after it, or null.
async function priceAt(symbol, futures, at) {
  try {
    const k = await bitget(futures ? `/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=1m&startTime=${at}&endTime=${at + 5 * 60000}&limit=5`
      : `/api/v2/spot/market/candles?symbol=${symbol}&granularity=1min&startTime=${at}&endTime=${at + 5 * 60000}&limit=5`);
    const c = k.map(x => x.map(Number)).filter(x => x[0] >= at).sort((a, b) => a[0] - b[0])[0];
    return c && c[1] > 0 ? c[1] : null;
  } catch { return null; }
}
// The portfolio as it stands (before this settle) valued at 00:00 UTC+8 `boundary`: each position at its price then, or,
// opened after it or with no price to be had, at its own entry (its value before any of today's moves).
async function dayOpen(state, boundary) {
  let total = state.cash;
  for (const [symbol, p] of Object.entries(state.positions)) {
    const after = Date.parse(p.opened || p.checked || 0) > boundary, px = !after && await priceAt(symbol, false, boundary);
    total += px ? p.qty * px : p.cost;
  }
  for (const [symbol, p] of Object.entries(state.futures)) {
    const after = Date.parse(p.opened || p.checked || 0) > boundary, px = !after && await priceAt(symbol, true, boundary);
    total += equity(p, px || p.entry);
  }
  return total;
}
// Each position is checked up to the start of the last candle read (it may still be forming), so the next settle reads
// that candle again in full: before 12-24 checked was set to now, and the rest of a forming minute was never looked at.
// Re-reading it can't settle twice: a hit closes the position, funding counts only settlements after p.funded, and the
// best price is a max / min. p.mark is the last price read (the candle's close), for paper/golive.js.
async function settle(state) {
  const out = [], now = Date.now();
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  if (state.day?.date !== today) state.day = {date: today, total: await dayOpen(state, Date.parse(today + 'T00:00:00+08:00'))};
  for (const [symbol, p] of Object.entries(state.positions)) {
    if (!p.stop || !p.checked) continue;
    const from = Date.parse(p.checked);
    const candles = (await bitget(`/api/v2/spot/market/candles?symbol=${symbol}&granularity=${now - from > 1000 * 60000 ? '15min' : '1min'}&startTime=${from}&endTime=${now}&limit=1000`)).sort((a, b) => a[0] - b[0]);
    if (candles.length) Object.assign(p, {checked: new Date(+candles.at(-1)[0]).toISOString(), mark: +candles.at(-1)[4], markAt: new Date(now).toISOString()});
    for (const k of candles) {
      const [open, high, low] = [+k[1], +k[2], +k[3]];
      const hit = low <= p.stop ? ['stop', stopFill(symbol, true, p.stop, open), '止损'] : p.take && high >= p.take ? ['take', p.take, '止盈'] : null;
      if (!hit) continue;
      const level = hit[0] === 'stop' ? p.stop : p.take;
      const r = sellSpot(state, symbol, 1, hit[1], {trigger: hit[0], reason: `${utc8(+k[0])} 触发${hit[2]} ${level}${hit[1] !== level ? `，含滑点成交 ${hit[1]}` : ''}`});
      out.push(`${symbol} spot ${hit[0] === 'stop' ? 'stop-loss' : 'take-profit'} hit at ${level}${hit[1] !== level ? `, filled ${hit[1]} with slippage` : ''} (${utc8(+k[0])}), pnl ${r.pnl.toFixed(2)} USDT`);
      break;
    }
  }
  let btcExit = null; // [side, how] when BTC's futures position closed in this settle (M10)
  for (const [symbol, p] of Object.entries(state.futures)) {
    const from = Date.parse(p.checked);
    // The initial stop and the best price since entry, for M16; positions opened before 12-24 start tracking now.
    if (p.stop0 == null && dir(p) * (p.entry - p.stop) > 0) p.stop0 = p.stop;
    p.best ??= p.entry;
    const [rates, candles] = await Promise.all([
      bitget(`/api/v2/mix/market/history-fund-rate?symbol=${symbol}&productType=USDT-FUTURES&pageSize=50`),
      bitget(`/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=${now - from > 1000 * 60000 ? '15m' : '1m'}&startTime=${from}&endTime=${now}&limit=1000`)]);
    const funded = Date.parse(p.funded || p.checked);
    const due = rates.filter(r => +r.fundingTime > funded && +r.fundingTime <= now).sort((a, b) => a.fundingTime - b.fundingTime);
    let price = p.entry;
    const fund = until => {
      while (due.length && +due[0].fundingTime <= until) {
        const r = due.shift(), paid = dir(p) * +r.fundingRate * p.qty * price;
        p.margin -= paid; p.funding = (p.funding || 0) + paid;
        out.push(`${symbol} funding ${(+r.fundingRate * 100).toFixed(4)}% → ${paid >= 0 ? 'paid' : 'received'} ${Math.abs(paid).toFixed(4)} USDT`);
      }
    };
    candles.sort((a, b) => a[0] - b[0]);
    if (candles.length) Object.assign(p, {checked: new Date(+candles.at(-1)[0]).toISOString(), mark: +candles.at(-1)[4], markAt: new Date(now).toISOString()});
    for (const k of candles) {
      fund(+k[0]);
      const [open, high, low] = [+k[1], +k[2], +k[3]], liq = liqPrice(p), long = p.side === 'long';
      const hit = level => long ? low <= level : high >= level, nearer = (a, b) => long ? Math.max(a, b) : Math.min(a, b);
      const at = utc8(+k[0]);
      if (hit(nearer(p.stop, liq))) {
        if (nearer(p.stop, liq) === p.stop) {
          const fill = stopFill(symbol, long, p.stop, open);
          const r = closeFutures(state, symbol, 1, fill, {trigger: 'stop', reason: `${at} 触发止损 ${p.stop}，含滑点成交 ${fill}`});
          out.push(`${symbol} ${p.side} stop-loss hit at ${p.stop}, filled ${fill} with slippage (${at}), pnl ${r.pnl.toFixed(2)} USDT`);
          if (symbol === 'BTCUSDT') btcExit = [p.side, `${at} 止损`];
        } else {
          if (symbol === 'BTCUSDT') btcExit = [p.side, `${at} 强平`];
          delete state.futures[symbol];
          logLater(state, {action: 'liquidated', symbol, side: p.side, leverage: p.leverage, price: liq, qty: p.qty, usdt: 0, pnl: -p.cost, reason: `${at} 价格触及强平价 ${liq.toPrecision(6)}，保证金全部亏损`});
          out.push(`${symbol} ${p.side} LIQUIDATED at ${liq.toPrecision(6)} (${at}), lost ${p.cost.toFixed(2)} USDT`);
        }
        break;
      }
      if (long ? high >= p.take : low <= p.take) {
        const r = closeFutures(state, symbol, 1, p.take, {trigger: 'take', reason: `${at} 触发止盈 ${p.take}`});
        out.push(`${symbol} ${p.side} take-profit hit at ${p.take} (${at}), pnl ${r.pnl.toFixed(2)} USDT`);
        if (symbol === 'BTCUSDT') btcExit = [p.side, `${at} 止盈`];
        break;
      }
      p.best = long ? Math.max(p.best, high) : Math.min(p.best, low);
      price = +k[4];
    }
    if (state.futures[symbol]) {
      fund(now);
      p.funded = new Date(now).toISOString();
      const line = await lockProfit(state, symbol);
      if (line) out.push(line);
    }
  }
  if (btcExit) out.push(...await sameSideExit(state, ...btcExit));
  return out;
}

function value(state, tk, ftk = {}) {
  const positions = Object.entries(state.positions).map(([sym, p]) => {
    const price = +(tk[sym]?.bidPr || tk[sym]?.lastPr || 0);
    return {symbol: sym, qty: p.qty, cost: p.cost, price, value: p.qty * price, pnlPct: p.cost ? (p.qty * price / p.cost - 1) * 100 : 0, stop: p.stop, take: p.take};
  });
  const futures = Object.entries(state.futures || {}).map(([sym, p]) => {
    const price = +(ftk[sym]?.lastPr || p.entry), value = equity(p, price);
    return {symbol: sym, side: p.side, leverage: p.leverage, qty: p.qty, entry: p.entry, price, margin: p.margin, cost: p.cost,
      stop: p.stop, take: p.take, liq: liqPrice(p), funding: p.funding || 0, value, pnlPct: (value / p.cost - 1) * 100};
  });
  const sum = a => a.reduce((t, p) => t + p.value, 0);
  return {cash: state.cash, positions, futures, total: state.cash + sum(positions) + sum(futures)};
}

module.exports = {STATE_DIR: DIR, MODES, MODE, DAILY_TARGET, ORDERS_ONLY, LESSONS, RULE_VERSION, GOLD, START_CASH, FEE, MIN_VOLUME, MAX_WEIGHT, MAX_TRADES_PER_RUN, FUT_FEE, MIN_FUT_VOLUME, MAX_LEVERAGE, MAX_FUT_MARGIN,
  RISK_PER_TRADE, LOSS_STREAK, MIN_REWARD_RISK, FILL_REWARD_RISK, LONG_COINS, ATR_STOP, GOLD_ATR_STOP, GOLD_RISK, GOLD_MAX_LEVERAGE, COOLDOWN_HOURS, DAILY_LOSS_STOP, DAILY_RISK, SIDE_RISK, BOUNCE_NO_SHORT, BREAKDOWN_SHORT,
  VOLUME_X, LOUD_RISK, FAR_ATR, ORDER_NEAR_ATR, M10_ATR, LOCK_R, TRAIL_ATR, RULES_FROZEN_UNTIL, REJECT_STOP_ATR, GOLD_PAUSED, MAX_ORDERS, ORDER_HOURS, orderTrigger, orderWhen, utc8, slip, stopFill,
  loadState, saveState, readLog, appendLog, bitget, tickers, futuresTickers, recentChanges, hourlyAtr, atrStop, recentLoss, btcTrend, record, lossStreak, riskBudget, riskToday, dayStart, btcAt,
  liqPrice, openRisk, sellSpot, closeFutures, sameSideExit, settle, value};
