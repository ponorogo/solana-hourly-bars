// Majors Probe, Slow-Momentum Satellites, Cash Brake
//
// Paper-trading bot for the agent-fun/bars-replay/v1 hourly-bars replay
// (7 Solana symbols, long only, 72h final window, orders decided on bar k
// fill at bar k+1's open, 10bps fee + 5bps modelled slippage per side).
// Deterministic: no clock, no environment, no randomness.
//
// Design, in one paragraph: the window starts cold (no warm-up history is
// promised), so bar 0 only probes with a small majors anchor (SOL + WETH,
// 7.5% of equity each) instead of committing to a blind equal basket.
// From bar 12, every 12 bars, the book rotates toward the top-4 symbols by
// slow, volatility-adjusted momentum (6h/12h/24h log returns, weighted
// toward the longer horizons so one noisy hour cannot flip the book), but
// only names whose blended momentum is genuinely positive (> +0.3%) are
// eligible. Gross exposure is regime-scaled by the equal-weight basket's
// 12h return and breadth: full in a broad advance, 75% in a flat tape,
// 45% in a slide, 20% in a crash — cash is the hedge, since there are no
// shorts. Positions carry a 3.5% trailing stop from their peak value and
// a 4% hard stop from cost, with a 6-bar re-entry cooldown after any
// stop-out, and a portfolio drawdown brake flattens the book if equity
// falls 15% from its peak (guardrail is 25%). Rebalance trades must clear
// a 3%-of-equity hysteresis band so fees are not spent on noise, sells
// never fund same-reply buys (deferred buys execute next bar), and every
// order caps slippage at 200bps past the decision close.
//
// Two sleeves keep the cash brake from becoming a one-way ratchet. A
// washout sleeve buys small (10% each, at most two) mean-reversion lots
// when the basket is down more than 3% over 24h but a name that fell
// more than 4% has started turning up over 3h; those lots exit at +3.5%
// or after 18 bars and are exempt from rotation sells meanwhile. And a
// strong-trend override lets a broad, fast advance (basket +1.5% over
// 12h, at least 5 of 7 names up) trigger an off-cycle rotation at full
// exposure instead of waiting for the next 12-bar slot. Finally, a
// trade-count floor tops up activity with small rotations late in the
// window if fewer than 10 orders have been sent, so the minimum-trades
// guardrail never depends on the tape cooperating.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_SYMBOLS = ['SOL', 'WETH'];
const PROBE_EACH_BPS = 750; // 7.5% of equity per probe leg
const FIRST_REBALANCE = 12;
const REBALANCE_EVERY = 12;
const TOP_N = 4;
const HORIZONS: ReadonlyArray<readonly [number, number]> = [
  [6, 0.25],
  [12, 0.35],
  [24, 0.4],
];
const MIN_MOMENTUM = 0.003; // blended log return must exceed +0.3%
const BAND = 0.03; // hysteresis: ignore weight gaps under 3% of equity
const TRAIL = 0.035;
const HARD_STOP = 0.04;
const COOLDOWN_BARS = 6;
const DD_BRAKE = 0.15;
const MAX_SLIPPAGE_BPS = 200;
// Washout mean-reversion sleeve.
const DIP_BASKET_24H = -0.03;
const DIP_NAME_24H = -0.04;
const DIP_EACH = 0.1;
const DIP_MAX = 2;
const DIP_TAKE_PROFIT = 0.035;
const DIP_MAX_BARS = 18;
// Strong-trend override.
const STRONG_BASKET_12H = 0.015;
const STRONG_BREADTH = 5 / 7;
// Trade-count floor.
const FLOOR_FROM_BAR = 54;
const FLOOR_ORDERS = 10;

/** Close history per symbol, normalised to USDC, indexed by relative bar. */
const closes = new Map<string, number[]>();
/** Peak position value (quote units, float) per held symbol. */
const peakValue = new Map<string, number>();
/** Relative bar until which a stopped-out symbol may not re-enter. */
const cooldownUntil = new Map<string, number>();
/** Buys deferred because same-reply sells cannot fund them. */
let deferredBuys: Array<{ symbol: string; notional: bigint }> = [];
let probed = false;
let peakEquity = 0;
let haltedUntil = -1;
let ordersSent = 0;
/** Washout lots: symbol -> relative bar bought (decided). */
const dipLots = new Map<string, number>();

/** Count orders on their way out (trade-count floor) and pass them through. */
function emit(orders: OrderInput[]): OrderInput[] {
  ordersSent += orders.length;
  return orders;
}

/** Equal-weight basket log return and breadth over a horizon. */
function basketTape(state: BarsState, tt: number, horizon: number): { basket: number; breadth: number } | null {
  let sum = 0;
  let up = 0;
  let count = 0;
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, tt, horizon);
    if (r === null) continue;
    sum += r;
    if (r > 0) up++;
    count++;
  }
  if (count === 0) return null;
  return { basket: sum / count, breadth: up / count };
}

