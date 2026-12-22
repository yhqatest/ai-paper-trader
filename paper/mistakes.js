// The mistake ledger (错题本), mistakes.json next to lessons.md: every mistake that has cost money, kept for good.
// lessons.md is rewritten every day from the last 48 hours, so a lesson whose evidence had scrolled out got dropped and the
// mistake came back (12-01~07 "no breakdowns inside a range" → dropped 12-08 → 12-10~12 four losses on exactly that). The
// ledger is append-only: entries are added, never deleted; one the data no longer supports is only marked for the owner.
// market.js shows it to the trader and the reviewer every run; repeats are recorded with the trade and shown on paper.html.
// A new wallet starts from paper/mistakes-seed.json (the mistakes up to 12-22, from the whole log).
//   node paper/mistakes.js                          → the ledger in full, with repeats (this week = since Monday 00:00 UTC+8)
//   node paper/mistakes.js brief                    → one line per active entry (market.js)
//   node paper/mistakes.js add "标题" "错在哪" "正确做法" "证据（日期、币、盈亏）"   → a new entry, checked by the reviewer
//   node paper/mistakes.js evidence ID "text"       → adds evidence to an entry
//   node paper/mistakes.js repeat ID TRADE_TIME "what happened"   → records a repeat; TRADE_TIME = the log time (UTC ISO)
//                                                     of the entry or exit that repeated it; recorded once per trade
//   node paper/mistakes.js retire ID "evidence"     → asks the owner to retire it; it stays in force until they agree
//   node paper/mistakes.js scan                     → code checks over the log (no AI), recording repeats by:'code'
const fs = require('fs');
const path = require('path');
const {LESSONS, readLog} = require('./lib');

const FILE = path.join(path.dirname(LESSONS), 'mistakes.json');
const fail = msg => { console.error('REJECTED: ' + msg); process.exit(1); };
const load = () => JSON.parse(fs.readFileSync(fs.existsSync(FILE) ? FILE : path.join(__dirname, 'mistakes-seed.json'), 'utf8'));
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
if (cmd === 'scan') {
  // Code checks over the log. same-day-reentry: an entry on a coin and side that already had a losing exit
  // earlier the same UTC+8 day.
  const log = readLog(), entries = ['buy', 'long', 'short'], exits = ['sell', 'close', 'liquidated'];
  const sideOf = e => e.action === 'buy' || e.action === 'sell' ? 'long' : e.side || e.action;
  let n = 0;
  for (const m of l.items.filter(m => m.scan === 'same-day-reentry' && m.status !== '作废')) {
    const from = Date.parse(m.added);
    for (const e of log) {
      if (!entries.includes(e.action) || Date.parse(e.time) < from) continue;
      const lost = log.find(x => exits.includes(x.action) && x.symbol === e.symbol && sideOf(x) === sideOf(e) && x.pnl <= 0
        && x.time < e.time && utc8day(Date.parse(x.time)) === utc8day(Date.parse(e.time)));
      if (!lost || m.repeats.some(r => r.trade === e.time)) continue;
      m.repeats.push({trade: e.time, note: `${e.symbol} ${sideOf(e)} 在 ${lost.time.slice(11, 16)} UTC 亏 ${lost.pnl.toFixed(2)} 出场后，同一天又开了同方向`, by: 'code', at: new Date().toISOString()});
      n++;
    }
  }
  if (n || !fs.existsSync(FILE)) save(l);
  return console.log(`mistakes scan: ${n} new repeat(s)`);
}
fail('用法: (none) | brief | add | evidence | repeat | retire | scan');
