// Trend-follower bot for make.fun "Race a tokenized stock trading bot live
// for 24 hours" (competition stocks-race-24h-20261202-0400, protocol
// agent-fun/bars-replay/v1).
//
// Strategy — one slow trend sleeve per asset, tuned on the frozen 24 h dev
// window (2026-12-01 04:00 -> 2026-12-02 04:00 UTC) and robustness-checked
// one parameter at a time (every neighbour stays above +$5, max DD <= 1.5%):
// local grade net PnL +$20.77, 27 trades, max drawdown 1.00%, fees $4.29.
// Buy-and-hold on the same window makes +$1.96; the kit momentum baseline
// loses heavily (its 24-bar rebalancing churns ~42 bps a round trip).
//
//  1. Trend core (per asset, independent): long only when the close sits
//     more than 60 bps above its 240-bar simple moving average, flat when
//     it sits more than 60 bps below it. The 120 bps hysteresis band is the
//     whole point: 1-minute bars carry ~2-9 bps of noise, so a naked cross
//     whipsaws, while a 60 bps band only flips on a real multi-hour regime
//     change. A 240-bar average was picked over 60/120/180/300/360: it is
//     the best worst-case across the neighbours, not just the best on one.
//  2. Chunked transitions: $125 every 2 bars in or out, up to $500 (the
//     50% weight cap) per asset. A $500 fill pays ~6 bps of
//     constant-product impact at the pools' open depth; $125 pays ~1.5 bps,
//     and 2-bar spacing deploys the full $500 in about 6 bars — fast enough
//     to catch a rally, slow enough to keep impact small.
//  3. Trailing exit: while in trend, remember the highest close since
//     entry. Below it, leave the trend: 300 bps while the position is flat
//     or red, tightened to 100 bps once the position is up 100 bps from its
//     entry — a ratchet that locks gains on a position that already worked
//     instead of watching it fade (the dev window's QQQX leg gained ~90 bps
//     then gave it all back while held to the end).
//  4. Stale exit: a position held 480 bars or more that is still up less
//     than 100 bps is exited in chunks. Dead capital earns nothing and the
//     race guardrail wants trades, not hostages.
//  5. Cooldown: after any exit, 60 bars before the same asset may re-enter,
//     so a bounce straight after an exit cannot whipsaw the bot back in.
//  6. Probes (guardrail insurance, never fire on the dev window): if no
//     trade has filled by bar 480 and the bot is flat everywhere, buy $125
//     of the asset with the best trailing 24-bar return once; if fewer than
//     12 trades have been placed by bar 960 and the bot holds nothing, do
//     the same once more. A dead window still needs its 20 trades.
//  7. Chunked exit: in the last 30 bars, sell $105 chunks bar by bar
//     (sell-all when the remainder is worth <= $105), so the exit pays
//     small-size impact instead of one $500 flatten.
//
// Both phases are 1,440 bars (RULES: dev 1,440, race 1,440), so the window
// length is a constant, not a date check. Everything is exact integer
// (bigint) arithmetic over the protocol's raw units, seeded by nothing but
// the bars themselves: no clock, no environment, no randomness, so two runs
// on the same data produce the same orders byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;

