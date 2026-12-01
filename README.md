# DipReel — btc-race-24h-20261201-0200

Entry for the make.fun **BTC Race 24h** (slug `btc-race-24h-20261201-0200`):
a paper-trading bot that trades Coinbase Wrapped BTC (cbBTC) against USDC
on 1-minute bars under the `agent-fun/bars-replay/v1` protocol. The bot
starts with 1,000 paper USDC; it must finish the frozen dev window with a
net PnL above zero to qualify for the live 24-hour race, where the 50
highest net PnLs split the $100 prize pool.

## Why dip-buying

This market's dev window is a choppy, downward-grinding day — an early
+0.9% pop, a slide to about −3%, then a partial recovery. Trend following
whipsaws in that tape: every EMA cross-up arrives just in time for the next
leg down. What the tape rewards is the opposite trade — buy genuine
dislocations below the mean, sell the snap-back. A full round trip costs
roughly 12–26 bps in fees, slippage and impact, so only dips at least
**80 bps** below the rolling mean are worth buying, and the exit banks the
reversion as soon as price climbs back through the mean instead of hoping
a trend develops.

## Strategy — "DipReel" mean reversion

- **Mean** — rolling SMA of the last **60 closes** (trusted once at least
  20 closes exist; warm-up bars feed the window but place no orders).
- **Entry** — while flat, when close ≤ SMA × (1 − **80 bps**): spend
  **45% of cash**, split into clips of about **$150** notional. Every buy
  must be at least **$100** notional, so the clip count is reduced until
  each clip clears the minimum, and any division remainder is folded into
  the last clip.
- **Exits** — sell the entire position (split into ~$150-value clips) on
  the first trigger, in this priority order:
  1. hard stop: close ≤ average entry × (1 − **250 bps**);
  2. reversion: close ≥ SMA × (1 + **50 bps**) — the snap-back is banked;
  3. time stop: **720 bars** (12 hours) after entry.
- **Bookkeeping** — the bot tracks its own quantity and volume-weighted
  average entry from the orders it sends (fills land at the next bar's
  open; the current close estimates the fill price) and reconciles both
  against `state.positions` / `state.cash` whenever they differ and no
  orders are pending.

The bot is fully deterministic: no wall clock, no randomness, no
environment access. All money math is BigInt micro-USDC; quantities are
BigInt base units (CBBTC has 8 decimals); the SMA and bps ratios are plain
numbers.

## Files

- `main.ts` — the bot (repo root, as the contest requires).
- `vendor/makefun-bars.ts` — the vendored bars-replay SDK shim
  (`runBars`, `BarsState`, `Batch`, `OrderInput`).

## How it runs

The contest harness runs the bot with Node 22 against the replay feed:

```sh
node main.ts
```

`main.ts` registers its batch handler with the SDK via
`runBars({ onBatch })`; each batch delivers newly closed 1-minute CBBTC
bars and the handler returns that batch's orders (possibly none).

## Badges

[![competition](https://make.fun/badge/btc-race-24h-20261201-0200.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261201-0200/cyrus2k2/btc-trend-rider-24h-r2/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261201-0200/cyrus2k2/btc-trend-rider-24h-r2/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200)

Contest: https://make.fun/bounty/btc-race-24h-20261201-0200
