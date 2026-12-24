// paper/golive.js on synthetic logs (no network): node --test paper/test/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {RULE_VERSION, RULES_FROZEN_UNTIL} = require('../lib');

const GOLIVE = path.join(__dirname, '..', 'golive.js');
const run = (dir, at) => {
  const r = spawnSync(process.execPath, ['-e', `Date.now = () => ${Date.parse(at)}; require(${JSON.stringify(GOLIVE)})`],
    {env: {...process.env, STATE_DIR: dir}, encoding: 'utf8'});
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(fs.readFileSync(path.join(dir, 'golive.json'), 'utf8'));
};
// A wallet whose window opens 30 days before `end`, with an hourly hold line and n winning trades, each closed in two halves.
function wallet({n = 32, end, state = {}, extra = []}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-golive-')), t0 = Date.parse(end) - 30 * 864e5, lines = [];
  const at = ms => new Date(ms).toISOString();
  for (let t = t0; t < Date.parse(end); t += 36e5) lines.push({time: at(t), action: 'hold', rule_version: RULE_VERSION});
  for (let i = 0; i < n; i++) {
    const t = t0 + i * 20 * 36e5 + 1000, pnl = i % 3 ? 10 : -4;
    lines.push({time: at(t), action: 'order', rule_version: RULE_VERSION},
      {time: at(t + 1000), action: 'short', trigger: 'order', symbol: 'SOLUSDT', qty: 2, price: 100, stop: 104, rule_version: RULE_VERSION},
      {time: at(t + 2000), action: 'close', symbol: 'SOLUSDT', side: 'short', qty: 1, pnl: pnl / 2, rule_version: RULE_VERSION},
      {time: at(t + 3000), action: 'close', symbol: 'SOLUSDT', side: 'short', qty: 1, pnl: pnl / 2, rule_version: RULE_VERSION});
  }
  lines.push(...extra);
  lines.sort((a, b) => a.time.localeCompare(b.time));
  fs.writeFileSync(path.join(dir, 'log.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({cash: 1000, start: 1000, positions: {}, futures: {}, orders: [], ...state}));
  return dir;
}
const freeze = Date.parse(RULES_FROZEN_UNTIL + 'T00:00:00+08:00');
const before = new Date(freeze - 36e5).toISOString(), after = new Date(freeze + 36e5).toISOString();
const val = (g, key) => g.checks.find(c => c.key === key);

test('a position closed in two parts is one trade', () => {
  const g = run(wallet({n: 32, end: before}), before);
  assert.strictEqual(val(g, 'trades').value, 32);
});

test('never pass before the freeze ends, however good the record', () => {
  const g = run(wallet({n: 32, end: before}), before);
  assert.strictEqual(g.status, 'on_track');
  assert.ok(!g.decided_at);
});

test('decided once at the end of the freeze and kept', () => {
  const dir = wallet({n: 32, end: after});
  const g = run(dir, after);
  assert.strictEqual(g.status, 'pass');
  assert.strictEqual(g.decided_at, after);
  // A month later with a big loss logged: the verdict stays.
  fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({time: after, action: 'close', symbol: 'BTCUSDT', side: 'long', qty: 1, pnl: -500, rule_version: RULE_VERSION}) + '\n');
  const later = new Date(freeze + 30 * 864e5).toISOString(), g2 = run(dir, later);
  assert.strictEqual(g2.status, 'pass');
  assert.strictEqual(g2.decided_at, after);
  assert.strictEqual(g2.checked_at, later);
});

test('an open position marked at its stop counts in drawdown and the net result', () => {
  const opened = new Date(Date.parse(after) - 36e5).toISOString();
  const g = run(wallet({n: 32, end: after, extra: [{time: opened, action: 'long', symbol: 'BTCUSDT', qty: 0.05, price: 47500, stop: 36000, rule_version: RULE_VERSION}],
    state: {futures: {BTCUSDT: {side: 'long', qty: 0.05, entry: 47500, margin: 550, cost: 551, leverage: 4, stop: 36000, take: 49000, opened}}}}), after);
  assert.strictEqual(g.status, 'fail');
  assert.strictEqual(g.open_marks[0].at, 'stop');
  assert.ok(!val(g, 'net').ok && !val(g, 'max_dd').ok);
});

test('a position opened under an older rule version is left out', () => {
  const t = new Date(Date.parse(before) - 29 * 864e5).toISOString(), t1 = new Date(Date.parse(t) - 864e5).toISOString();
  const g = run(wallet({n: 32, end: before, extra: [
    {time: t1, action: 'long', symbol: 'ETHUSDT', qty: 1, price: 1500, rule_version: 'old'},
    {time: t, action: 'close', symbol: 'ETHUSDT', side: 'long', qty: 1, pnl: 999, rule_version: RULE_VERSION}]}), before);
  assert.strictEqual(val(g, 'trades').value, 32);
  assert.ok(val(g, 'net').value < 999);
});
