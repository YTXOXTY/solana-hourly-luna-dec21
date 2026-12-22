// Hourly Solana paper-trading entry (solana-bars-1h template).
// Dec 21 luna session version: robust configuration retained as-is.
//
// The scored window is 72 hourly bars, long only, $10,000 paper
// capital, ranked by net PnL; a prize additionally requires beating
// the house buy-and-hold, which spends one equal slice per symbol at
// the second bar's open and then sits still. That baseline shape
// defines the edges worth harvesting:
//
//  1. Execution cost. Fills pay 10 bps fee, 5 bps adverse slippage
//     and constant-product impact that grows with order size over
//     pool depth. So weights follow each pool's effective depth
//     D_eff = 1 / sum(1/D_hop), read from the bars themselves (if
//     depths move between dev and final, weights follow), and orders
//     are sliced per symbol per bar instead of the baseline's
//     one-shot entries. The same depth weighting cheapens the
//     harness's final flatten.
//  2. A reserve spent on weakness. Exposure starts below the
//     ceiling; the reserve deploys on index dips, on confirmed
//     strength, or by a linear ramp deadline, whichever comes
//     first. Hourly index moves mean-revert more than they trend at
//     this horizon in the dev data, so the reserve buys dips rather
//     than the bot selling into them.
//  3. Volatility scaling. Total exposure is multiplied by
//     clip(0.009 / mean hourly vol, 0.5, 1): violent tape de-risks
//     (including during the reserve phase), calm tape leaves
//     exposure alone so the bot is not stranded in cash trailing
//     buy-and-hold. Scaling tested more robust than a hard ceiling.
//  4. A bounded mean-reversion tilt toward symbols trading under
//     their EMA (distance in vol units, tanh-bounded), refreshed on
//     a slow cadence behind a rebalance band to keep fees small.
//  5. Late-game protection. From bar 48 the bot shadows a
//     buy-and-hold proxy portfolio; leading it by more than the
//     lock threshold exits to cash and protects the qualification
//     margin. Fresh buys stop near the end of an assumed 72-bar
//     window (they resume after bar 72 on a longer window, as in
//     the 136-bar dev window).
//
// Parameters were re-checked against 60 fresh variants (dip-ladder
// depth, volatility scaling, tilt strength, late lock, slicing,
// caps, plus volatility-normalised momentum candidates) replayed on
// rolling 72h windows of the dev data plus a sign-mirrored
// opposite-regime copy, scoring margin over buy-and-hold
// (mean/median/win rate) in both regimes. The momentum candidates
// won on dev windows but collapsed on the mirrored regime, and the
// best parameter tweaks were within noise on a cliff edge, so the
// robust configuration below was retained over dev-maximal ones:
// the unseen final window punishes overfit aggression.
//
// Nothing reads a clock, a random source, or the environment, so
// the two grading executions emit identical action logs.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const EXPO_MAX = 0.95;        // exposure ceiling before the vol cap
const EXPO_START = 0.70;      // invested at the open; rest is reserve
const RAMP_END_BAR = 24;      // reserve fully deployed by this bar
const VOL_REFERENCE = 0.009;  // mean hourly vol earning full ceiling
const VOL_MULT_MIN = 0.5;     // floor for the volatility multiplier
const DEPTH_POWER = 1.0;      // core weight ~ D_eff ** this
const SYMBOL_CAP = 0.24;      // target cap per symbol (hard cap 25%)
const BUY_PER_BAR = 275;      // dollars per symbol per bar
const SELL_MULT = 2.0;        // sell slice = BUY_PER_BAR * this
const TRADE_BAND = 0.035;     // rebalance band, fraction of equity
const BUILD_BAND = 0.008;     // tighter band while positions build
const BUILD_BARS = 10;        // bars the tight band applies
const REFRESH_EVERY = 3;      // target refresh cadence after bar 3
const DIP_HALF_AT = -0.01;    // index vs first close: half reserve in
const DIP_ALL_AT = -0.02;     // index vs first close: whole reserve
const STRENGTH_AT = 0.025;    // 12h index momentum: whole reserve
const TILT_STRENGTH = 0.3;    // mean-reversion tilt weight
const TILT_SPAN = 12;         // EMA span behind the tilt
const LOCK_FROM_BAR = 48;     // late-game lock start
const LOCK_LEAD = 0.025;      // lead over proxy that triggers lock
const LOCK_EXPO = 0.0;        // exposure while locked
const BUY_STOP_FROM = 64;     // no fresh buys on bars 64..71
const BUY_STOP_TO = 72;       // ... of an assumed 72-bar window
const SMALLEST_TRADE = 50;    // dollars; smaller is fee-dominated
const SLIPPAGE_LIMIT_BPS = 350;

const closes = new Map<string, number[]>();
const depthOf = new Map<string, number>();
const firstClose = new Map<string, number>();
const proxyQty = new Map<string, number>();
let targetCache: Map<string, number> | null = null;
let capitalUsd = 10000;
let signalFromSeq = 0;

