// Hourly Solana trading bot: volatility-adjusted multi-lookback momentum on a 7-symbol universe.
//
// Why this shape:
//  * Scoring is log-return divided by realised volatility scaled by sqrt(lookback), so a symbol that
//    ran 5% on 0.2% noise ranks above one that ran 12% on 5% noise. Without the vol term the
//    universe's memecoins (FARTCOIN, POPCAT, WIF) dominate purely through noise.
//  * Three lookbacks blended, short-weighted: 3 bars for the impulse, 8 for the swing, 24 for the
//    regime. On a short history the ladder shrinks to 2/6/14 so the bot is scoring, not idle.
//  * A trend gate (EMA6 vs EMA18) blocks new buys into a broken regime. Momentum works on
//    persistence; buying a name whose EMAs have rolled over is how a momentum book bleeds.
//  * Cash is a position. Nothing above the threshold means no orders, which is the only way an
//    hourly book beats buy-and-hold through a falling window.
//  * Costs are the real enemy at 25 bps fee + 10 bps slippage + constant-product impact: rebalance
//    every 3 tradable bars, keep winners on hysteresis (top 5, score > -0.05), and size by score.
//  * Two-phase rebalance: a sell's proceeds settle on the next bar, so sells go out alone and the
//    buys they fund are remembered for the following batch. Never both sides of one symbol at once.
//
// Determinism: no clock, no Math.random, no environment. Every ordering is an explicit sort with a
// symbol-name tiebreak, so two runs produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- strategy constants

/** Long lookback ladder (bars) once enough history exists, and its weights (short-weighted). */
const LONG_LOOKBACKS = [3, 8, 24] as const;
const LONG_WEIGHTS = [0.5, 0.3, 0.2] as const;
/** Shrunk ladder used while history is still short (< 25 bars). */
const SHORT_LOOKBACKS = [2, 6, 14] as const;
const SHORT_WEIGHTS = [0.5, 0.3, 0.2] as const;

/** Volatility window for the risk normaliser, and the floor that stops a dead symbol scoring huge. */
const VOL_WINDOW = 24;
const VOL_FLOOR = 1e-4;

/** Minimum blended score to open a new position. */
const ENTRY_THRESHOLD = 0.08;
/** Slots in the book. */
const TOP_K = 3;
/** A held symbol survives while it is still inside this rank and above this score. */
const HOLD_RANK = 5;
const HOLD_MIN_SCORE = -0.05;
/** Bars between portfolio rebalances (fee/impact amortisation). */
const REBALANCE_EVERY = 3;

/** Share of equity the book may hold, in bps (cash buffer for fees and slippage). */
const INVEST_BPS = 4_600n;
/** Skip a buy whose modelled constant-product impact exceeds this. */
const MAX_IMPACT_BPS = 250n;

/** Order-level slippage tolerances: hourly memecoin bars gap, tight bounds get rejected. */
const SLIP_BUY = 600;
const SLIP_SELL = 600;
const SLIP_PANIC = 800;

const BPS = 10_000n;

// ---------------------------------------------------------------- indicators

/** One-bar log returns of the trailing window (up to `window`), skipping non-positive prices. */
function logReturns(series: readonly number[], window: number): number[] {
  const out: number[] = [];
  const start = Math.max(1, series.length - window);
  for (let i = start; i < series.length; i++) {
    const a = series[i - 1]!;
    const b = series[i]!;
    if (a > 0 && b > 0) out.push(Math.log(b / a));
  }
  return out;
}

/** Population standard deviation, floored: the score never divides by zero. */
function stdev(xs: readonly number[]): number {
  if (xs.length < 2) return VOL_FLOOR;
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  const varsum = xs.reduce((s, x) => s + (x - mean) * (x - mean), 0) / xs.length;
  return Math.max(Math.sqrt(varsum), VOL_FLOOR);
}

/** Exponential moving average over the whole series, seeded with its first value. */
function ema(series: readonly number[], span: number): number {
  const k = 2 / (span + 1);
  let v = series[0]!;
  for (let i = 1; i < series.length; i++) v = series[i]! * k + v * (1 - k);
  return v;
}

interface Scored {
  symbol: string;
  score: number;
  trendOk: boolean;
  impactBps: bigint;
}

/**
 * Blended, vol-normalised momentum score. Each lookback contributes
 * log(price/price[-L]) / (vol * sqrt(L)), which is a t-statistic-ish measure of drift: comparable
 * across symbols of wildly different volatility and across lookback lengths.
 */
