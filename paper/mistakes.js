// The mistake ledger (错题本), mistakes.json next to lessons.md: every mistake that has cost money, kept for good.
// lessons.md is rewritten every day from the last 48 hours, so a lesson whose evidence had scrolled out got dropped and the
// mistake came back (12-01~07 "no breakdowns inside a range" → dropped 12-08 → 12-10~12 four losses on exactly that). The
// ledger is append-only: entries are added, never deleted; one the data no longer supports is only marked for the owner.
// market.js shows it to the trader and the reviewer every run; repeats are recorded with the trade and shown on paper.html.
// A new wallet starts from paper/mistakes-seed.json (the mistakes up to 12-23, from the whole log).
//   node paper/mistakes.js                          → the ledger in full, with repeats (this week = since Monday 00:00 UTC+8)
//   node paper/mistakes.js brief                    → one line per active entry (market.js)
//   node paper/mistakes.js add "标题" "错在哪" "正确做法" "证据（日期、币、盈亏）"   → a new entry, checked by the reviewer
//   node paper/mistakes.js evidence ID "text"       → adds evidence to an entry
//   node paper/mistakes.js repeat ID TRADE_TIME "what happened"   → records a repeat; TRADE_TIME = the log time (UTC ISO)
//                                                     of the entry or exit that repeated it; recorded once per trade
//   node paper/mistakes.js retire ID "evidence"     → asks the owner to retire it; it stays in force until they agree
//   node paper/mistakes.js scan                     → code checks over the log (no AI), recording repeats by:'code':
//                                                     M08 same-day re-entry, M10 alt left open after BTC's exit, M16 0.8R given back
const fs = require('fs');
const path = require('path');
const {LESSONS, GOLD, readLog, bitget} = require('./lib');

const FILE = path.join(path.dirname(LESSONS), 'mistakes.json');
const fail = msg => { console.error('REJECTED: ' + msg); process.exit(1); };
// Only a wallet that never had a ledger starts from the seed. The ledger came with rule version 2026-12-22.1 and run.sh
// writes it (scan) before the trader's first line, so a log with lines from that version on means mistakes.json existed:
// if it is missing now (a bad checkout or merge of the paper branch), starting over from the seed would silently drop
// every repeat recorded since, so this stops instead. MISTAKES_SEED=1 starts from the seed anyway (the owner's call).
const LEDGER_SINCE = '2026-12-22.1';
const load = () => {
  if (fs.existsSync(FILE)) return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const had = readLog().find(e => e.rule_version && e.rule_version >= LEDGER_SINCE);
  if (had && process.env.MISTAKES_SEED !== '1') {
    console.error(`错题本 ${FILE} 不见了，但日志从 ${had.time}（规则 ${had.rule_version}）起就应该有它：不从种子重建，免得丢掉已记的重犯。从 paper 分支恢复 mistakes.json，或确认要重来时设 MISTAKES_SEED=1`);
    process.exit(2);
  }
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'mistakes-seed.json'), 'utf8'));
};
const save = l => { l.updated = new Date().toISOString(); fs.writeFileSync(FILE, JSON.stringify(l, null, 2) + '\n'); };
const DAY = 864e5, utc8day = ms => new Date(ms + 8 * 36e5).toISOString().slice(0, 10);
// Monday 00:00 UTC+8 of this week, as paper.html's 每周成绩.
const weekStart = (now = Date.now()) => {
  const d = new Date(utc8day(now) + 'T00:00:00Z'), monday = new Date(d - (d.getUTCDay() + 6) % 7 * DAY).toISOString().slice(0, 10);
  return Date.parse(monday + 'T00:00:00+08:00');
};
const find = (l, id) => l.items.find(m => m.id === id) || fail(`没有 ${id}，现有：${l.items.map(m => m.id).join(' ')}`);
const repeatsSince = (m, since) => m.repeats.filter(r => Date.parse(r.trade) >= since).length;

const [cmd, ...args] = process.argv.slice(2);
const l = load();

