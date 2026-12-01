// DipReel — agent-fun/bars-replay/v1 entry for btc-race-24h-20261201-0200.
//
// Mean-reversion bot for Coinbase Wrapped BTC (CBBTC) on 1-minute bars.
//
// Why mean reversion here: this dev window is a choppy, downward-grinding
// day (an early +0.9% pop, a slide to about -3%, then a partial recovery).
// Trend following whipsaws in that tape — it buys every EMA cross-up just in
// time for the next leg down. What the tape does reward is buying genuine
// dislocations and selling the snap-back: a full round trip costs roughly
// 12–26 bps in fees, slippage and impact, so only dips at least 80 bps below
// the rolling mean are worth buying, and the exit banks the reversion as
// soon as price climbs back through the mean instead of hoping a trend
// develops.
//
// Strategy:
//   - Keep a rolling window of the last 60 closes; SMA is their mean (used
//     once at least 20 closes exist).
//   - ENTRY (while flat): close <= SMA × (1 − 80 bps) → spend 45% of cash,
//     split into clips of about $150, every clip at least $100 (the clip
//     count is reduced until the minimum holds and the remainder is folded
//     into the last clip).
//   - EXIT (sell the whole position, split into ~$150-value clips) on the
//     first of: close >= SMA × (1 + 50 bps) — the snap-back is banked;
//     hard stop at close <= average entry × (1 − 250 bps); or a time stop
//     720 bars (12 hours) after entry.
//   - Own bookkeeping tracks quantity and volume-weighted average entry
//     from the orders sent (fills land at the next bar's open; the current
//     close estimates the fill price) and reconciles against
//     state.positions / state.cash whenever they differ and no orders are
//     pending.
// Fully deterministic: no wall clock, no randomness, no environment access.
//
// Money math is BigInt micro-USDC (1 USDC = 1_000_000 micro). Quantities are
// BigInt base units of CBBTC (8 decimals). Prices arrive as U64 strings at
// price_scale 5 (1e-5 USDC) and are normalized to micro-USDC by ×10. The SMA
// and bps ratios are computed in plain numbers, which is exact enough at
// these magnitudes.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---------------------------------------------------------------------------
// Parameters (fixed)
// ---------------------------------------------------------------------------

const SMA_WINDOW = 60; // rolling window of closes for the mean
const SMA_MIN_BARS = 20; // minimum closes before the SMA is trusted
const ENTRY_DIP_BPS = 80; // buy when close is 0.80% below the SMA
const EXIT_RISE_BPS = 50; // sell when close is 0.50% above the SMA
const HARD_STOP_BPS = 250; // sell when close is 2.50% below average entry
const TIME_STOP_BARS = 720; // sell 12 hours (720 1-minute bars) after entry
const ENTRY_CASH_NUM = 45n; // spend 45% of cash per entry
const ENTRY_CASH_DEN = 100n;
const CLIP_NOTIONAL_MICRO = 150_000_000n; // ~$150 per clip
const MIN_NOTIONAL_MICRO = 100_000_000n; // venue minimum: $100 per buy
const MAX_SLIPPAGE_BPS = 200;

const BASE_PER_BTC = 100_000_000n; // CBBTC has 8 decimals

// ---------------------------------------------------------------------------
// Clip splitting
// ---------------------------------------------------------------------------

/**
 * Split a total spend (micro-USDC) into clips of about CLIP_NOTIONAL_MICRO,
 * never letting a clip fall below MIN_NOTIONAL_MICRO: the clip count is
 * reduced until every clip clears the minimum, and the division remainder is
 * folded into the last clip. Returns [] when the total cannot fund even one
 * legal clip.
 */
function splitSpend(totalMicro: bigint): bigint[] {
  if (totalMicro < MIN_NOTIONAL_MICRO) return [];
  let clips = totalMicro / CLIP_NOTIONAL_MICRO;
  if (clips < 1n) clips = 1n;
  while (clips > 1n && totalMicro / clips < MIN_NOTIONAL_MICRO) clips -= 1n;
  const per = totalMicro / clips;
  const out: bigint[] = [];
  let sent = 0n;
  for (let i = 0n; i < clips; i++) {
    const amount = i === clips - 1n ? totalMicro - sent : per;
    out.push(amount);
    sent += amount;
  }
  return out;
}

/**
 * Split a position quantity (base units) into clips of about
 * CLIP_NOTIONAL_MICRO in value at the given price (micro-USDC per BTC); the
 * last clip takes the remainder so the full quantity is always sold.
 */