function logReturn(symbol: string, tt: number, horizon: number): number | null {
  const h = closes.get(symbol);
  if (!h || tt < horizon || h[tt] === undefined || h[tt - horizon] === undefined) return null;
  if (h[tt]! <= 0 || h[tt - horizon]! <= 0) return null;
  return Math.log(h[tt]! / h[tt - horizon]!);
}

function volatility(symbol: string, tt: number): number {
  const h = closes.get(symbol);
  if (!h || tt < 2) return 0.008;
  const n = Math.min(12, tt);
  const rets: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = h[tt - i];
    const b = h[tt - i - 1];
    if (a !== undefined && b !== undefined && a > 0 && b > 0) rets.push(Math.log(a / b));
  }
  if (rets.length < 2) return 0.008;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

/** Blended slow momentum and its volatility-adjusted rank score. */
function momentum(symbol: string, tt: number): { mom: number; score: number } | null {
  let weighted = 0;
  let weightSum = 0;
  for (const [horizon, weight] of HORIZONS) {
    const r = logReturn(symbol, tt, horizon);
    if (r !== null) {
      weighted += r * weight;
      weightSum += weight;
    }
  }
  if (weightSum === 0) return null;
  const mom = weighted / weightSum;
  return { mom, score: mom / (volatility(symbol, tt) + 0.004) };
}

/** Gross exposure target from the basket's 12h tape: return + breadth. */
function regimeExposure(state: BarsState, tt: number): number {
  const horizon = Math.min(12, Math.max(1, tt));
  let sum = 0;
  let up = 0;
  let count = 0;
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, tt, horizon);
    if (r === null) continue;
    sum += r;
    if (r > 0) up++;
    count++;
  }
  if (count === 0) return 0.5;
  const basket = sum / count;
  const breadth = up / count;
  if (basket > 0.005 && breadth >= 0.5) return 1.0;
  if (basket > -0.005) return 0.75;
  if (basket > -0.02) return 0.45;
  return 0.2;
}