function momentumScore(series: readonly number[]): number {
  const n = series.length;
  if (n < 3) return 0;
  const vol = stdev(logReturns(series, VOL_WINDOW));
  const long = n >= 25;
  const looks = long ? LONG_LOOKBACKS : SHORT_LOOKBACKS;
  const weights = long ? LONG_WEIGHTS : SHORT_WEIGHTS;
  const last = series[n - 1]!;
  let score = 0;
  let wsum = 0;
  for (let i = 0; i < looks.length; i++) {
    const want = looks[i]!;
    const span = Math.min(want, n - 1);
    if (span < 1) continue;
    const past = series[n - 1 - span]!;
    if (past <= 0 || last <= 0) continue;
    score += weights[i]! * (Math.log(last / past) / (vol * Math.sqrt(span)));
    wsum += weights[i]!;
  }
  return wsum > 0 ? score / wsum : 0;
}

/** Trend confirmation: fast EMA above slow EMA (or at least not decisively below it). */
function trendOk(series: readonly number[]): boolean {
  if (series.length < 4) return true;
  const fast = ema(series, 6);
  const slow = ema(series, 18);
  return fast >= slow * 0.995;
}

/** Trailing log return over `span` bars, 0 when history is short. */
function trailingReturn(series: readonly number[], span: number): number {
  const n = series.length;
  if (n < span + 1) return 0;
  const a = series[n - 1 - span]!;
  const b = series[n - 1]!;
  return a > 0 && b > 0 ? Math.log(b / a) : 0;
}

// ---------------------------------------------------------------- book state

/** Aligned close histories in human units (raw / 10^price_scale), one entry per batch once priced. */
const history = new Map<string, number[]>();
/** Buy intentions deferred from a rebalance that had to sell first. */
let pendingBuys: { symbol: string; notional: bigint }[] = [];
/** Tradable bars since the last rebalance. */
let barsSinceRebalance = 0;

/** Quantity (raw units) worth `notional` quote units at the latest close. */
function qtyForNotional(state: BarsState, symbol: string, notional: bigint): bigint {
  const s = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (s === undefined || close === null || close <= 0n) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const unit = 10n ** BigInt(s.qty_scale + s.price_scale);
  return (notional * unit) / (close * 10n ** quoteScale);
}

