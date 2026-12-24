// Settlement tests against a mocked Bitget (no network): node --test paper/test/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-settle-'));
process.env.STATE_DIR = DIR;
const lib = require('../lib');
const STATE = path.join(DIR, 'state.json'), LOG = path.join(DIR, 'log.jsonl');
const MIN = 60000, DAY0 = () => Date.parse(new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10) + 'T00:00:00+08:00');

// handler(url) → data array; throws to simulate a failed request.
let handler = () => [];
global.fetch = async url => {
  const data = await handler(String(url), new URL(String(url)).searchParams);
  return {json: async () => ({code: '00000', requestTime: Date.now(), data})};
};
const reset = state => {
  fs.rmSync(LOG, {force: true});
  fs.writeFileSync(STATE, JSON.stringify({cash: 1000, start: 1000, positions: {}, futures: {}, orders: [], ...state}));
};
const short = (entry, stop, take, at) => ({side: 'short', qty: 1, entry, margin: entry / 5, cost: entry / 5 * 1.0006, leverage: 5,
  stop, take, stop0: stop, best: entry, funding: 0, opened: new Date(at).toISOString(), checked: new Date(at).toISOString()});
const k = (t, o, h, l, c) => [t, o, h, l, c, 1, 1].map(String);
const closes = () => lib.readLog().filter(e => e.pnl != null);
const today = () => new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10);

test('a settle that fails after a close logs nothing; the retry logs the close once', async () => {
  const now = Date.now();
  reset({day: {date: today(), total: 1000}, futures: {ETHUSDT: short(1500, 1530, 1440, now - 30 * MIN), SOLUSDT: short(100, 104, 94, now - 30 * MIN)}});
  let failSol = true;
  handler = url => {
    if (url.includes('SOLUSDT') && failSol) throw new Error('timeout');
    if (!url.includes('candles')) return [];
    return url.includes('ETHUSDT') ? [k(now - 20 * MIN, 1510, 1535, 1505, 1530)] : [k(now - 20 * MIN, 100, 101, 99, 100)];
  };
  for (const attempt of [1, 2]) {
    if (attempt === 2) failSol = false;
    const s = lib.loadState();
    try { await lib.settle(s); lib.saveState(s); } catch {}
  }
  assert.strictEqual(closes().length, 1);
  assert.ok(!lib.loadState().futures.ETHUSDT);
});

test('closeFutures then saveState (trade.js) logs once, after the state is saved', () => {
  reset({futures: {ETHUSDT: short(1500, 1530, 1440, Date.now() - MIN)}});
  const s = lib.loadState();
  lib.closeFutures(s, 'ETHUSDT', 1, 1490, {reason: 'test'});
  assert.strictEqual(closes().length, 0, 'not logged before the save');
  lib.saveState(s);
  lib.saveState(s);
  assert.strictEqual(closes().length, 1);
  assert.ok(!JSON.parse(fs.readFileSync(STATE, 'utf8')).pendingLog);
});

test('a crash between state.json and the log is repaired once by loadState', () => {
  reset({});
  const line = JSON.stringify({time: new Date().toISOString(), action: 'close', symbol: 'ETHUSDT', side: 'short', qty: 1, pnl: -5, rule_version: lib.RULE_VERSION});
  fs.writeFileSync(STATE, JSON.stringify({cash: 995, start: 1000, positions: {}, futures: {}, orders: [], pendingLog: [line]}));
  lib.loadState();
  lib.loadState();
  assert.strictEqual(closes().length, 1);
  // Appended already (crash after the append, before the second state write): not appended again.
  fs.writeFileSync(STATE, JSON.stringify({cash: 995, start: 1000, positions: {}, futures: {}, orders: [], pendingLog: [line]}));
  lib.loadState();
  assert.strictEqual(closes().length, 1);
});

