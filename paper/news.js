// The shared news brief: one AI searches the news (paper/news.md) and the wallet reads the result in market.js, instead
// of each wallet searching gold news on its own every hour (two identical searches) and nobody searching BTC's macro news
// unless a move happened to look news-driven. Kept at $NEWS_FILE (news.md at the root of the paper branch).
//   node paper/news.js due     → exit 0 if a new brief is due: none yet, or the last is from an earlier 6-hour slot
//                                (00, 06, 12, 18 UTC = 08, 14, 20, 02 UTC+8): four a day, the owner's choice on 12-09
//   node paper/news.js save    → saves the brief from stdin (what the news AI printed), with the time
//   node paper/news.js         → prints the brief with its age (market.js shows it)
const fs = require('fs');
const path = require('path');

const FILE = process.env.NEWS_FILE || path.join(process.env.STATE_DIR || path.join(__dirname, 'state'), 'news.md');
const SLOT = 6 * 3600000;

function read() {
  if (!fs.existsSync(FILE)) return null;
  const text = fs.readFileSync(FILE, 'utf8'), at = (text.match(/^<!-- updated (\S+) -->/) || [])[1];
  return {at: at ? Date.parse(at) : 0, text: text.replace(/^<!--.*-->\n/, '').trim()};
}

(async () => {
  const [cmd] = process.argv.slice(2), b = read();
  if (cmd === 'due') {
    if (!b?.text || Math.floor(b.at / SLOT) !== Math.floor(Date.now() / SLOT)) return console.log('news: due (new 6-hour slot)');
    console.log('news: not due');
    process.exit(1);
  }
  if (cmd === 'save') {
    // The brief starts at its first heading: Claude sometimes prints a line about its own work first (12-20: "I've gathered
    // the news and I'm writing the brief now."), which the traders then read as news.
    const raw = fs.readFileSync(0, 'utf8'), start = raw.search(/^#/m), text = (start > 0 ? raw.slice(start) : raw).trim();
    if (text.length < 80) { console.error('news: brief too short, kept the old one'); process.exit(1); }
    fs.mkdirSync(path.dirname(FILE), {recursive: true});
    fs.writeFileSync(FILE, `<!-- updated ${new Date().toISOString()} -->\n${text}\n`);
    return console.log(`news: saved ${text.length} characters`);
  }
  if (!b?.text) return console.log('No news brief yet.');
  const age = Math.round((Date.now() - b.at) / 60000);
  console.log(`(written ${new Date(b.at).toISOString().slice(5, 16)} UTC, ${age} min ago; refreshed every 6 hours${age > 7 * 60 ? ' — STALE, the news step may have failed; search yourself if a move looks news-driven' : ''})\n${b.text}`);
})().catch(e => { console.error(e.message); process.exit(1); });
