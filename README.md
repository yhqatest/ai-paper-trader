# AI paper trader

Claude trades two simulated wallets, 1,000 USDT and 50 USDT, each run by its own independent AI (the 1,000 one in aggressive mode, aiming for +20 USDT a day; the 50 one in steady mode), on Bitget spot and USDT-M perpetual futures prices every 15 minutes. No real money and no exchange keys are involved: prices come from Bitget's public API and orders are only recorded.

- `paper/market.js`: what the bot looks at (portfolio, recent decisions, BTC/ETH/gold, 1h/4h/24h movers, funding rates, candles for one coin). It first settles futures: funding, stop-loss, take-profit and liquidation against 1-minute candles since the last run.
- `paper/trade.js`: records spot buys and sells at the live ask or bid with a 0.1% fee; futures longs, shorts and closes (isolated margin, 0.06% fee, stop-loss and take-profit required); hold decisions and a gold view. It enforces the rules: only coins with at least 1M USDT of 24h volume (futures 10M, crypto contracts plus the XAUTUSDT gold perpetual), a cap per coin (futures: margin), on futures margin in total and on leverage, at most 3 trades per run. The risk limits depend on the wallet's mode (`MODES` in `paper/lib.js`, `MODE` in the workflow).
- `paper/prompt.md`: the instructions Claude follows each run. In CI its entries are only proposed (`PROPOSALS_FILE`).
- `paper/orders.js`: fills armed orders (`trade.js order above|below LEVEL …`, approved by the reviewer) at the first run after an hourly candle closes past their level, with every rule checked again; drops them after 12 hours or when a rule fails.
- `paper/review.js` + `paper/review.md`: a second Claude, the risk reviewer, approves (fills) or rejects each proposed entry after the trader's run. Rejections are logged so the trader sees them.
- `paper/lessons.js` + `paper/daily-review.md`: once a day a third pass reads the last 48h of decisions and rewrites `lessons.md` on the `paper` branch, which `market.js` shows the trader every run.
- `paper/prompt.js`: fills the wallet's mode and limits into the prompts.
- `paper/run.sh`: one wallet's turn (daily review if due, armed orders, trader, reviewer). `.github/workflows/paper-trade.yml` runs it for both wallets. State (`state.json`), every decision with its reason (`log.jsonl`) and the lessons (`lessons.md`) are committed to the `paper` branch: the 1,000 USDT wallet at its root, the 50 USDT wallet in `w50/`.

Try it locally: `node paper/market.js`, `node paper/market.js XAUTUSDT` (state goes to `paper/state/`).
