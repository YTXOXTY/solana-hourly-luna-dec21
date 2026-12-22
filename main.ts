// Hourly Solana paper bot: long-only, depth-weighted, dip-fed.
// Idea in one line: keep most capital in the deepest pools, hold a
// cash reserve back for early dips, shrink when hourly volatility
// runs hot, lean slightly into names trading under their trend, and
// stop adding risk near the end of the 72-bar window.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// ---- tuning knobs (all fractions unless noted) ----
const START_INVESTED = 0.70;      // share deployed before any dip
const DIP_HALF_AT = -0.01;        // index drop that releases half the reserve
const DIP_ALL_AT = -0.02;         // index drop that releases all of it
const STRENGTH_MOM = 0.025;       // 12h index gain that also releases all
const RAMP_DONE_BAR = 24;         // reserve fully in by this bar regardless
const VOL_TARGET = 0.008;         // hourly vol the sizing is calibrated to
const VOL_FLOOR = 0.5;            // smallest volatility multiplier
const TILT = 0.30;                // strength of the under-trend lean
const REWEIGH_EVERY = 3;          // bars between weight recomputations
const BAND = 0.035;               // ignore gaps under this share of equity
const BUY_SLICE = 275;            // max USDC bought per symbol per bar
const SELL_SLICE = 550;           // max USDC sold per symbol per bar
const WEIGHT_CAP = 0.24;          // stay clear of the 25% position cap
const LOCK_FROM = 48;             // bar from which a big lead is banked
const LOCK_LEAD = 0.025;          // lead over buy-and-hold that triggers exit
const NO_BUY_FROM = 64;           // no fresh buys in the closing stretch
const SLIP_BPS = 250;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

interface SymTrack {
  closes: number[];
  ema: number;
  anchorClose: number;   // close at the first scored bar
  proxyOpen: number;     // open at the second scored bar (baseline entry)
}

const track = new Map<string, SymTrack>();
const indexTrail: number[] = [];
let deployed = START_INVESTED;
let banked = false;
let cachedWeights = new Map<string, number>();
let weightsAtBar = -99;

function priceOf(state: BarsState, symbol: string): number {
  const info = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (!info || close === null) return 0;
  return Number(close) / 10 ** info.price_scale;
}

// Effective depth of a (possibly two-hop) route, in USDC: hops in
// series, so the reciprocals add.
function routeDepth(state: BarsState, symbol: string): number {
  const hops = state.depthAt(symbol);
  if (!hops || hops.length === 0) return 0;
  let recip = 0;
  for (const h of hops) {
    const usdc = Number(h) / 1e6;
    if (usdc <= 0) return 0;
    recip += 1 / usdc;
  }
  return 1 / recip;
}

function hourlyVol(closes: number[], lookback: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 3) return VOL_TARGET;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Cap every weight, handing the excess to the uncapped names in
// proportion, until nobody sits over the cap.
function capWeights(raw: Map<string, number>): Map<string, number> {
  const out = new Map(raw);
  for (let pass = 0; pass < 10; pass++) {
    let excess = 0;
    let freeTotal = 0;
    for (const [s, w] of out) {
      if (w > WEIGHT_CAP) { excess += w - WEIGHT_CAP; out.set(s, WEIGHT_CAP); }
      else freeTotal += w;
    }
    if (excess <= 1e-12 || freeTotal <= 0) break;
    for (const [s, w] of out) {
      if (w < WEIGHT_CAP) out.set(s, w + excess * (w / freeTotal));
    }
  }
  return out;
}

function computeWeights(state: BarsState, symbols: string[]): Map<string, number> {
  const scored = new Map<string, number>();
  let total = 0;
  for (const s of symbols) {
    const t = track.get(s)!;
    const px = priceOf(state, s);
    // Names below their 12h trend get a bounded boost, names above
    // it a bounded cut; the gap is scaled by the name's own vol so
    // a quiet coin and a wild one are judged on the same yardstick.
    const gap = px > 0 ? (t.ema - px) / px : 0;
    const z = gap / Math.max(hourlyVol(t.closes, 24), 0.002);
    const lean = 1 + TILT * Math.tanh(z / 2);
    const score = routeDepth(state, s) * lean;
    scored.set(s, score);
    total += score;
  }
  if (total <= 0) {
    const even = new Map<string, number>();
    for (const s of symbols) even.set(s, 1 / symbols.length);
    return even;
  }
  const norm = new Map<string, number>();
  for (const [s, v] of scored) norm.set(s, v / total);
  return capWeights(norm);
}

