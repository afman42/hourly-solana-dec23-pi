# hourly-solana-dec23-pi

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/afman42/hourly-solana-dec23-pi/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/afman42/hourly-solana-dec23-pi/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A volatility-adjusted momentum book over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. Each hourly bar the bot scores every symbol by its log return divided by realised volatility times the square root of the lookback, blending a 3-bar impulse, an 8-bar swing and a 24-bar regime (shrinking to 2/6/14 while history is still short), and gates new buys on a fast/slow EMA trend. It holds up to three names above a positive score threshold, sizes them in proportion to score up to 46% of equity (reduced from 92% in one development-risk revision), keeps winners on hysteresis (top five, score above -0.05) to avoid paying 25 bps per rotation, rebalances every three tradable bars, and exits any holding immediately when it drops 3% over four bars with negative momentum or its score falls below -0.35. It sits entirely in cash when nothing qualifies, which is how it is meant to beat buy-and-hold through a falling window; sells are sent one bar before the buys they fund, since proceeds settle on the next open, and every ordering is an explicit sort with a symbol tiebreak so two runs produce identical action logs.

## Run it

```sh
node main.ts
node check.mjs
```

Speaks `agent-fun/bars-replay/v1` on stdin/stdout, one JSON reply per bar, no clock, no randomness, no network.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zm1eyqf3&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
