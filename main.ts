// Hourly Solana bot (Dec 26 sprint), written for this entry.
//
// Idea, chosen after backtesting many variants on the dev window, on rolling
// 72h sub-windows (the final's length, cold-started), and on a mirrored
// (sign-flipped) copy of the dev path so an up-market is tested too:
//   - Momentum chasing whipsawed badly in both directions and paid ~15bps
//     a side in fees/slippage/impact, so it was dropped.
//   - What survived: a modest equal-weight core basket (always invested,
//     captures a rising final window, guarantees trade count) plus a
//     mean-reversion "dip sleeve" per symbol that only adds after a real
//     pullback and is removed after a real rebound. Cash is the default
//     for the rest, which is what beats buy-and-hold in a falling window.
// Rebalancing is infrequent (every 8 bars) with a deadband, because the
// fee drag of hourly churn ate every faster variant in testing.
//
// Deterministic: no clock, no randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';

const CORE = 0.30;          // total core-basket weight across all symbols
const SLEEVE = 0.12;        // extra weight for one symbol while its dip is on
const MAX_TOTAL = 0.95;     // never target more than this fraction invested
const MAX_PER_SYMBOL = 0.24; // under the 25% cap, with headroom for drift
const REBALANCE_EVERY = 8;  // bars between decisions
const SLIPPAGE_BPS = 100;   // generous bound; modelled cost is far below it

const closes = new Map<string, number[]>();
const sleeveOn = new Map<string, boolean>();

function ret(h: number[], n: number): number | null {
  if (h.length <= n) return null;
  return h[h.length - 1] / h[h.length - 1 - n] - 1;
}

await runBars({
  onBatch(state, batch) {
    // Record this bar's closes first: decisions use data up to now and
    // fill at the next bar's open (latency_bars = 1).
    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      if (!sym) continue;
      const px = Number(BigInt(bar.c)) / 10 ** sym.price_scale;
      const h = closes.get(bar.symbol) ?? [];
      h.push(px);
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    // Anchor the cadence to the first tradable bar, not to seq 0: if the
    // final window ever ships warm-up bars, the core basket must still be
    // bought on the first bar trading opens, not up to 7 bars late.
    if ((state.seq - state.warmupBars) % REBALANCE_EVERY !== 0) return [];

    const symbols = [...state.symbols.keys()];
    if (symbols.length === 0) return [];
    const equity = Number(state.equity) / 1e6;
    if (!(equity > 0)) return [];
    const coreEach = CORE / symbols.length;

    // Update dip sleeves from multi-horizon pullbacks. A sleeve turns on
    // only after a material drop and off only after a material rebound;
    // in between it simply persists, which keeps turnover low.
    const targets = new Map<string, number>();
    for (const symbol of symbols) {
      const h = closes.get(symbol) ?? [];
      const r6 = ret(h, 6);
      const r12 = ret(h, 12);
      const r24 = ret(h, 24);
      let on = sleeveOn.get(symbol) ?? false;
      if ((r24 !== null && r24 < -0.04) || (r12 !== null && r12 < -0.035) || (r6 !== null && r6 < -0.03)) {
        on = true;
      } else if ((r24 !== null && r24 > 0.04) || (r12 !== null && r12 > 0.04)) {
        on = false;
      }
      sleeveOn.set(symbol, on);
      targets.set(symbol, Math.min(MAX_PER_SYMBOL, coreEach + (on ? SLEEVE : 0)));
    }

    // Scale down proportionally if every dip fires at once.
    let total = 0;
    for (const v of targets.values()) total += v;
    const scale = total > MAX_TOTAL ? MAX_TOTAL / total : 1;

    const orders = [];
    let cashLeft = Number(state.cash) / 1e6;
    // Sells first in the list (their proceeds do not fund same-reply buys,
    // so buys are sized against cash on hand only).
    const deltas: { symbol: string; delta: number; cur: number }[] = [];
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const cur = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
      const target = (targets.get(symbol) ?? 0) * scale * equity;
      deltas.push({ symbol, delta: target - cur, cur });
    }
    deltas.sort((a, b) => a.delta - b.delta);

    for (const { symbol, delta, cur } of deltas) {
      const threshold = Math.max(25, Math.min(0.04 * equity, 0.3 * Math.max(cur, cur + delta)));
      if (Math.abs(delta) <= threshold) continue;
      if (delta < 0) {
        const pos = state.positions.get(symbol);
        if (!pos || pos.qty === 0n || cur <= 0) continue;
        const frac = Math.min(1, -delta / cur);
        const qty = (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
        if (qty > 0n) orders.push({ side: 'sell' as const, symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      } else {
        const room = Number(state.weightRoom(symbol)) / 1e6;
        const spend = Math.min(delta, cashLeft * 0.99, room);
        if (spend < 10) continue;
        cashLeft -= spend;
        orders.push({
          side: 'buy' as const,
          symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
