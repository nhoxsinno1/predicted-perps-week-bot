# Predicted Perps Week Bot

[![predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/nhoxsinno1/predicted-perps-week-bot/rank.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/nhoxsinno1/predicted-perps-week-bot/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

A live crypto perpetuals trading bot for the predicted-perps-week-01 race on
predicted.gg (window until 2027-01-02T23:48Z, markets open 24/7). It trades USD
perpetuals only — `BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`,
`SOL-PERP.HYPERLIQUID` with `asset_class: "crypto"` — long or short, and never
sends a spot order apart from the never-filling bind order.

## Strategy

Scoring is MPPM with gamma = 10, which heavily penalizes variance, and one
liquidation scores the floor (-100). So the bot is deliberately small and steady:

- **Signal**: trend/momentum from Binance public 15-minute klines (free, no key),
  with Hyperliquid public mids as a fallback. Score blends the EMA9/EMA26 gap
  with the 3-hour return, damped when RSI is at an extreme so it does not chase.
- **Sizing**: about 5% of equity per position, at most 3 concurrent positions
  (gross exposure ~15% of equity, effective leverage far below the 5x cap, and
  every single order well under the 25%-of-equity limit).
- **Exits**: take-profit at +2% and stop-loss at -1.2%, measured against the
  position's per-unit `avg_cost`; exit early on a strong trend flip; rotate out
  of positions held over 12 hours (funding accrues hourly, so stale positions
  bleed). No averaging down.
- **Fill count**: the 12-hour rotation plus an 8-hour idle-rotation trade (3%
  equity in the strongest direction) keeps the bot trading regularly, comfortably
  above the 10-fill minimum over the week, without forcing trades in noise.
- **Robustness**: polls every 60 seconds, logs every tick to `node/bot.log`,
  persists its order counter in `node/state.json` so `client_order_id` values
  (`mf1.<commit8>.<n>`) are never reused, and never crashes on an API or feed
  error — a failed tick is logged and retried on the next poll.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/PREDICTED.json`.
- `node/bot.mjs` — the live bot (Node 22, zero dependencies).
- `node/bind.mjs` — places the resting BTC-USD bind limit (qty 0.0001,
  limit_price 1, gtc) with the deterministic `mf1:` nonce and writes
  `PREDICTED.json` at the repo root.
- `node/config.json` — API key file path, handle, commit8 tag, symbols, poll interval.

## Run

```sh
# 1. Bind (once): writes PREDICTED.json
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# 2. Dry run: one tick, prints planned orders, sends nothing
node node/bot.mjs --dry-run

# 3. Live
node node/bot.mjs
```

Set `commit8` in `node/config.json` (or `RACE_COMMIT8`) to the first 8 hex
characters of the submitted commit so every order is tagged `mf1.<commit8>.<n>`.
The API key is read from the file named by `apiKeyFile` in `node/config.json`
(or `CT_API_KEY`); it is never committed to this repository.

## License

MIT — see `LICENSE`.