if (!cmd || cmd === 'brief') {
  const week = weekStart();
  if (!cmd) console.log(`== 错题本（${l.items.length} 条，只加不删；本周从 ${utc8day(week)} 周一算起）`);
  for (const m of l.items) {
    if (m.status === '作废') continue;
    const tag = `${m.guard.startsWith('代码：') ? '代码已挡' : '靠判断'}${m.status === '建议作废' ? '，复盘建议作废，等主人决定' : ''}，本周重犯 ${repeatsSince(m, week)} 次，累计 ${m.repeats.length}`;
    if (cmd === 'brief') { console.log(`${m.id} ${m.title} → ${m.right}（${tag}）`); continue; }
    console.log(`\n${m.id} ${m.title}（${tag}）\n  错在哪：${m.wrong}\n  正确做法：${m.right}\n  怎么防：${m.guard}\n  证据：${m.evidence.join('；')}`);
    m.repeats.forEach(r => console.log(`  重犯 ${r.trade.slice(5, 16)}（${r.by === 'code' ? '代码查出' : 'AI 复盘'}）：${r.note}`));
  }
  return;
}
if (cmd === 'add') {
  const [title, wrong, right, evidence] = args;
  if (!title || !wrong || !right || !evidence) fail('用法: add "标题" "错在哪" "正确做法" "证据（日期、币、盈亏）"');
  if (/\d/.test(evidence) === false) fail('证据要有具体的日期和盈亏');
  const id = 'M' + String(Math.max(0, ...l.items.map(m => +m.id.slice(1))) + 1).padStart(2, '0');
  l.items.push({id, title, wrong, right, guard: '审核和交易时对照检查（还不是代码规则）', evidence: [evidence], added: new Date().toISOString(), status: '生效', repeats: []});
  save(l);
  return console.log(`OK added ${id}`);
}
if (cmd === 'evidence') {
  const [id, text] = args, m = find(l, id);
  if (!text) fail('用法: evidence ID "text"');
  m.evidence.push(text);
  save(l);
  return console.log(`OK evidence added to ${id}`);
}
if (cmd === 'repeat') {
  const [id, trade, note] = args, m = find(l, id);
  if (!note || !Date.parse(trade)) fail('用法: repeat ID TRADE_TIME "what happened"（TRADE_TIME 是那笔开仓或平仓在日志里的时间，UTC ISO）');
  const t = new Date(trade).toISOString();
  if (m.repeats.some(r => r.trade === t)) return console.log(`${id} 这笔（${t}）已经记过了`);
  m.repeats.push({trade: t, note, by: 'ai', at: new Date().toISOString()});
  save(l);
  return console.log(`OK repeat recorded for ${id}`);
}
if (cmd === 'retire') {
  const [id, text] = args, m = find(l, id);
  if (!text) fail('用法: retire ID "evidence"');
  Object.assign(m, {status: '建议作废', retireAsk: text});
  save(l);
  return console.log(`OK ${id} marked for the owner to decide; it stays in force until then`);
}
if (cmd === 'scan') return scan();
fail('用法: (none) | brief | add | evidence | repeat | retire | scan');