await runBars({
  onBatch(state, batch) {
    const tt = batch.seq - state.warmupBars;
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const h = closes.get(bar.symbol) ?? [];
      h[tt] = Number(bar.c) / 10 ** scale;
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const orders: OrderInput[] = [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    // Drawdown brake: flatten and sit out, well inside the 25% guardrail.
    if (peakEquity > 0 && equity < peakEquity * (1 - DD_BRAKE) && tt > haltedUntil) {
      haltedUntil = tt + REBALANCE_EVERY;
      deferredBuys = [];
      for (const [symbol, held] of state.positions) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, haltedUntil);
      }
      if (orders.length > 0) return emit(orders.slice(0, caps.max_orders_per_bar));
    }
    if (tt <= haltedUntil) return [];

    // Bar 0: majors probe only; the rest stays cash until history exists.
    if (!probed) {
      probed = true;
      for (const symbol of PROBE_SYMBOLS) {
        if (state.close(symbol) === null) continue;
        const notional = (state.equity * BigInt(PROBE_EACH_BPS)) / BPS;
        if (notional >= minNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return emit(orders);
    }

    // Trailing / hard stops, checked every bar.
    const stopped = new Set<string>();
    for (const [symbol, held] of state.positions) {
      const value = Number(state.value(symbol, held.qty));
      const peak = Math.max(peakValue.get(symbol) ?? value, value);
      peakValue.set(symbol, peak);
      const cost = Number(held.cost);
      const dipSince = dipLots.get(symbol);
      const dipDone =
        dipSince !== undefined &&
        ((cost > 0 && value > cost * (1 + DIP_TAKE_PROFIT)) || tt - dipSince >= DIP_MAX_BARS);
      if (dipDone || (peak > 0 && value < peak * (1 - TRAIL)) || (cost > 0 && value < cost * (1 - HARD_STOP))) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stopped.add(symbol);
        cooldownUntil.set(symbol, tt + COOLDOWN_BARS);
        peakValue.delete(symbol);
        dipLots.delete(symbol);
      }
    }
    for (const symbol of [...peakValue.keys()]) {
      if (!state.positions.has(symbol)) peakValue.delete(symbol);
    }

    // Deferred buys from the previous rebalance, now funded by its sells.
    if (deferredBuys.length > 0) {
      let cash = state.cash;
      for (const buy of deferredBuys) {
        if (stopped.has(buy.symbol) || (cooldownUntil.get(buy.symbol) ?? -1) > tt) continue;
        const room = state.weightRoom(buy.symbol);
        let notional = buy.notional;
        if (notional > room) notional = room;
        if (notional > cash) notional = cash;
        if (notional >= minNotional && orders.length < caps.max_orders_per_bar) {
          orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cash -= notional;
        }
      }
      deferredBuys = [];
      return emit(orders.slice(0, caps.max_orders_per_bar));
    }

    // Trade-count floor: small rotations late in the window if activity
    // has been too quiet for the minimum-trades guardrail.
    if (tt >= FLOOR_FROM_BAR && ordersSent + orders.length < FLOOR_ORDERS && tt % 6 === 0) {
      const held = [...state.positions].filter(([symbol]) => !stopped.has(symbol));
      if (held.length > 0) {
        const [symbol, pos] = held.sort(
          (a, b) => Number(state.value(b[0], b[1].qty)) - Number(state.value(a[0], a[1].qty)),
        )[0]!;
        orders.push({ side: 'sell', symbol, qty: pos.qty / 5n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      const candidate = state.hello.symbols
        .map(({ symbol }) => ({ symbol, m: momentum(symbol, tt) }))
        .filter((x) => x.m !== null && !state.positions.has(x.symbol))
        .sort((a, b) => b.m!.score - a.m!.score)[0];
      const notional = BigInt(Math.floor(equity * 0.02));
      if (candidate && notional >= minNotional && notional <= state.cash) {
        orders.push({ side: 'buy', symbol: candidate.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return emit(orders.slice(0, caps.max_orders_per_bar));
    }

    const tape12 = basketTape(state, tt, 12);
    const strongTrend =
      tape12 !== null && tape12.basket > STRONG_BASKET_12H && tape12.breadth >= STRONG_BREADTH;
    const scheduled = tt >= FIRST_REBALANCE && (tt - FIRST_REBALANCE) % REBALANCE_EVERY === 0;
    const offCycle = strongTrend && tt >= FIRST_REBALANCE && tt % 6 === 0 && !scheduled;
    if (!scheduled && !offCycle) {
      return emit(orders.slice(0, caps.max_orders_per_bar));
    }

    // Rotation: top-N positive slow momentum, equal weight, regime-scaled.
    // A strong broad advance overrides the cash brake to full exposure.
    const exposure = strongTrend ? 1.0 : regimeExposure(state, tt);
    const ranked = state.hello.symbols
      .map(({ symbol }) => ({ symbol, m: momentum(symbol, tt) }))
      .filter((x) => x.m !== null && x.m.mom > MIN_MOMENTUM && (cooldownUntil.get(x.symbol) ?? -1) <= tt)
      .sort((a, b) => b.m!.score - a.m!.score)
      .slice(0, Math.min(TOP_N, caps.max_open_positions));
    const target = new Map<string, number>();
    if (ranked.length > 0) {
      const weight = Math.min(caps.max_weight_bps / 10000, exposure / ranked.length);
      for (const { symbol } of ranked) target.set(symbol, weight);
    }

    const buys: Array<{ symbol: string; notional: bigint }> = [];
    for (const { symbol } of state.hello.symbols) {
      if (stopped.has(symbol) || dipLots.has(symbol)) continue;
      const held = state.positions.get(symbol);
      const current = held && equity > 0 ? Number(state.value(symbol, held.qty)) / equity : 0;
      const diff = (target.get(symbol) ?? 0) - current;
      if (diff < -BAND && held) {
        const sellValue = Math.min(-diff * equity, Number(state.value(symbol, held.qty)));
        const qty = (held.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(Number(state.value(symbol, held.qty)))));
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (diff > BAND) {
        buys.push({ symbol, notional: BigInt(Math.floor(diff * equity)) });
      }
    }

    // Buys only from cash already in hand; the rest defer one bar.
    let cash = state.cash;
    for (const buy of buys) {
      const room = state.weightRoom(buy.symbol);
      let notional = buy.notional;
      if (notional > room) notional = room;
      if (notional > cash) {
        deferredBuys.push({ symbol: buy.symbol, notional });
        notional = cash;
      }
      if (notional >= minNotional && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= notional;
      } else if (notional < minNotional && !deferredBuys.some((d) => d.symbol === buy.symbol)) {
        deferredBuys.push(buy);
      }
    }

    // Washout sleeve: after a broad 24h fall, buy small lots in names
    // that fell hardest but have started turning up over 3h.
    const tape24 = basketTape(state, tt, 24);
    if (tape24 !== null && tape24.basket < DIP_BASKET_24H && dipLots.size < DIP_MAX) {
      const candidates = state.hello.symbols
        .map(({ symbol }) => ({ symbol, r24: logReturn(symbol, tt, 24), r3: logReturn(symbol, tt, 3) }))
        .filter(
          (x) =>
            x.r24 !== null &&
            x.r3 !== null &&
            x.r24 < DIP_NAME_24H &&
            x.r3 > 0 &&
            !state.positions.has(x.symbol) &&
            !stopped.has(x.symbol) &&
            (cooldownUntil.get(x.symbol) ?? -1) <= tt,
        )
        .sort((a, b) => a.r24! - b.r24!);
      for (const { symbol } of candidates) {
        if (dipLots.size >= DIP_MAX || orders.length >= caps.max_orders_per_bar) break;
        let notional = BigInt(Math.floor(equity * DIP_EACH));
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional > cash) notional = cash;
        if (notional < minNotional) break;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= notional;
        dipLots.set(symbol, tt);
      }
    }
    return emit(orders.slice(0, caps.max_orders_per_bar));
  },
});
