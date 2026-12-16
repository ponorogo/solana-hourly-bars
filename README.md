# Majors Probe, Slow-Momentum Satellites, Cash Brake

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/ponorogo/solana-hourly-bars/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/ponorogo/solana-hourly-bars/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

A deterministic paper-trading bot for the make.fun Solana hourly-bars
replay (agent-fun/bars-replay/v1): 7 symbols, long only, hourly bars,
orders decided on one bar filling at the next bar's open. Nothing is
traded for real and no capital of the entrant is used; the replay starts
every entry with the same simulated USDC balance.

## Strategy

- **Majors probe.** The window starts cold, so bar 0 buys only a small
  SOL + WETH anchor (7.5% of equity each) and keeps the rest in cash
  until there is history worth ranking.
- **Slow-momentum satellites.** From bar 12, every 12 bars, the book
  rotates to the top-4 symbols by volatility-adjusted momentum blended
  over 6h/12h/24h log returns (weighted toward the longer horizons).
  Only names with genuinely positive blended momentum (> +0.3%) are
  eligible; equal weight, capped at the 25% per-symbol weight limit.
- **Cash brake.** Gross exposure follows the equal-weight basket's 12h
  return and breadth: 100% in a broad advance, 75% flat, 45% in a
  slide, 20% in a crash. With no shorts available, cash is the hedge.
- **Washout sleeve + strong-trend override.** After a broad 24h fall
  (basket below −3%), small 10% mean-reversion lots (at most two) buy
  names down more than 4% over 24h that have started turning up over
  3h, exiting at +3.5% or after 18 bars. Conversely, a broad fast
  advance (basket +1.5% over 12h, at least 5 of 7 names up) triggers an
  off-cycle rotation at full exposure instead of waiting for the next
  12-bar slot, and a trade-count floor adds small late-window rotations
  if fewer than 10 orders have been sent.
- **Guardrails.** 3.5% trailing stop from peak position value, 4% hard
  stop from cost, 6-bar re-entry cooldown after a stop-out, a portfolio
  brake that flattens the book at a 15% equity drawdown (inside the 25%
  guardrail), a 3%-of-equity hysteresis band so rebalances do not churn
  fees, and a 200bps slippage cap on every order. Buys are funded only
  by cash in hand; buys that same-reply sells would fund are deferred
  one bar.

## Run

```sh
node main.ts
```

Speaks the bars-replay line protocol on stdin/stdout via the vendored
SDK in `vendor/makefun-bars.ts` (from the competition kit). Node 22.18+
runs the TypeScript directly; no dependencies, no network, no clock or
randomness — the same bars always produce the same orders.

## License

MIT
