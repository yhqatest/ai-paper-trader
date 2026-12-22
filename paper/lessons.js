// The daily review (paper/daily-review.md): once a day an AI reads the last day's decisions and rewrites
// lessons.md, which market.js shows to the trader every run.
//   node paper/lessons.js due        → exit 0 if the last review was ≥24h ago (or never), else 1
//   node paper/lessons.js            → current lessons, the overall record, and every decision of the last 48h in full
//   node paper/lessons.js save "md"  → replaces lessons.md (markdown bullets, ≤3000 characters)
//   node paper/lessons.js suggest "md" → replaces rule-suggestions.md: lessons that held for days and a tool could check,
//                                       proposed to the owner as hard rules (≤1500 characters; nothing changes until they agree)
const fs = require('fs');
const path = require('path');
const {LESSONS, readLog, record} = require('./lib');

const DAY = 864e5;
const read = () => fs.existsSync(LESSONS) ? fs.readFileSync(LESSONS, 'utf8') : '';
const reviewed = () => Date.parse((read().match(/^<!-- reviewed (\S+) -->/) || [])[1] || 0) || 0;
const [cmd, text] = process.argv.slice(2);

if (cmd === 'due') process.exit(Date.now() - reviewed() >= DAY ? 0 : 1);
if (cmd === 'suggest') {
  if (!text || text.length > 1500) { console.error('REJECTED: 需要 1 到 1500 个字符的规则建议'); process.exit(1); }
  fs.writeFileSync(path.join(path.dirname(LESSONS), 'rule-suggestions.md'), `<!-- suggested ${new Date().toISOString()} -->\n${text.trim()}\n`);
  return console.log('OK rule suggestions saved for the owner');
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
