// Solana 1H Bars Sprint bot — agent-fun/bars-replay/v1, self-contained, no imports
// beyond node:readline. Deterministic long-only momentum/trend strategy.
//
// Idea in one paragraph: every hourly batch we score each symbol by a blend of
// 12h/24h momentum and EMA(6)/EMA(18) trend separation, adapting the lookbacks
// when little history exists yet. We only buy the strongest names on an
// established up-trend (blended score above 0.6%, 12h momentum above 0.4%,
// fast EMA above slow, price above the slow EMA, 3h momentum not rolling
// over) while the broad market is not in freefall (SOL 12h momentum and the
// median symbol score above small negative floors). Dev grading of variants
// showed the failure modes clearly: faster indicators churn fees on bounce
// tops, and waiting for very strong confirmation concentrates entries at
// those same tops with stops too wide to help — so entries are moderately
// selective and exits are comparatively tight. We size positions by recent
// hourly volatility under a 20% per-name cap (harness cap is 25%) and an 80%
// gross-exposure cap, pyramid once (+6% max) into a position already +2% and
// still trending, and we leave through explicit risk exits: a
// volatility-scaled hard stop (2.5-3.5%), a volatility-scaled trailing stop
// (2-3% below the peak) once a trade is +1.5% in profit,
// a trend-break exit, a half-size profit trim at +4%, and a max-hold rotation.
// If the market offers no trend at all, small 3% "probe" trades in the
// least-weak symbol keep the entry above the 8-trade guardrail at tiny cost.
// Portfolio drawdown from peak equity shrinks, then blocks, new entries.
// No randomness, no clock, no network, no hardcoded prices: every number
// below is a strategy parameter, and all prices come from the harness bars.

import { createInterface } from "node:readline";