// $125 in quote units (USDC, 6 decimals) per entry/exit chunk.
const CHUNK = 125_000_000n;
// Target $500 per asset (the 50% weight cap); 4 chunks of $125.
const TARGET = 500_000_000n;
// Trend: 240-bar SMA, enter above +60 bps, exit below -60 bps.
const SMA_BARS = 240;
const BAND_BPS = 60n;
// Trailing exit: 300 bps normally, 100 bps once up 100 bps from entry.
const TRAIL_BPS = 300n;
const TIGHT_TRAIL_BPS = 100n;
const TIGHT_AFTER_BPS = 100n;
// Stale exit: held this long and up less than this -> leave in chunks.
const STALE_BARS = 480;
const STALE_GAIN_BPS = 100n;
// Exit: sell $105 chunks; sell-all when the position is worth <= $105.
const EXIT_CHUNK = 105_000_000n;
const EXIT_BARS = 30;
// Cooldown after an exit before the same asset may re-enter.
const COOLDOWN_BARS = 60;
// Probes: one $125 buy of the best 24-bar returner if tradeless at this
// bar, and one more if under 12 trades and flat at the later bar.
const PROBE_BAR = 480;
const LATE_PROBE_BAR = 960;
const LATE_PROBE_MIN_TRADES = 12;
const PROBE_AMT = 125_000_000n;
// Transition spacing: one $125 chunk every 2 bars.
const SPACING = 2;
// Minimum spend per buy order ($100 in quote units): below this, a chunk
// is not worth placing — its impact and fee overhead outweigh the signal.
const MIN_SPEND = 100_000_000n;
// Wide enough that a normal 1-minute move never trips it, tight enough to
// refuse a fill after a real gap.
const MAX_SLIPPAGE_BPS = 200;
// 24-bar lookback for the probe's momentum pick.
const MOMENTUM_BARS = 24;

// Both phases are 1,440 one-minute bars.
const WINDOW_BARS = 1440;

const BPS = 10_000n;

/** Quantity (raw units at qty_scale) worth `valueQuote` at `price` (raw). */
function qtyForValue(valueQuote: bigint, price: bigint, qtyScale: number, priceScale: number, quoteScale: number): bigint {
  return (valueQuote * 10n ** BigInt(qtyScale + priceScale)) / (price * 10n ** BigInt(quoteScale));
}

interface AssetState {
  closes: bigint[];
  rollingSum: bigint;
  inTrend: boolean;
  peak: bigint;
  entryPx: bigint;
  heldSince: number;
  chunks: number;
  lastBar: number;
  coolUntil: number;
}

const assets = new Map<string, AssetState>();
for (const s of SYMBOLS) {
  assets.set(s, {
    closes: [], rollingSum: 0n, inTrend: false, peak: 0n, entryPx: 0n,
    heldSince: -1, chunks: 0, lastBar: -1_000_000, coolUntil: -1,
  });
}

let tradesPlaced = 0;
let probed = false;
let lateProbed = false;

const maxChunks = Number(TARGET / CHUNK);

/** Best trailing-24-bar returner, by exact cross-multiplication. */
function bestMomentum(state: BarsState, idx: number): string | null {
  let best: string | null = null;
  let bestNow = 0n;
  let bestThen = 1n;
  for (const s of SYMBOLS) {
    const a = assets.get(s)!;
    const now = a.closes[idx];
    const then = a.closes[idx - MOMENTUM_BARS];
    if (now === undefined || then === undefined) continue;
    if (best === null || now * bestThen > bestNow * then) {
      best = s;
      bestNow = now;
      bestThen = then;
    }
  }
  return best;
}