await runBars({
  onHello(state: BarsState): void {
    for (const s of state.hello.symbols) history.set(s.symbol, []);
  },

  onBatch(state: BarsState, batch): OrderInput[] {
    // ---- 1. Ingest: append one human close per symbol, repeating the last one when a symbol has no
    // new bar this batch, so every series stays indexed by batch and lookbacks stay aligned.
    for (const s of state.hello.symbols) {
      const series = history.get(s.symbol) ?? [];
      const bar = batch.bars.find((b) => b.symbol === s.symbol);
      if (bar !== undefined) {
        series.push(Number(BigInt(bar.c)) / 10 ** s.price_scale);
      } else if (series.length > 0) {
        series.push(series[series.length - 1]!);
      }
      history.set(s.symbol, series);
    }

    // Warm-up batches exist to build history: no orders are accepted on them anyway.
    if (state.warmingUp) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const caps = state.hello.caps;
    const held = [...state.positions.keys()].sort();

    // ---- 2. Score the universe; impact is measured at an equal reference size so it only breaks
    // exact score ties (liquidity preference) instead of deciding the book on its own.
    const referenceSize = state.equity / 20n;
    const scored: Scored[] = [];
    for (const s of state.hello.symbols) {
      const series = history.get(s.symbol) ?? [];
      if (series.length < 3) continue;
      const impact = state.impactBps(s.symbol, referenceSize) ?? 0n;
      scored.push({
        symbol: s.symbol,
        score: momentumScore(series),
        trendOk: trendOk(series),
        impactBps: impact,
      });
    }
    // Strict total ordering: approximate pairwise ties are non-transitive and break ranking.
    scored.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.impactBps !== b.impactBps) return a.impactBps < b.impactBps ? -1 : 1;
      return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
    });

    const orders: OrderInput[] = [];

    // ---- 3. Emergency exit, evaluated every bar: a held name that broke 3% over 4 bars while its
    // momentum score is negative, or one whose score collapsed, is sold regardless of the rebalance
    // cadence. Momentum crashes are fast; waiting for the cycle costs more than the fee.
    for (const symbol of held) {
      const series = history.get(symbol) ?? [];
      if (series.length < 3) continue;
      const score = momentumScore(series);
      const broke = trailingReturn(series, 4) < Math.log(0.97);
      if ((broke && score < 0) || score < -0.35) {
        const pos = state.positions.get(symbol);
        if (pos !== undefined && pos.qty > 0n) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_PANIC });
        }
      }
    }

    // ---- 4. One shared buy guard for fresh and deferred intentions. Recheck authoritative account,
    // trend, impact, total exposure and slots after settlement; rejected sells cannot free funding.
    const budget = state.equity * INVEST_BPS / BPS;
    const slotLimit = Math.min(TOP_K, caps.max_open_positions);
    const buy = (intentions: typeof pendingBuys): void => {
      let cashLeft = state.cash;
      let invested = held.reduce((sum, symbol) => sum + state.value(symbol, state.positions.get(symbol)!.qty), 0n);
      const slots = new Set(held);
      for (const b of intentions) {
        if (orders.length >= caps.max_orders_per_bar) break;
        const row = scored.find((s) => s.symbol === b.symbol);
        if (!row || row.score <= ENTRY_THRESHOLD || !row.trendOk) continue;
        if (!slots.has(b.symbol) && slots.size >= slotLimit) continue;
        let amount = b.notional;
        for (const cap of [cashLeft, state.weightRoom(b.symbol), budget - invested]) {
          if (amount > cap) amount = cap;
        }
        // Repeated halving finds an executable size; a single quarter-size cut can still be >250bps.
        while (amount >= minNotional && (state.impactBps(b.symbol, amount) ?? 0n) > MAX_IMPACT_BPS) amount /= 2n;
        if (amount < minNotional || amount <= 0n) continue;
        orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: amount, max_slippage_bps: SLIP_BUY });
        cashLeft -= amount;
        invested += amount;
        slots.add(b.symbol);
      }
    };

    barsSinceRebalance += 1;
    // Emergency exits always win; never mix any sells with buys, including deferred ones.
    if (orders.length > 0) {
      pendingBuys = [];
    } else if (pendingBuys.length > 0) {
      buy(pendingBuys);
      pendingBuys = [];
    } else if (barsSinceRebalance >= REBALANCE_EVERY) {
      barsSinceRebalance = 0;
      // Retain eligible incumbents first, then fill spare slots. Hysteresis never expands top three.
      const targets = scored.filter((s, rank) => held.includes(s.symbol) && rank < HOLD_RANK && s.score > HOLD_MIN_SCORE).slice(0, slotLimit);
      for (const row of scored) {
        if (targets.length >= slotLimit) break;
        if (row.score > ENTRY_THRESHOLD && row.trendOk && !targets.includes(row)) targets.push(row);
      }
      const total = targets.reduce((sum, s) => sum + Math.max(s.score, 0), 0);
      const weights = new Map(targets.map((s) => [s.symbol, total > 0 ? Math.max(s.score, 0) / total : 0]));
      const symbolCap = state.equity * BigInt(caps.max_weight_bps) / BPS;
      const targetFor = (symbol: string): bigint => {
        const proposed = budget * BigInt(Math.floor((weights.get(symbol) ?? 0) * 1e9)) / 1_000_000_000n;
        return proposed < symbolCap ? proposed : symbolCap;
      };
      // Sell first. A zero target closes the full position (dust included), avoiding stranded holdings.
      for (const symbol of held) {
        const pos = state.positions.get(symbol)!;
        const target = targetFor(symbol);
        const excess = state.value(symbol, pos.qty) - target;
        const qty = target === 0n ? pos.qty : qtyForNotional(state, symbol, excess > 0n ? excess : 0n);
        if (qty > 0n && (target === 0n || excess >= minNotional)) {
          orders.push({ side: 'sell', symbol, qty: qty < pos.qty ? qty : pos.qty, max_slippage_bps: SLIP_SELL });
        }
      }
      // Do not cap intentions by pre-sale cash: the next batch will recheck actual settled funding.
      const intentions = targets.map((s) => ({ symbol: s.symbol,
        notional: targetFor(s.symbol) - state.value(s.symbol, state.positions.get(s.symbol)?.qty ?? 0n) }))
        .filter((b) => b.notional >= minNotional);
      if (orders.length > 0) pendingBuys = intentions;
      else buy(intentions);
    }

    // ---- 6. Final guards: caps.max_orders_per_bar, and one side per symbol per reply.
    const seenSide = new Map<string, 'buy' | 'sell'>();
    const filtered = orders.filter((o) => {
      const prev = seenSide.get(o.symbol);
      if (prev !== undefined) return false;
      seenSide.set(o.symbol, o.side);
      return true;
    });
    return filtered.slice(0, caps.max_orders_per_bar);
  },
});