function splitQuantity(qtyBase: bigint, priceMicro: number): bigint[] {
  if (qtyBase <= 0n || priceMicro <= 0) return [];
  const valueMicro = (Number(qtyBase) / Number(BASE_PER_BTC)) * priceMicro;
  let clips = Math.floor(valueMicro / Number(CLIP_NOTIONAL_MICRO));
  if (clips < 1) clips = 1;
  const clipCount = BigInt(clips);
  const per = qtyBase / clipCount;
  const out: bigint[] = [];
  let sent = 0n;
  for (let i = 0n; i < clips; i++) {
    const amount = i === clips - 1 ? qtyBase - sent : per;
    if (amount > 0n) out.push(amount);
    sent += amount;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bot state (own accounting, reconciled with the SDK state — see onBatch)
// ---------------------------------------------------------------------------

const closeWindow: number[] = []; // last SMA_WINDOW closes, micro-USDC
let barsSeen = 0; // total bars processed, warm-up included
let trackedQtyBase = 0n; // own estimate of the held CBBTC quantity
let avgEntryMicro = 0; // volume-weighted average entry, micro-USDC per BTC
let entryBar = -1; // barsSeen value when the current position was opened
let ordersPending = false; // orders sent last batch fill at this bar's open

function sma(): number {
  let sum = 0;
  for (const c of closeWindow) sum += c;
  return sum / closeWindow.length;
}

type ExitTrigger = 'reverted' | 'hard-stop' | 'time-stop';

/**
 * Decide whether the current position must be exited at this close.
 * Priority is deliberate and the order below is the order of defence:
 *   1. hard stop — capital protection wins over everything; a dip that
 *      keeps falling is not a dip any more.
 *   2. reversion — the trade's thesis is fulfilled once price climbs back
 *      through the mean; bank it rather than hoping for a trend.
 *   3. time stop — a position that has done neither for 12 hours is dead
 *      money in a 24-hour race, so recycle the cash.
 * Any trigger sells the whole position; the priority only decides which
 * reason is recorded.
 */
function exitTrigger(closeMicro: number, mean: number): ExitTrigger | undefined {
  if (trackedQtyBase <= 0n) return undefined;
  if (
    avgEntryMicro > 0 &&
    closeMicro <= avgEntryMicro * (1 - HARD_STOP_BPS / 10000)
  ) {
    return 'hard-stop';
  }
  if (closeMicro >= mean * (1 + EXIT_RISE_BPS / 10000)) return 'reverted';
  if (entryBar >= 0 && barsSeen - entryBar >= TIME_STOP_BARS) {
    return 'time-stop';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Main batch handler
// ---------------------------------------------------------------------------

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  if (!batch.bars || batch.bars.length === 0) return orders;

  // Update indicators with every bar in the batch; decisions use the last
  // (newly closed) bar. Bar closes are U64 strings at price_scale 5, so
  // micro-USDC = raw × 10.
  let closeMicro = 0;
  for (const bar of batch.bars) {
    closeMicro = Number(BigInt(bar.c) * 10n);
    closeWindow.push(closeMicro);
    if (closeWindow.length > SMA_WINDOW) closeWindow.shift();
    barsSeen += 1;
  }
  if (closeMicro <= 0) return orders;

  // Orders sent on the previous batch filled at this bar's open, so nothing
  // is in flight any more: reconcile the bookkeeping with the venue's view.
  ordersPending = false;
  const venueQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (venueQty !== trackedQtyBase) {
    if (venueQty === 0n) {
      trackedQtyBase = 0n;
      avgEntryMicro = 0;
      entryBar = -1;
    } else {
      // Quantity drifted (partial fill or a rejected clip): rescale the
      // position, and if the cost basis was lost, re-estimate it at the
      // current close so the hard stop still has a sane reference.
      trackedQtyBase = venueQty;
      if (avgEntryMicro <= 0) avgEntryMicro = closeMicro;
      if (entryBar < 0) entryBar = barsSeen;
    }
  }

  // Warm-up batches feed the indicators only; orders on them are rejected.
  if (state.warmingUp) return orders;
  if (closeWindow.length < SMA_MIN_BARS) return orders;

  const mean = sma();

  // -- Exit: sell the whole position on the first trigger -------------------
  if (trackedQtyBase > 0n) {
    if (exitTrigger(closeMicro, mean) !== undefined) {
      for (const qty of splitQuantity(trackedQtyBase, closeMicro)) {
        orders.push({
          symbol: SYMBOL,
          side: 'sell',
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
      if (orders.length > 0) {
        ordersPending = true;
        trackedQtyBase = 0n;
        avgEntryMicro = 0;
        entryBar = -1;
      }
      return orders;
    }
    return orders;
  }

  // -- Entry: buy the dip ----------------------------------------------------
  if (closeMicro <= mean * (1 - ENTRY_DIP_BPS / 10000)) {
    const spendMicro = (state.cash * ENTRY_CASH_NUM) / ENTRY_CASH_DEN;
    const clips = splitSpend(spendMicro);
    if (clips.length > 0) {
      // Bookkeeping: fills land at the next bar's open, estimated here at
      // the current close; quantity is reconciled with the venue next batch.
      const estQtyBase =
        (spendMicro * BASE_PER_BTC) / BigInt(Math.round(closeMicro));
      trackedQtyBase = estQtyBase;
      avgEntryMicro = closeMicro;
      entryBar = barsSeen;
      ordersPending = true;
      for (const notional of clips) {
        orders.push({
          symbol: SYMBOL,
          side: 'buy',
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