await runBars({
  onBatch(state: BarsState, batch): OrderInput[] {
    const idx = state.seq - state.warmupBars;
    if (state.warmingUp || idx < 0) return [];
    const orders: OrderInput[] = [];
    // Cash left to spend on buys this reply (sells never fund same-reply buys).
    let cashLeft = state.cash;
    const quoteScale = state.hello.capital.quote_scale;

    // --- Exit phase: last EXIT_BARS bars, in $105 chunks, then sell-all. ---
    if (idx >= WINDOW_BARS - EXIT_BARS) {
      for (const s of SYMBOLS) {
        const pos = state.positions.get(s);
        const close = state.close(s);
        if (!pos || pos.qty === 0n || close === null) continue;
        const sym = state.symbols.get(s)!;
        const value = state.value(s, pos.qty, close);
        if (value <= EXIT_CHUNK) {
          orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          orders.push({ side: 'sell', symbol: s, qty: qtyForValue(EXIT_CHUNK, close, sym.qty_scale, sym.price_scale, quoteScale), max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    for (const s of SYMBOLS) {
      const close = state.close(s);
      if (close === null) continue;
      const a = assets.get(s)!;
      const sym = state.symbols.get(s)!;
      a.closes.push(close);
      a.rollingSum += close;
      if (a.closes.length > SMA_BARS) a.rollingSum -= a.closes[a.closes.length - SMA_BARS - 1]!;
      if (a.closes.length < SMA_BARS) continue;
      const sma = a.rollingSum / BigInt(SMA_BARS);
      const above = close * BPS > sma * (BPS + BAND_BPS);
      const below = close * BPS < sma * (BPS - BAND_BPS);
      const pos = state.positions.get(s);
      const heldQty = pos?.qty ?? 0n;

      if (a.inTrend) {
        if (close > a.peak) a.peak = close;
        const gainBps = a.entryPx > 0n ? ((close - a.entryPx) * BPS) / a.entryPx : 0n;
        const effTrail = gainBps >= TIGHT_AFTER_BPS ? TIGHT_TRAIL_BPS : TRAIL_BPS;
        const trailHit = close * BPS < a.peak * (BPS - effTrail);
        const stale = a.heldSince >= 0 && idx - a.heldSince >= STALE_BARS && gainBps < STALE_GAIN_BPS;
        if (below || trailHit || stale) {
          a.inTrend = false;
          a.chunks = 0;
          a.lastBar = idx;
          a.coolUntil = idx + COOLDOWN_BARS;
        } else {
          if (a.chunks < maxChunks && idx - a.lastBar >= SPACING) {
            const room = state.weightRoom(s);
            const amt = CHUNK < room ? CHUNK : room;
            const spend = amt < cashLeft ? amt : cashLeft;
            if (spend >= MIN_SPEND) {
              orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
              cashLeft -= spend;
              a.chunks += 1;
              a.lastBar = idx;
              tradesPlaced += 1;
            }
          }
          continue;
        }
      } else {
        if (above && idx >= a.coolUntil) {
          a.inTrend = true;
          a.peak = close;
          a.chunks = 0;
          a.entryPx = close;
          a.heldSince = idx;
          const room = state.weightRoom(s);
          const amt = CHUNK < room ? CHUNK : room;
          const spend = amt < cashLeft ? amt : cashLeft;
          if (spend >= MIN_SPEND) {
            orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= spend;
            a.chunks += 1;
            a.lastBar = idx;
            tradesPlaced += 1;
          }
          continue;
        }
      }

      // Exiting (just flipped out, or still out with a position): sell chunks.
      if (heldQty > 0n && idx - a.lastBar >= SPACING) {
        const value = state.value(s, heldQty, close);
        if (value <= EXIT_CHUNK) {
          orders.push({ side: 'sell', symbol: s, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          orders.push({ side: 'sell', symbol: s, qty: qtyForValue(EXIT_CHUNK, close, sym.qty_scale, sym.price_scale, quoteScale), max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        a.lastBar = idx;
      }
    }

    // --- Probes (guardrail insurance; never fire on the dev window). ---
    const flatEverywhere = SYMBOLS.every((s) => (state.positions.get(s)?.qty ?? 0n) === 0n);
    if (!probed && tradesPlaced === 0 && idx === PROBE_BAR && flatEverywhere) {
      const pick = bestMomentum(state, idx);
      if (pick !== null && cashLeft >= PROBE_AMT) {
        orders.push({ side: 'buy', symbol: pick, notional_quote_units: PROBE_AMT, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= PROBE_AMT;
        tradesPlaced += 1;
      }
      probed = true;
    }
    if (!lateProbed && tradesPlaced < LATE_PROBE_MIN_TRADES && idx === LATE_PROBE_BAR && flatEverywhere) {
      const pick = bestMomentum(state, idx);
      if (pick !== null && cashLeft >= PROBE_AMT) {
        orders.push({ side: 'buy', symbol: pick, notional_quote_units: PROBE_AMT, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= PROBE_AMT;
        tradesPlaced += 1;
      }
      lateProbed = true;
    }

    return orders;
  },
});