type SymbolInfo = { symbol: string; mint: string; price_scale: number; qty_scale: number };
type Bar = {
  symbol: string; t: number; o: string; h: string; l: string; c: string;
  v: string | null; o_depth: string[]; c_depth: string[];
};
type Fill = {
  client_id: string; symbol: string; side: string; status: string;
  reason: string | null; decided_bar: number; fill_bar: number;
  price: string; qty: string; notional_quote_units: string; fee_quote_units: string;
};
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
type Hello = {
  type: "hello"; protocol: string; seed: string; symbols: SymbolInfo[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
};
type Batch = { type: "batch"; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- strategy parameters (fractions, not percents) ----
const FAST = 6;
const SLOW = 18;
const MAX_POSITIONS = 4;
const MAX_NEW_PER_BAR = 2;
const MAX_WEIGHT = 0.2; // per-name cap we impose on ourselves (harness: 0.25)
const MAX_GROSS = 0.8; // total exposure cap; the rest stays in USDC
const ENTRY_SCORE = 0.006; // blended momentum/trend score needed to buy
const TRAIL_ARM = 0.015; // trailing stop arms after +1.5%
const TRIM_AT = 0.04; // sell half at +4%
const MAX_HOLD_BARS = 36;
const PROBE_WEIGHT = 0.03;
const PROBE_HOLD_BARS = 3;
const MAX_SLIPPAGE_BPS = 100;

const info = new Map<string, SymbolInfo>();
const closes = new Map<string, number[]>();
const ranges = new Map<string, number[]>(); // (high-low)/close per bar
let warmupBars = 0;
let quoteScale = 6;
let minNotional = 1_000_000n;
let maxOrdersPerBar = 16;

let filledTrades = 0;
let lastOrderBar = -100; // seq of the last batch on which we sent any order
let peakEquity = 0;
const peakClose = new Map<string, number>(); // per open position, for the trailing stop
const heldSince = new Map<string, number>(); // seq when a position was first seen
const trimmed = new Set<string>(); // symbols already half-trimmed this episode
const added = new Set<string>(); // symbols already pyramided into this episode
const probeSymbol = new Map<string, number>(); // symbol -> seq the probe was decided
const cooldownUntil = new Map<string, number>(); // symbol -> seq before which we will not re-buy

function scaled(raw: string, scale: number): number {
  return Number(BigInt(raw)) / 10 ** scale;
}

function ema(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

function momentum(values: number[], bars: number): number {
  if (values.length <= bars) return 0;
  const then = values[values.length - 1 - bars];
  return then > 0 ? values[values.length - 1] / then - 1 : 0;
}

function hourlyVol(values: number[], lookback: number): number {
  const n = Math.min(lookback, values.length - 1);
  if (n < 4) return 0.008;
  const rets: number[] = [];
  for (let i = values.length - n; i < values.length; i++) {
    if (values[i - 1] > 0) rets.push(Math.log(values[i] / values[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

type Signal = {
  symbol: string; close: number; score: number; mom3: number; mom6: number;
  mom12: number; fast: number; slow: number; vol: number; range: number;
};

function signalFor(symbol: string): Signal | null {
  const cs = closes.get(symbol);
  // The final window may arrive with no warm-up at all, so indicators adapt
  // to however much history exists instead of waiting for a full slow EMA.
  if (!cs || cs.length < 20) return null;
  const close = cs[cs.length - 1];
  const fast = ema(cs.slice(-40), FAST);
  const slow = ema(cs.slice(-60), SLOW);
  const mom12 = momentum(cs, Math.min(12, cs.length - 1));
  const mom24 = momentum(cs, Math.min(24, cs.length - 1));
  const trend = slow > 0 ? fast / slow - 1 : 0;
  const rs = ranges.get(symbol) ?? [];
  const range = rs.length ? rs.slice(-14).reduce((a, b) => a + b, 0) / Math.min(14, rs.length) : 0.01;
  return {
    symbol, close,
    score: 0.45 * mom12 + 0.3 * mom24 + 0.25 * trend * 4,
    mom3: momentum(cs, 3), mom6: momentum(cs, 6), mom12,
    fast, slow, vol: hourlyVol(cs, 24), range,
  };
}

function decide(batch: Batch): Order[] {
  const seq = batch.seq;
  for (const f of batch.fills) if (f.status === "filled") filledTrades++;
  if (seq < warmupBars) return []; // warm-up: learn the bars, never order

  const equity = scaled(batch.account.equity_quote_units, quoteScale);
  const cash = scaled(batch.account.cash_quote_units, quoteScale);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, Position>();
  for (const p of batch.account.positions) if (BigInt(p.qty) > 0n) held.set(p.symbol, p);
  // Forget episode state for positions that are gone.
  for (const sym of [...heldSince.keys()]) {
    if (!held.has(sym)) {
      heldSince.delete(sym); peakClose.delete(sym); trimmed.delete(sym); added.delete(sym); probeSymbol.delete(sym);
    }
  }
  for (const sym of held.keys()) if (!heldSince.has(sym)) heldSince.set(sym, seq);

  const signals = new Map<string, Signal>();
  for (const sym of info.keys()) {
    const s = signalFor(sym);
    if (s) signals.set(sym, s);
  }

  const orders: Order[] = [];
  const soldThisBar = new Set<string>();

  // ---- exits first: risk rules outrank entries ----
  for (const [sym, pos] of held) {
    const sig = signals.get(sym);
    const meta = info.get(sym);
    if (!sig || !meta) continue;
    const qtyTokens = scaled(pos.qty, meta.qty_scale);
    const cost = scaled(pos.cost_quote_units, quoteScale);
    const avgCost = qtyTokens > 0 ? cost / qtyTokens : 0;
    const pnl = avgCost > 0 ? sig.close / avgCost - 1 : 0;
    const peak = Math.max(peakClose.get(sym) ?? sig.close, sig.close);
    peakClose.set(sym, peak);
    const heldBars = seq - (heldSince.get(sym) ?? seq);
    const isProbe = probeSymbol.has(sym);

    // Volatility-scaled exits: a quiet name gets a tight stop, a wild name
    // gets room, both bounded so one bar cannot ruin the book.
    const hardStop = -Math.min(0.035, Math.max(0.025, 4 * sig.vol));
    const trailGap = Math.min(0.03, Math.max(0.02, 3 * sig.vol));
    let exit = false;
    let cooldown = 4;
    if (pnl <= hardStop) { exit = true; cooldown = 8; }
    else if (avgCost > 0 && peak / avgCost - 1 >= TRAIL_ARM && sig.close <= peak * (1 - trailGap)) exit = true;
    else if (heldBars >= 4 && sig.fast < sig.slow * 0.998 && sig.mom6 < -0.005) exit = true;
    else if (heldBars >= 3 && sig.score < -0.01) exit = true;
    else if (heldBars >= MAX_HOLD_BARS && pnl < 0.01) exit = true;
    else if (isProbe && heldBars >= PROBE_HOLD_BARS && pnl < 0.02) exit = true;

    if (exit) {
      orders.push({ side: "sell", client_id: `x${seq}-${sym}`, symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      soldThisBar.add(sym);
      cooldownUntil.set(sym, seq + cooldown);
    } else if (pnl >= TRIM_AT && !trimmed.has(sym) && BigInt(pos.qty) > 2n) {
      const half = (BigInt(pos.qty) / 2n).toString();
      orders.push({ side: "sell", client_id: `t${seq}-${sym}`, symbol: sym, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
      trimmed.add(sym);
      soldThisBar.add(sym); // do not also buy it back this bar
    }
  }

  // ---- entries: strongest up-trends only, vol-sized, capped ----
  const openAfterExits = [...held.keys()].filter((s) => !soldThisBar.has(s)).length;
  let gross = 0;
  for (const [sym, pos] of held) {
    if (soldThisBar.has(sym)) continue;
    const meta = info.get(sym);
    const sig = signals.get(sym);
    if (meta && sig) gross += (scaled(pos.qty, meta.qty_scale) * sig.close) / Math.max(equity, 1);
  }

  const sizeScale = drawdown > 0.15 ? 0 : drawdown > 0.08 ? 0.5 : 1;
  const candidates = [...signals.values()]
    .filter((s) => !held.has(s.symbol) && !soldThisBar.has(s.symbol))
    .filter((s) => seq >= (cooldownUntil.get(s.symbol) ?? 0))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  // Market regime: SOL is the beta here. No new longs while SOL's own trend
  // is down or the median symbol is still falling — probes aside.
  const sol = signals.get("SOL");
  const scores = [...signals.values()].map((s) => s.score).sort((a, b) => a - b);
  const medianScore = scores.length ? scores[Math.floor(scores.length / 2)] : 0;
  const marketOk = (!sol || sol.mom12 > -0.01) && medianScore > -0.002;

  let slots = Math.min(MAX_POSITIONS - openAfterExits, MAX_NEW_PER_BAR);
  let cashLeft = cash;

  // Pyramid once into a proven winner (+2% and still trending): in a real
  // 72h uptrend this is how a long-only book can outrun buy-and-hold, while
  // the per-name and gross caps keep the added risk bounded.
  if (sizeScale > 0 && marketOk) {
    for (const [sym, pos] of held) {
      if (soldThisBar.has(sym) || added.has(sym) || trimmed.has(sym) || probeSymbol.has(sym)) continue;
      const meta = info.get(sym);
      const sig = signals.get(sym);
      if (!meta || !sig) continue;
      const qtyTokens = scaled(pos.qty, meta.qty_scale);
      const avgCost = qtyTokens > 0 ? scaled(pos.cost_quote_units, quoteScale) / qtyTokens : 0;
      const pnl = avgCost > 0 ? sig.close / avgCost - 1 : 0;
      const currentWeight = (qtyTokens * sig.close) / Math.max(equity, 1);
      if (!(pnl >= 0.02 && sig.score > ENTRY_SCORE && sig.mom3 > 0)) continue;
      const addWeight = Math.min(0.06, MAX_WEIGHT - currentWeight, MAX_GROSS - gross) * sizeScale;
      if (addWeight < 0.03) continue;
      const notional = Math.min(equity * addWeight, cashLeft * 0.98);
      const units = BigInt(Math.floor(notional * 10 ** quoteScale));
      if (units < minNotional) continue;
      orders.push({ side: "buy", client_id: `a${seq}-${sym}`, symbol: sym, notional_quote_units: units.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      added.add(sym);
      gross += addWeight;
      cashLeft -= notional;
    }
  }

  if (sizeScale > 0 && marketOk) {
    for (const s of candidates) {
      if (slots <= 0 || orders.length >= maxOrdersPerBar) break;
      const trendUp = s.fast > s.slow && s.close > s.slow;
      if (!(s.score > ENTRY_SCORE && s.mom12 > 0.004 && trendUp && s.mom3 > -0.004)) continue;
      if (s.vol > 0.02) continue; // hourly vol above 2%: too wild to size into
      // Inverse-vol sizing around a 0.65% hourly-vol reference, hard-capped.
      let weight = 0.16 * (0.0065 / Math.max(s.vol, 0.0035));
      weight = Math.min(MAX_WEIGHT, Math.max(0.08, weight)) * sizeScale;
      weight = Math.min(weight, MAX_GROSS - gross);
      if (weight < 0.05) continue;
      const notional = Math.min(equity * weight, cashLeft * 0.98);
      const units = BigInt(Math.floor(notional * 10 ** quoteScale));
      if (units < minNotional) continue;
      orders.push({ side: "buy", client_id: `b${seq}-${s.symbol}`, symbol: s.symbol, notional_quote_units: units.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      gross += weight;
      cashLeft -= notional;
      slots--;
    }
  }

  // ---- guardrail probe: a dead market must not leave us under 8 trades ----
  const tradableBars = seq - warmupBars + 1;
  // Probes wait out a broad crash unless the trade-count guardrail is
  // becoming urgent (plenty of bars gone, still under 10 fills).
  const probeCalm = medianScore > -0.02 || tradableBars >= 40;
  if (
    orders.length === 0 && held.size === 0 && filledTrades < 10 && probeCalm &&
    tradableBars >= 6 && seq - lastOrderBar >= 8 && candidates.length > 0
  ) {
    const s = candidates.find((c) => c.mom3 > -0.015 && c.vol <= 0.02);
    if (s) {
      const notional = Math.min(equity * PROBE_WEIGHT, cash * 0.98);
      const units = BigInt(Math.floor(notional * 10 ** quoteScale));
      if (units >= minNotional) {
        orders.push({ side: "buy", client_id: `p${seq}-${s.symbol}`, symbol: s.symbol, notional_quote_units: units.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        probeSymbol.set(s.symbol, seq);
      }
    }
  }

  if (orders.length > 0) lastOrderBar = seq;
  return orders.slice(0, maxOrdersPerBar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text) as Hello | Batch | { type: string; seq: number };
  if (msg.type === "hello") {
    const hello = msg as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    quoteScale = hello.capital.quote_scale;
    minNotional = BigInt(hello.fees.min_notional_quote_units);
    maxOrdersPerBar = hello.caps.max_orders_per_bar;
    for (const s of hello.symbols) {
      info.set(s.symbol, s);
      closes.set(s.symbol, []);
      ranges.set(s.symbol, []);
    }
    return;
  }
  if (msg.type === "batch") {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      const meta = info.get(bar.symbol);
      if (!meta) continue;
      const close = scaled(bar.c, meta.price_scale);
      const high = scaled(bar.h, meta.price_scale);
      const low = scaled(bar.l, meta.price_scale);
      const cs = closes.get(bar.symbol) ?? [];
      cs.push(close);
      if (cs.length > 240) cs.shift();
      closes.set(bar.symbol, cs);
      const rs = ranges.get(bar.symbol) ?? [];
      rs.push(close > 0 ? (high - low) / close : 0);
      if (rs.length > 60) rs.shift();
      ranges.set(bar.symbol, rs);
    }
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    return;
  }
  // "done": nothing to reply; stdin closing ends the process.
});
