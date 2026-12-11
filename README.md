# Second-Wave Reclaim

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Nghyuu/pumpfun-sharpest-entry-1/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Nghyuu/pumpfun-sharpest-entry-1/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic pump.fun paper-trading bot for the
[make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
6-hour sprint. It speaks the `agent-fun/replay/v2` protocol over stdin/stdout
via the vendored SDK shim in `vendor/makefun-bot.ts`; the strategy itself is
all in `main.ts`. No randomness, no wall clock — two runs over the same
stream produce byte-identical replies.

## Strategy

Chasing a pump.fun coin's first vertical burst does not survive this
format: orders fill two slots late, so a momentum buy lands after the
overshoot and reverts through the ~1.25%-per-side fees. This bot instead
waits for the **second wave**:

- **Main sleeve.** Coins that have already attracted serious money
  (25–70 SOL of real reserve, at least 40 trades), have pulled back at
  least 9% from their peak price, and are reclaiming — price at least 4%
  above its recent trough, with fresh buyers in the last 400 slots and
  buy flow not dwarfed by sell flow. Entries are sized up to the
  1%-of-reserve order cap (max 0.5 SOL), at most one attempt per coin per
  20,000 slots. Exits: +45% take-profit, −12% stop-loss, a 3% trailing
  stop once a position is up 15%, or a 10,000-slot time stop.
- **Guardrail sleeve.** The sprint requires round trips on at least 20
  distinct coins. If the pace of completed round trips falls behind the
  slot clock, the bot takes small 0.03 SOL reclaim scalps on smaller
  coins (3–70 SOL reserve, ≥5% pullback, ≥2% bounce; +9%/−9% bracket,
  1,500-slot hold), never using more than three of the five position
  slots, until the pace recovers.

## Local backtest (dev window, own replay simulator)

Docker was unavailable, so the bot was verified with a local simulator
speaking the same protocol over the kit's dev dataset (~24 h, 63,369
batches), modelling 2-slot latency, 95+30 bps curve fees, 0.000105 SOL
transaction fees, 2% failed transactions, slippage limits, order caps and
own price impact. These are simulator numbers, not the official grade.

| Window | Net PnL (SOL) | Fills | Round trips | Coins | W/L | Max DD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Full dev (~24 h) | +0.9398 | 272 | 133 | 108 | 44/89 | 8.58% |
| Cold 6 h slice 1 | +0.1942 | 66 | 32 | 29 | 11/21 | 1.28% |
| Cold 6 h slice 2 | +0.1168 | 72 | 35 | 29 | 14/21 | 2.05% |
| Cold 6 h slice 3 | +0.5675 | 74 | 36 | 31 | 13/23 | 3.68% |
| Cold 6 h slice 4 | −0.0385 | 70 | 34 | 29 | 11/23 | 6.75% |
| Full dev, 2× fees | +0.5562 | 272 | 133 | 108 | 37/96 | 9.60% |

Every cold 6-hour slice round-trips 29–31 distinct coins (guardrail: 20)
with drawdown far below the 50% cap, and the strategy stays profitable at
double fees. Two runs over the full dev stream produced identical reply
logs (sha256 `63286e200ba53aca9b88302593e89a046b6337ea854dd1ce6fc356864ac300c7`,
63,369 replies, exit 0 both times).

## Run

```sh
node main.ts   # Node 22; reads hello/batch/done lines on stdin, replies on stdout
```

MIT licensed; see `LICENSE`.
