// Writes the wallet's health.json and experiment.json at the end of each run (paper/run.sh), for paper.html's 运行健康 card.
//   node paper/health.js [reason]     (env: RUN_ID, MODE, AI_RAN 1/0, WAKE_REASON; a reason means the run went wrong: status error)
// health.json: status (healthy / error), when this run checked in (checked_at, every 15 minutes even when the trader AI
// didn't run), the last decision's time, whether the AI ran and why or why not, the latest market data time, the run.
// A run that never gets here leaves the old file; the dashboard flags it as stale once checked_at is 30 minutes old.
// experiment.json: the rule version and this wallet's mode; started_at is when this rule version first ran here.
const fs = require('fs');
const path = require('path');
const {MODES, MODE, RULE_VERSION, START_CASH, readLog, loadState} = require('./lib');

const DIR = process.env.STATE_DIR || path.join(__dirname, 'state'), SOURCE = 'Bitget public API';
const write = (name, obj) => fs.writeFileSync(path.join(DIR, name), JSON.stringify(obj, null, 2) + '\n');
const read = name => { try { return JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8')); } catch { return null; } };

const reason = process.argv[2], log = readLog(), last = log.at(-1);
// The later of the last logged market time and market.json (every process that read Bitget, settling included; lib.js).
const marketAt = [log.filter(e => e.market_data_at).at(-1)?.market_data_at, read('market.json')?.market_data_at].filter(Boolean).sort().at(-1) || null;
write('health.json', {status: reason ? 'error' : 'healthy', last_decision_at: last?.time || null, market_data_at: marketAt, market_source: SOURCE,
  workflow_run: process.env.RUN_ID || 'local', checked_at: new Date().toISOString(), ai_ran: process.env.AI_RAN === '1', wake_reason: process.env.WAKE_REASON || null, ...reason && {reason}});

const m = MODES[MODE], old = read('experiment.json'), now = new Date().toISOString();
const limits = `每笔风险 ${m.risk * 100}%、同方向 ${m.side * 100}%、最高 ${m.leverage}x、日亏 ${m.dailyLoss * 100}% 停手${m.target ? `、目标每天 +${m.target} USDT` : ''}${m.ordersOnly ? '、只用挂单开仓' : ''}`;
write('experiment.json', {id: `${MODE}-${RULE_VERSION}`, name: `${loadState().start || START_CASH} USDT · ${m.label}模式`, model: 'Claude Opus（交易 + 审核 + 每日复盘）',
  rule_version: RULE_VERSION, started_at: old?.rule_version === RULE_VERSION ? old.started_at : now,
  benchmark: '同一时点用起始资金买入并持有 BTC', variant: `${MODE}：${limits}`});
console.log(`health: ${reason ? 'error — ' + reason : 'healthy'}; rules ${RULE_VERSION}`);