await runBars({
  onBatch(state, batch) {
    const rel = state.seq - state.warmupBars; // bar inside scored window
    const symbols = [...state.symbols.keys()];

    // --- fold this bar into the trackers ---
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol)!;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      let t = track.get(bar.symbol);
      if (!t) {
        t = { closes: [], ema: close, anchorClose: 0, proxyOpen: 0 };
        track.set(bar.symbol, t);
      }
      t.closes.push(close);
      const alpha = 2 / 13;
      t.ema = t.closes.length === 1 ? close : t.ema + alpha * (close - t.ema);
      if (rel === 0) t.anchorClose = close;
      if (rel === 1) t.proxyOpen = Number(BigInt(bar.o)) / 10 ** info.price_scale;
    }
    if (state.warmingUp || rel < 0) return [];

    // Equal-weight index versus the first scored close.
    let idxSum = 0;
    let idxCount = 0;
    for (const s of symbols) {
      const t = track.get(s);
      if (t && t.anchorClose > 0) { idxSum += priceOf(state, s) / t.anchorClose; idxCount++; }
    }
    const indexNow = idxCount > 0 ? idxSum / idxCount : 1;
    indexTrail[rel] = indexNow;

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity <= 0) return [];

    // --- late-game lead check against an equal-weight holder ---
    if (!banked && rel >= LOCK_FROM) {
      let proxy = 0;
      let haveProxy = true;
      for (const s of symbols) {
        const t = track.get(s);
        if (!t || t.proxyOpen <= 0) { haveProxy = false; break; }
        proxy += (10000 / symbols.length) * (priceOf(state, s) / t.proxyOpen);
      }
      if (haveProxy && equity - proxy > LOCK_LEAD * 10000) banked = true;
    }
    if (banked) {
      const exits: OrderInput[] = [];
      for (const s of symbols) {
        const pos = state.positions.get(s);
        if (pos && pos.qty > 0n) {
          exits.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: SLIP_BPS });
        }
      }
      return exits;
    }

    // --- how much of the reserve is released by now ---
    const drift = indexNow - 1;
    if (drift <= DIP_ALL_AT) deployed = 1;
    else if (drift <= DIP_HALF_AT) deployed = Math.max(deployed, (1 + START_INVESTED) / 2);
    if (rel >= 12 && indexTrail[rel - 12] > 0) {
      if (indexNow / indexTrail[rel - 12] - 1 >= STRENGTH_MOM) deployed = 1;
    }
    const ramp = START_INVESTED + (1 - START_INVESTED) * clamp(rel / RAMP_DONE_BAR, 0, 1);
    deployed = Math.max(deployed, ramp);

    // --- volatility brake on total exposure ---
    let volSum = 0;
    for (const s of symbols) volSum += hourlyVol(track.get(s)!.closes, 24);
    const meanVol = volSum / symbols.length;
    const volScale = clamp(VOL_TARGET / Math.max(meanVol, 1e-6), VOL_FLOOR, 1);
    const exposure = deployed * volScale;

    // --- target weights, refreshed on a slow cadence ---
    if (rel - weightsAtBar >= REWEIGH_EVERY || cachedWeights.size === 0) {
      cachedWeights = computeWeights(state, symbols);
      weightsAtBar = rel;
    }

    // --- turn gaps versus target into sliced orders ---
    interface Gap { symbol: string; diff: number; held: number }
    const gaps: Gap[] = [];
    for (const s of symbols) {
      const target = equity * exposure * (cachedWeights.get(s) ?? 0);
      const pos = state.positions.get(s);
      const held = pos ? Number(state.value(s, pos.qty)) / 1e6 : 0;
      gaps.push({ symbol: s, diff: target - held, held });
    }
    const bandUsdc = BAND * equity;
    const orders: OrderInput[] = [];

    // Sells first in the list (they cannot fund same-bar buys, the
    // cash check below already respects that).
    for (const g of gaps) {
      if (g.diff < -bandUsdc && g.held > 0) {
        const pos = state.positions.get(g.symbol)!;
        const sellUsdc = Math.min(-g.diff, SELL_SLICE, g.held);
        const frac = clamp(sellUsdc / g.held, 0, 1);
        const qty = (pos.qty * BigInt(Math.floor(frac * 1e9))) / 1000000000n;
        if (qty > 0n && sellUsdc >= 1) {
          orders.push({ side: 'sell', symbol: g.symbol, qty, max_slippage_bps: SLIP_BPS });
        }
      }
    }

    if (rel < NO_BUY_FROM) {
      let spendable = cash - 1; // keep a dollar of slack for fees
      const buyers = gaps.filter((g) => g.diff > bandUsdc).sort((a, b) => b.diff - a.diff);
      for (const g of buyers) {
        if (spendable < 1) break;
        const room = Number(state.weightRoom(g.symbol)) / 1e6;
        const amount = Math.min(g.diff, BUY_SLICE, spendable, room);
        if (amount >= 1) {
          orders.push({
            side: 'buy',
            symbol: g.symbol,
            notional_quote_units: BigInt(Math.floor(amount * 1e6)),
            max_slippage_bps: SLIP_BPS,
          });
          spendable -= amount;
        }
      }
    }
    return orders;
  },
});