test('the day starts at the value before a stop hit after midnight (UTC+8)', async () => {
  const b = DAY0(), now = Date.now();
  if (now - b < 3 * MIN) return; // too close to midnight for the fixture
  // A short opened yesterday, last checked 5 minutes before midnight; 1490 at midnight, stopped out at 1530 after it.
  reset({day: {date: '2000-01-01', total: 1}, futures: {ETHUSDT: short(1500, 1530, 1440, b - 60 * MIN)}});
  const s0 = lib.loadState();
  s0.futures.ETHUSDT.checked = new Date(b - 5 * MIN).toISOString();
  lib.saveState(s0);
  handler = (url, q) => {
    if (!url.includes('candles')) return [];
    if (+q.get('startTime') === b) return [k(b, 1490, 1491, 1489, 1490)];
    return [k(b - 5 * MIN, 1495, 1496, 1494, 1495), k(b, 1490, 1491, 1489, 1490), k(b + MIN, 1500, 1535, 1499, 1530)];
  };
  const s = lib.loadState();
  const pre = 1000 + 300 + (1500 - 1490); // cash + margin + open profit at midnight
  await lib.settle(s);
  lib.saveState(s);
  assert.ok(!s.futures.ETHUSDT, 'stopped out');
  assert.ok(Math.abs(s.day.total - pre) < 1e-6, `day start ${s.day.total} should be ${pre}`);
  assert.strictEqual(s.day.date, today());
  assert.ok(s.cash < pre - 30, 'the loss is after the day start');
  // risk.js / market.js ask later with the post-loss value: still the pre-loss start.
  assert.strictEqual(lib.dayStart(s, s.cash).total, s.day.total);
});

test('the last (forming) candle is read again next settle, without settling or funding twice', async () => {
  const now = Date.now(), t0 = now - 10 * MIN, last = now - (now % MIN);
  reset({day: {date: today(), total: 1000}, futures: {ETHUSDT: short(1500, 1530, 1440, t0)}});
  const fundAt = now - 5 * MIN;
  let reads = [];
  handler = (url, q) => {
    if (url.includes('history-fund-rate')) return [{fundingTime: String(fundAt), fundingRate: '0.001'}];
    if (!url.includes('candles')) return [];
    reads.push(+q.get('startTime'));
    return [k(t0, 1500, 1501, 1499, 1500), k(last, 1500, 1501, 1499, 1500)];
  };
  let s = lib.loadState();
  await lib.settle(s); lib.saveState(s);
  assert.strictEqual(lib.loadState().futures.ETHUSDT.checked, new Date(last).toISOString(), 'checked = start of the last candle');
  const funding1 = lib.loadState().futures.ETHUSDT.funding;
  // The rest of that minute: the stop is hit in the candle read before.
  handler = (url, q) => {
    if (url.includes('history-fund-rate')) return [{fundingTime: String(fundAt), fundingRate: '0.001'}];
    if (!url.includes('candles')) return [];
    reads.push(+q.get('startTime'));
    return [k(last, 1500, 1540, 1499, 1535)];
  };
  s = lib.loadState();
  await lib.settle(s); lib.saveState(s);
  assert.strictEqual(reads.at(-1), last, 'started from the forming candle');
  assert.strictEqual(closes().length, 1, 'the stop in the re-read candle is caught once');
  assert.ok(Math.abs(funding1) > 0);
  // Settle again with the same data: nothing more.
  s = lib.loadState();
  await lib.settle(s); lib.saveState(s);
  assert.strictEqual(closes().length, 1);
});

test('funding is not applied twice when a candle is re-read', async () => {
  const now = Date.now(), t0 = now - 10 * MIN, last = now - (now % MIN);
  reset({day: {date: today(), total: 1000}, futures: {ETHUSDT: short(1500, 1600, 1400, t0)}});
  handler = url => url.includes('history-fund-rate') ? [{fundingTime: String(last + 1), fundingRate: '0.001'}]
    : url.includes('candles') ? [k(last, 1500, 1501, 1499, 1500)] : [];
  for (let i = 0; i < 3; i++) { const s = lib.loadState(); await lib.settle(s); lib.saveState(s); }
  const p = lib.loadState().futures.ETHUSDT;
  if (last + 1 <= Date.now()) assert.ok(Math.abs(Math.abs(p.funding) - 1.5) < 1e-9, `funding ${p.funding}`);
});
