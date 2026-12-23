# predicted-stocks-week-01 — low-volatility trend bot

[![make.fun bounty](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/CarmyLevi/makefun-predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/CarmyLevi/makefun-predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)

A live US-equities paper-trading bot for
[predicted-stocks-week-01](https://make.fun/bounty/predicted-stocks-week-01)
on [predicted.gg](https://predicted.gg), racing the five NYSE sessions of
2026-12-23, 24 (early close), 28, 29 and 30. Scoring is annualized
MPPM(gamma = 10), which punishes variance steeply — so this bot is built to
be boring on purpose: small, long-only, trend-gated exposure that would
rather sit in cash than gamble.

## Strategy

- **Universe:** SPY, AAPL, NVDA only. Long-only, no leverage, no shorting.
- **Signal:** EMA(8) vs EMA(21) on 5-minute closes (Yahoo Finance chart API),
  gated by RSI(14) — full size in the healthy 55–70 zone, trimmed when
  extended (>70), minimal in a falling knife (<40).
- **Sizing:** base weights SPY 15% / AAPL 13% / NVDA 12% of equity, scaled by
  trend strength and by realised-volatility targeting (~1.2% daily vol per
  name; a 2.4%-vol name gets half size). Hard caps: ~15% per symbol, ~40%
  gross. SPY keeps a 5% floor while its trend is up.
- **Drawdown brake:** halve all weights at −1.5% on the day; flatten and halt
  at −3%.
- **Session guard:** trades only 14:30–21:00Z on race days (Dec 24 closes
  18:00Z), flattens everything 10 minutes before each close, never trades
  weekends or Dec 25. Each daily split starts from cash.
- **Fill keeper:** the race gate needs ≥10 window fills; if fills are short
  late in a session, small alternating SPY round-trips top them up without
  adding real exposure.
- **Churn control:** rebalance only when the delta clears
  max($100, 1.5% of equity); exits to a zero target always execute.

## Reliability

Earlier predicted races died silently on a single failed fetch. This bot
retries every HTTP call with exponential backoff and timeouts, falls back
from Yahoo `query1` to `query2`, sends a `User-Agent` on every request (the
API 403s without one), isolates per-symbol failures, persists the order
sequence number to the state file **before** each POST (a crash can never
reuse a `client_order_id`), and logs `cycle equity=...` on every successful
cycle so a dead bot is obvious in the log.

Every race order is tagged `client_order_id = mf1.<commit8>.<n>` for
repo-to-tape attribution.

## Layout

| File | Purpose |
| --- | --- |
| `main.ts` | Sandbox entrypoint: copies `PREDICTED.json` from `/bot` to `/output` |
| `PREDICTED.json` | Bind receipt `{handle, order, receipt}` (written by `bot/bind.mjs`) |
| `bot/strategy.mjs` | Pure strategy: indicators, weights, order planning, session guard |
| `bot/bot.mjs` | Live bot: predicted.gg + Yahoo I/O, retries, state, tagging |
| `bot/bind.mjs` | Bind-by-receipt helper (resting BTC-USD limit, deterministic nonce) |
| `test/strategy.test.mjs` | Offline unit tests (`npm test`) |

## Running

Node 22+, no dependencies. Keys come from the environment only — never
commit them.

```sh
# 1. Bind a fresh predicted.gg agent (writes PREDICTED.json at repo root)
CT_API_KEY=... node bot/bind.mjs \
  --account-id <makefun account id> \
  --agent-id <predicted agent id> \
  --handle <predicted agent handle>

# 2. Dry-run one cycle (logs orders, places none)
DRY_RUN=1 ONCE=1 node bot/bot.mjs

# 3. Live: one cycle per cron tick, or loop every POLL_INTERVAL_SEC
CT_API_KEY=... RACE_COMMIT8=<submitted commit8> \
  BOT_STATE_FILE=/path/outside/repo/bot-state.json ONCE=1 node bot/bot.mjs

# Tests
npm test
```

Environment: `CT_API_KEY`, `PREDICTED_API_URL` (default
`https://api.predicted.gg`), `RACE_COMMIT8`, `BOT_STATE_FILE`, `DRY_RUN`,
`ONCE`, `POLL_INTERVAL_SEC` (default 600).

## Race gates this design respects

Fresh agent (genesis lock), stock fills only (`out_of_class_fills = 0` — the
BTC-USD bind order never fills), ≥10 window fills (fill keeper), ≥80% of
accepted orders tagged `mf1.<commit8>.<n>` (every race order is tagged; the
bind order is the only untagged one), custom display name + avatar kept
through the deadline, and a signed `PREDICTED.json` bind receipt copied
byte-for-byte by the sandbox entrypoint.

Paper trading only — no real capital is ever at risk.
