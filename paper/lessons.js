// The daily review (paper/daily-review.md): once a day an AI reads the last day's decisions and rewrites
// lessons.md, which market.js shows to the trader every run.
//   node paper/lessons.js due        → exit 0 if the last review was ≥24h ago (or never), else 1
//   node paper/lessons.js            → current lessons, the overall record, and every decision of the last 48h in full
//   node paper/lessons.js save "md"  → replaces lessons.md (markdown bullets, ≤3000 characters)
//   node paper/lessons.js suggest "md" → adds to rule-suggestions.md: lessons that held for days and a tool could check, as
//                                       hard-rule proposals (≤1500 characters). The rules are frozen until RULES_FROZEN_UNTIL
//                                       (lib.js), so these queue up, dated, for the checkpoint instead of asking the owner now
//   node paper/lessons.js bug "md"     → a hard rule that failed to fire: the one thing the owner is asked to act on now
// Why the freeze: a suggestion every few days meant the owner kept approving changes and RULE_VERSION kept moving, so no
// rule set ever ran long enough for paper/golive.js to judge it. The queue is kept as rule-suggestions.json and rendered
// to rule-suggestions.md (first line still the <!-- suggested … --> stamp).
const fs = require('fs');
const path = require('path');
const lib = require('./lib'), {LESSONS, readLog, record} = lib;

const DAY = 864e5;
const read = () => fs.existsSync(LESSONS) ? fs.readFileSync(LESSONS, 'utf8') : '';
const reviewed = () => Date.parse((read().match(/^<!-- reviewed (\S+) -->/) || [])[1] || 0) || 0;
const [cmd, text] = process.argv.slice(2);

if (cmd === 'due') process.exit(Date.now() - reviewed() >= DAY ? 0 : 1);
if (cmd === 'suggest' || cmd === 'bug') {
  if (!text || text.length > 1500) { console.error(`REJECTED: 需要 1 到 1500 个字符的${cmd === 'bug' ? '问题描述' : '规则建议'}`); process.exit(1); }
  // lib.js exports the freeze date from rule version 2026-12-24.1; the fallback keeps this working before that lands.
  const frozen = lib.RULES_FROZEN_UNTIL || '2027-01-21', now = new Date(), today = new Date(+now + 8 * 36e5).toISOString().slice(0, 10);
  const dir = path.dirname(LESSONS), json = path.join(dir, 'rule-suggestions.json');
  const mdFile = path.join(dir, 'rule-suggestions.md'), v = lib.RULE_VERSION;
  const q = fs.existsSync(json) ? JSON.parse(fs.readFileSync(json, 'utf8')) : {queue: [], bugs: []};
  // First run after the switch: the old replace-style file becomes the queue's first entry, so nothing pending is lost.
  if (!fs.existsSync(json) && fs.existsSync(mdFile)) {
    const old = fs.readFileSync(mdFile, 'utf8'), at = (old.match(/^<!-- suggested (\S+) -->/) || [])[1], body = old.replace(/^<!--.*-->\n/, '').trim();
    if (body && !/^暂时没有/.test(body)) q.queue.push({date: new Date(Date.parse(at) + 8 * 36e5 || +new Date()).toISOString().slice(0, 10), text: body, rule_version: v});
  }
  // One entry per bullet, so the same rule suggested on several days is kept once (with the first date) and the
  // checkpoint reads a list, not a pile of overlapping paragraphs. 暂时没有 adds nothing.
  const bullets = text.trim().split(/\n(?=\s*[-*] )/).map(b => b.trim()).filter(b => b && !/^[-*]?\s*暂时没有/.test(b));
  const key = b => b.replace(/^[-*]\s*/, '').replace(/[\s，。；：、,.;:（）()“”"]/g, '').slice(0, 60);
  // Everything is tagged with the rule version and only this version's entries are shown: the checkpoint's decision ships
  // as a new version, which clears the page (bugs too, the fix being a new version); older ones stay in the .json.
  const store = cmd === 'bug' ? q.bugs : q.queue, mine = a => a.filter(x => x.rule_version === v);
  let added = 0;
  for (const b of bullets) if (!mine(store).some(x => key(x.text) === key(b))) { store.push({date: today, text: b.replace(/^(?![-*] )/, '- '), rule_version: v}); added++; }
  const bugs = mine(q.bugs), queue = mine(q.queue), archived = q.queue.length - queue.length;
  fs.writeFileSync(json, JSON.stringify(q, null, 2) + '\n');
  const days = [...new Set(queue.map(x => x.date))];
  const md = [`<!-- suggested ${now.toISOString()} -->`,
    ...bugs.length ? ['**要现在处理：代码规则该挡没挡（程序问题，不是新规则）**', ...bugs.map(x => `${x.text}（${x.date}）`), ''] : [],
    today < frozen ? `规则冻结到 ${frozen}，以下建议到时一起评估，现在不用处理。` : `规则冻结已在 ${frozen} 结束：以下建议请和 golive.json 的结果一起评估。`,
    ...queue.length ? days.flatMap(d => ['', `**${d}**`, ...queue.filter(x => x.date === d).map(x => x.text)]) : ['', '暂时没有'],
    ...archived ? ['', `（以前规则版本的 ${archived} 条建议存档在 rule-suggestions.json）`] : []];
  fs.writeFileSync(mdFile, md.join('\n') + '\n');
  return console.log(cmd === 'bug' ? `OK bug flagged for the owner (${added} new)` : `OK ${added} suggestion(s) queued for the ${frozen} checkpoint (${queue.length} in the queue)`);
}
if (cmd === 'save') {
  if (!text || text.length > 3000) { console.error('REJECTED: 需要 1 到 3000 个字符的教训'); process.exit(1); }
  fs.writeFileSync(LESSONS, `<!-- reviewed ${new Date().toISOString()} -->\n${text.trim()}\n`);
  return console.log('OK lessons saved');
}
const log = readLog(), rec = record(log), since = Date.now() - 2 * DAY;
console.log(`== Current lessons\n${read().replace(/^<!--.*-->\n/, '') || '(none yet)'}`);
console.log(`== Overall record: ${rec.exits.length} exits, ${rec.wins} wins, total ${rec.total.toFixed(2)} USDT, average win ${rec.avgWin.toFixed(2)}, average loss ${rec.avgLoss.toFixed(2)}, losing streak ${rec.streak}`);
console.log('\n== Every decision of the last 48h (UTC times as logged, which `mistakes.js repeat` takes)');
log.filter(e => Date.parse(e.time) >= since && e.action !== 'gold').forEach(e => console.log(`${e.time} ${e.action}${e.trigger ? '(' + e.trigger + ')' : ''} ${e.symbol || ''}${e.side ? ' ' + e.side : ''}${e.leverage ? ' ' + e.leverage + 'x' : ''}${e.price ? ' @' + e.price : ''}${e.level ? ` when an hourly close is ${e.when} ${e.level}` : ''}${e.stop ? ' stop ' + e.stop + ' take ' + e.take : ''}${e.pnl != null ? ' pnl ' + e.pnl.toFixed(2) : ''}\n   ${e.reason}`));