function logReturn(symbol: string, seq: number, horizon: number): number | null {
  const series = closes.get(symbol);
  if (!series || seq - horizon < signalFromSeq) return null;
  const earlier = series[seq - horizon];
  const later = series[seq];
  if (earlier === undefined || later === undefined || earlier <= 0) return null;
  return Math.log(later / earlier);
}

function hourlyVol(symbol: string, seq: number): number {
  const series = closes.get(symbol) ?? [];
  const changes: number[] = [];
  for (let k = Math.max(signalFromSeq + 1, seq - 23); k <= seq; k++) {
    if (series[k] !== undefined && series[k - 1] !== undefined) {
      changes.push(Math.log(series[k] / series[k - 1]));
    }
  }
  if (changes.length < 4) return 0.01;
  const mean = changes.reduce((sum, x) => sum + x, 0) / changes.length;
  const variance = changes.reduce((sum, x) => sum + (x - mean) ** 2, 0) / changes.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function emaLevel(symbol: string, seq: number, span: number): number | null {
  const series = closes.get(symbol) ?? [];
  if (seq - signalFromSeq + 1 < span) return null;
  let level = 0;
  for (let k = signalFromSeq; k < signalFromSeq + span; k++) {
    level += series[k] ?? series[seq];
  }
  level /= span;
  const smoothing = 2 / (span + 1);
  for (let k = signalFromSeq + span; k <= seq; k++) {
    if (series[k] !== undefined) level += smoothing * (series[k] - level);
  }
  return level;
}

/** Positive when the symbol sits cheap versus its EMA, in vol units. */
function cheapness(symbol: string, seq: number): number {
  const level = emaLevel(symbol, seq, TILT_SPAN);
  const last = closes.get(symbol)?.[seq];
  if (level === null || last === undefined || level <= 0) return 0;
  return -Math.log(last / level) / (hourlyVol(symbol, seq) * Math.sqrt(TILT_SPAN));
}

/** Core weights from effective pool depth, straight from the bars. */
function coreWeights(symbols: string[]): Map<string, number> {
  const raw = new Map<string, number>();
  let rawSum = 0;
  for (const symbol of symbols) {
    const powered = (depthOf.get(symbol) ?? 0) ** DEPTH_POWER;
    raw.set(symbol, powered);
    rawSum += powered;
  }
  const weights = new Map<string, number>();
  for (const symbol of symbols) {
    weights.set(symbol, rawSum > 0 ? (raw.get(symbol) ?? 0) / rawSum : 1 / symbols.length);
  }
  return weights;
}

function indexStats(symbols: string[], seq: number): { sinceStart: number; mom12: number } {
  let sinceTotal = 0, sinceCount = 0, momTotal = 0, momCount = 0;
  for (const symbol of symbols) {
    const last = closes.get(symbol)?.[seq];
    const first = firstClose.get(symbol);
    if (last !== undefined && first !== undefined && first > 0) {
      sinceTotal += Math.log(last / first);
      sinceCount++;
    }
    const move12 = logReturn(symbol, seq, 12);
    if (move12 !== null) { momTotal += move12; momCount++; }
  }
  return {
    sinceStart: sinceCount > 0 ? sinceTotal / sinceCount : 0,
    mom12: momCount > 0 ? momTotal / momCount : 0,
  };
}

function proxyEquity(symbols: string[], seq: number): number | null {
  if (proxyQty.size === 0) return null;
  let total = 0;
  for (const symbol of symbols) {
    const last = closes.get(symbol)?.[seq];
    const held = proxyQty.get(symbol);
    if (last !== undefined && held !== undefined) total += held * last;
  }
  return total;
}

function buildTarget(
  symbols: string[], seq: number, tradingBar: number, equityUsd: number,
): Map<string, number> {
  const weights = coreWeights(symbols);
  const index = indexStats(symbols, seq);

  // Reserve deployment: dips, confirmed strength, or the ramp.
  let exposure = EXPO_START;
  if (index.sinceStart <= DIP_ALL_AT || index.mom12 >= STRENGTH_AT) {
    exposure = EXPO_MAX;
  } else if (index.sinceStart <= DIP_HALF_AT) {
    exposure = EXPO_START + 0.5 * (EXPO_MAX - EXPO_START);
  }
  if (tradingBar < RAMP_END_BAR) {
    const ramped = EXPO_START + (EXPO_MAX - EXPO_START) * (tradingBar / RAMP_END_BAR);
    exposure = Math.max(exposure, ramped);
  } else {
    exposure = EXPO_MAX;
  }
  // Volatility scaling on top of everything above: exposure is
  // multiplied by clip(VOL_REFERENCE / mean hourly vol, floor, 1).
  // Scaling (rather than a hard ceiling) also trims the reserve
  // phase in violent tape; it tested more robust across regimes.
  const meanVol = symbols.reduce((sum, s) => sum + hourlyVol(s, seq), 0) / symbols.length;
  const volMultiplier = Math.min(1, Math.max(VOL_MULT_MIN, VOL_REFERENCE / meanVol));
  exposure *= volMultiplier;

  // Late-game lock against the buy-and-hold proxy.
  const proxy = proxyEquity(symbols, seq);
  if (proxy !== null && tradingBar >= LOCK_FROM_BAR
      && (equityUsd - proxy) / capitalUsd > LOCK_LEAD) {
    exposure = Math.min(exposure, LOCK_EXPO);
  }

  // Tilts, then cap per symbol.
  const tilted = new Map<string, number>();
  let tiltedSum = 0;
  for (const symbol of symbols) {
    const adjusted = (weights.get(symbol) ?? 0)
      * (1 + TILT_STRENGTH * Math.tanh(cheapness(symbol, seq)));
    tilted.set(symbol, adjusted);
    tiltedSum += adjusted;
  }
  const target = new Map<string, number>();
  for (const symbol of symbols) {
    const share = tiltedSum > 0 ? (tilted.get(symbol) ?? 0) / tiltedSum : 0;
    target.set(symbol, Math.min(SYMBOL_CAP, exposure * share));
  }
  return target;
}

await runBars({
  onHello(state) {
    capitalUsd = Number(state.cash) / 1e6;
    signalFromSeq = state.warmupBars;
  },
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((entry) => entry.symbol);
    const seq = batch.seq;
    const tradingBar = seq - state.warmupBars;
    for (const bar of batch.bars) {
      const divisor = 10 ** (state.symbols.get(bar.symbol)?.price_scale ?? 0);
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)![seq] = Number(bar.c) / divisor;
      // Hops sit in series, so reciprocal depths add; depth is
      // quoted in micro-USDC.
      const reciprocalDepth = bar.o_depth.reduce(
        (sum, hop) => sum + 1 / (Number(hop) / 1e6), 0);
      if (reciprocalDepth > 0) depthOf.set(bar.symbol, 1 / reciprocalDepth);
      if (tradingBar === 0 && !firstClose.has(bar.symbol)) {
        firstClose.set(bar.symbol, Number(bar.c) / divisor);
      }
      if (tradingBar === 1 && !proxyQty.has(bar.symbol)) {
        // Reconstruct the baseline fill: equal slice decided on
        // bar 0, executed at this open, fee, slippage and impact
        // included.
        const sliceUsd = capitalUsd / symbols.length;
        const afterFee = sliceUsd * 0.999;
        const openUsd = Number(bar.o) / divisor;
        if (openUsd > 0) {
          proxyQty.set(
            bar.symbol,
            afterFee / (openUsd * 1.0005 * (1 + afterFee * reciprocalDepth)),
          );
        }
      }
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const refreshDue = targetCache === null || tradingBar < 3
      || (tradingBar - 3) % REFRESH_EVERY === 0;
    if (refreshDue) targetCache = buildTarget(symbols, seq, tradingBar, equityUsd);

    const activeBand = tradingBar < BUILD_BARS ? BUILD_BAND : TRADE_BAND;
    const sellOrders: SellInput[] = [];
    const buyOrders: BuyInput[] = [];
    let cashRemaining = Number(state.cash) / 1e6;
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      const heldValue = position ? Number(state.value(symbol, position.qty)) / 1e6 : 0;
      const wantedValue = (targetCache.get(symbol) ?? 0) * equityUsd;
      const gap = wantedValue - heldValue;
      const exitingFully = wantedValue === 0 && heldValue > 0
        && Math.abs(gap) > 0.01 * equityUsd;
      if (Math.abs(gap) < activeBand * equityUsd && !exitingFully) continue;
      if (gap > 0) {
        if (tradingBar >= BUY_STOP_FROM && tradingBar < BUY_STOP_TO) continue;
        const amount = Math.min(gap, BUY_PER_BAR, cashRemaining,
                                Math.max(0, 0.245 * equityUsd - heldValue));
        if (amount >= SMALLEST_TRADE) {
          buyOrders.push({
            side: 'buy', symbol,
            notional_quote_units: BigInt(Math.round(amount * 1e6)),
            max_slippage_bps: SLIPPAGE_LIMIT_BPS,
          });
          cashRemaining -= amount;
        }
      } else if (gap < 0 && position && position.qty > 0n && heldValue > 0) {
        const sellValue = Math.min(-gap, BUY_PER_BAR * SELL_MULT);
        if (sellValue < SMALLEST_TRADE && -gap < heldValue * 0.98) continue;
        const sellQty = -gap >= heldValue * 0.98
          ? position.qty
          : (position.qty * BigInt(Math.round(sellValue * 1e6)))
            / BigInt(Math.max(1, Math.round(heldValue * 1e6)));
        if (sellQty > 0n) {
          sellOrders.push({
            side: 'sell', symbol, qty: sellQty,
            max_slippage_bps: SLIPPAGE_LIMIT_BPS,
          });
        }
      }
    }
    // Sells ahead of buys keeps the reply canonical; proceeds do
    // not fund same-bar buys either way.
    return [...sellOrders, ...buyOrders].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