async function scan() {
  // Code checks over the log, each for the entries with that `scan` key, counting only trades after the entry was added.
  // A ledger made before a check existed gets its key from the seed, when the entry there has the same id and title.
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'mistakes-seed.json'), 'utf8')).items, was = JSON.stringify(l);
  for (const m of l.items) {
    const s = !m.scan && seed.find(x => x.id === m.id && x.title === m.title && x.scan);
    if (s) Object.assign(m, {scan: s.scan, guard: s.guard});
  }
  const log = readLog(), entries = ['buy', 'long', 'short'], exits = ['sell', 'close', 'liquidated'], fut = ['long', 'short'];
  const sideOf = e => e.action === 'buy' || e.action === 'sell' ? 'long' : e.side || e.action;
  const at = e => Date.parse(e.time), active = key => l.items.filter(m => m.scan === key && m.status !== '作废');
  const note = (m, trade, text) => { if (m.repeats.some(r => r.trade === trade)) return 0; m.repeats.push({trade, note: text, by: 'code', at: new Date().toISOString()}); return 1; };
  // A futures position: its entry line and its closes, up to the next entry on the same coin and side.
  const closesOf = e => {
    const next = log.find(x => x.action === e.action && x.symbol === e.symbol && x.time > e.time);
    return log.filter(x => exits.includes(x.action) && x.symbol === e.symbol && x.side === e.action && x.time > e.time && (!next || x.time < next.time));
  };
  let n = 0;
  // M08 same-day-reentry: an entry on a coin and side that already had a losing exit earlier the same UTC+8 day.
  for (const m of active('same-day-reentry')) {
    for (const e of log) {
      if (!entries.includes(e.action) || at(e) < Date.parse(m.added)) continue;
      const lost = log.find(x => exits.includes(x.action) && x.symbol === e.symbol && sideOf(x) === sideOf(e) && x.pnl <= 0
        && x.time < e.time && utc8day(at(x)) === utc8day(at(e)));
      if (lost) n += note(m, e.time, `${e.symbol} ${sideOf(e)} 在 ${lost.time.slice(11, 16)} UTC 亏 ${lost.pnl.toFixed(2)} 出场后，同一天又开了同方向`);
    }
  }
  // M10 btc-exit-alt: a BTC futures exit while an alt futures position on the same side stayed open and later closed at a
  // loss, with no stop tightening logged on it after BTC's exit. Closing it within the hour (the same or next run) is doing
  // it right even at a small loss, so that isn't counted. Recorded on the alt's last close.
  for (const m of active('btc-exit-alt')) {
    for (const b of log.filter(x => x.symbol === 'BTCUSDT' && exits.includes(x.action) && fut.includes(x.side) && at(x) >= Date.parse(m.added))) {
      for (const e of log.filter(x => x.action === b.side && !['BTCUSDT', GOLD].includes(x.symbol) && x.time < b.time)) {
        const closes = closesOf(e), later = closes.filter(x => x.time > b.time);
        // Fully closed before BTC's exit (a partial close leaves the rest open, so only the whole quantity counts).
        if (!later.length || closes.filter(x => x.time <= b.time).reduce((t, x) => t + x.qty, 0) >= e.qty * 0.999) continue;
        const last = later.at(-1), pnl = later.reduce((t, x) => t + (x.pnl || 0), 0);
        if (pnl >= 0 || at(later[0]) - at(b) <= 36e5) continue;
        // The stop in force at BTC's exit, then whether any later move brought it closer to the price.
        const moves = log.filter(x => x.action === 'stops' && x.symbol === e.symbol && x.time > e.time && x.time < last.time);
        const short = e.action === 'short', before = [e, ...moves.filter(x => x.time <= b.time)].at(-1).stop;
        if (moves.some(x => x.time > b.time && (short ? x.stop < before : x.stop > before))) continue;
        n += note(m, last.time, `BTC ${b.side === 'short' ? '空' : '多'}单 ${b.time.slice(5, 16)} UTC 出场（${b.pnl.toFixed(2)}）后，${e.symbol} 同向${short ? '空' : '多'}单还拿着、止损没收紧，${last.time.slice(5, 16)} UTC 平仓共亏 ${pnl.toFixed(2)}`);
      }
    }
  }
  // M16 giveback: a futures position closed at a loss although price had gone ≥0.8R its way (R = entry to the stop at
  // entry), from Bitget's hourly perpetual candles (lib.js bitget; replay.js's candle helper isn't exported). Only whole
  // hours between the fill and the exit count, so a wick from before the fill or after the stop never does: this can miss
  // a case but not invent one. Checked exits are kept in m.checked, so each costs one request once; if Bitget can't be
  // reached it is tried again on the next scan.
  for (const m of active('giveback')) {
    m.checked ||= [];
    for (const e of log.filter(x => fut.includes(x.action) && x.stop && x.symbol !== GOLD)) {
      const closes = closesOf(e), last = closes.at(-1), pnl = closes.reduce((t, x) => t + (x.pnl || 0), 0);
      if (!last || pnl >= 0 || at(last) < Date.parse(m.added) || m.checked.includes(last.time)) continue;
      const H = 36e5, from = at(e) % H < 3e5 ? at(e) - at(e) % H : at(e) - at(e) % H + H, to = at(last);
      let k;
      try {
        k = (await bitget(`/api/v2/mix/market/history-candles?symbol=${e.symbol}&productType=USDT-FUTURES&granularity=1H&endTime=${to}&limit=200`))
          .map(x => x.map(Number)).filter(x => x[0] >= from && x[0] + H <= to);
      } catch (err) { console.error(`mistakes scan: ${e.symbol} 的小时K线没拿到（${err.message}），下次再查`); continue; }
      m.checked.push(last.time);
      if (!k.length) continue;
      const short = e.action === 'short', best = short ? Math.min(...k.map(x => x[3])) : Math.max(...k.map(x => x[2]));
      const went = (short ? e.price - best : best - e.price) / Math.abs(e.price - e.stop);
      if (went < 0.8) continue;
      const moves = log.filter(x => x.action === 'stops' && x.symbol === e.symbol && x.time > e.time && x.time < last.time).length;
      n += note(m, last.time, `${e.symbol} ${short ? '空' : '多'}单 ${e.price} 进场、止损 ${e.stop}，最多走到 ${best}（${went.toFixed(2)}R），${last.time.slice(5, 16)} UTC 平仓反亏 ${pnl.toFixed(2)}${moves ? `（止损动过 ${moves} 次，没收到能保住浮盈的位置）` : '（止损一次没动）'}`);
    }
  }
  if (JSON.stringify(l) !== was || !fs.existsSync(FILE)) save(l);
  console.log(`mistakes scan: ${n} new repeat(s)`);
}
