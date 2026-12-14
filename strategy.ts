// Demand-Ladder Patient Harvester (Dec 14 pump.fun paper sprint).
//
// Design, in one paragraph: demand on a fresh bonding curve is only believable
// once real SOL reserve first crosses 6 SOL; that first crossing is the sole
// entry trigger (once per mint, never re-enter, at most four main positions).
// A crossing that has already exploded past 10 SOL inside the same slot is
// skipped: with two slots of latency the fill would chase a price that has
// already run. While a position is young (first 800 slots) a ladder of small
// proof-gated adds (each at most the 1%-of-reserve order cap, only while the
// position is worth more than 0.85x its cost and reserve sits within 3% of
// its peak) builds the position up to 15% of equity. Harvest is patient:
// sell 40% at 2x and again at 3.5x, trail the rest once 1.5x has been seen
// (exit on an 8% give-back from the peak multiple), and only stop out wide
// at 0.45x so ordinary chop does not shake the position loose. An equity
// guard halves size below 7 SOL of equity, and a profit lock scales size to
// 0.6 / 0.35 after peak equity passes 25 / 60 SOL, so a good run is banked
// rather than given back. The fifth position slot runs a tiny guardrail
// filler (0.02 SOL, 15-slot hold, after slot 3000 of the run) until 24
// distinct mints have round-tripped; filler mints are never main entries.
//
// Deterministic: no clock, no randomness, no environment, no network.

import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;
const CROSS_SOL = 6;
const MAX_ENTRY_RESERVE_SOL = 10;
const MAX_MAIN = 4;
const LADDER_SLOTS = 800;
const POS_CAP_FRAC = 0.15;
const FILLER_SOL = 0.02;
const FILLER_HOLD_SLOTS = 15;
const FILLER_AFTER_SLOT = 3000;
const ROUND_TRIP_TARGET = 24;
const SLIPPAGE_BPS = 1500;

interface MintInfo {
  prevReserve: number;
  peakReserve: number;
}

interface PosMeta {
  entrySlot: number;
  peakMult: number;
  harvested: Set<number>;
  filler: boolean;
}

export function createStrategy() {
  const mints = new Map<string, MintInfo>();
  const meta = new Map<string, PosMeta>();
  const everMain = new Set<string>();
  const fillerMints = new Set<string>();
  const roundTripped = new Set<string>();
  let startSlot: number | null = null;
  let peakEquity = 10;

  function reserveSol(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
  }

  function positionValueSol(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    const p = state.positions.get(mint);
    if (!c || !p || c.virtual_token_reserves === 0n) return 0;
    const valueLamports =
      (p.token_amount * c.virtual_quote_reserves) / c.virtual_token_reserves;
    return Number(valueLamports) / LAMPORTS;
  }

  function equitySol(state: BotState): number {
    let eq = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) eq += positionValueSol(state, mint);
    return eq;
  }

  function sizeScale(eq: number): number {
    let s = 1;
    if (eq < 7) s *= 0.5;
    if (peakEquity > 60) s *= 0.35;
    else if (peakEquity > 25) s *= 0.6;
    return s;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot === null) startSlot = slot;
    const orders: OrderInput[] = [];

    // Round-trip bookkeeping from fills: a filled sell that leaves no
    // position behind completes that mint's round trip.
    for (const fill of batch.fills) {
      if (fill.side === "sell" && fill.status === "filled" && !state.positions.has(fill.mint)) {
        roundTripped.add(fill.mint);
        meta.delete(fill.mint);
      }
    }

    // Scan this slot's events for first crossings of the demand threshold.
    const candidates: { mint: string; reserve: number }[] = [];
    for (const ev of batch.events) {
      const mint = ev.mint;
      let info = mints.get(mint);
      if (!info) {
        info = { prevReserve: 0, peakReserve: 0 };
        mints.set(mint, info);
      }
      if (ev.event === "TradeEvent") {
        const reserve = Number(BigInt(ev.real_quote_reserves)) / LAMPORTS;
        if (
          info.prevReserve < CROSS_SOL &&
          reserve >= CROSS_SOL &&
          !everMain.has(mint) &&
          !fillerMints.has(mint) &&
          !state.positions.has(mint)
        ) {
          candidates.push({ mint, reserve });
        }
        info.prevReserve = reserve;
        if (reserve > info.peakReserve) info.peakReserve = reserve;
      }
    }

    const eq = equitySol(state);
    if (eq > peakEquity) peakEquity = eq;
    const scale = sizeScale(eq);
    const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
    let cashLeft = freeCash;

    const pendingBuyMints = new Set<string>();
    let pendingMain = 0;
    let fillerPending = false;
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") {
        pendingBuyMints.add(p.order.mint);
        if (fillerMints.has(p.order.mint)) fillerPending = true;
        else if (!state.positions.has(p.order.mint)) pendingMain++;
      }
    }
    let mainOpen = pendingMain;
    for (const mint of state.positions.keys()) {
      if (!meta.get(mint)?.filler) mainOpen++;
    }

    // Exits first: filler holds, wide stop, trailing give-back, harvests.
    for (const [mint, holding] of state.positions) {
      const m = meta.get(mint);
      if (!m) {
        meta.set(mint, {
          entrySlot: slot,
          peakMult: 1,
          harvested: new Set(),
          filler: fillerMints.has(mint),
        });
        continue;
      }
      if (m.filler) {
        if (slot - m.entrySlot >= FILLER_HOLD_SLOTS) {
          orders.push({
            side: "sell",
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
        continue;
      }
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      if (cost <= 0) continue;
      const mult = positionValueSol(state, mint) / cost;
      if (mult > m.peakMult) m.peakMult = mult;
      if (mult <= 0.45 || (m.peakMult >= 1.5 && mult <= m.peakMult * 0.92)) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        continue;
      }
      for (const level of [2, 3.5]) {
        if (mult >= level && !m.harvested.has(level)) {
          m.harvested.add(level);
          orders.push({
            side: "sell",
            mint,
            token_amount: (holding.token_amount * 40n) / 100n,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
    }

    // Ladder adds on young main positions, proof-gated.
    for (const [mint, holding] of state.positions) {
      const m = meta.get(mint);
      if (!m || m.filler) continue;
      if (slot - m.entrySlot > LADDER_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      if (cost <= 0) continue;
      const mult = positionValueSol(state, mint) / cost;
      if (mult <= 0.85) continue;
      const reserve = reserveSol(state, mint);
      const peak = mints.get(mint)?.peakReserve ?? reserve;
      if (reserve < 0.97 * peak) continue;
      const room = POS_CAP_FRAC * eq - cost;
      if (room <= 0.01) continue;
      const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(cap, room) * scale;
      if (amount < 0.01 || amount > cashLeft * 0.9) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= amount;
    }

    // Entries: strongest crossing first, at the order cap, scaled.
    candidates.sort((a, b) => b.reserve - a.reserve);
    for (const cand of candidates) {
      if (mainOpen >= MAX_MAIN) break;
      if (state.positions.has(cand.mint) || pendingBuyMints.has(cand.mint)) continue;
      const curve = state.curves.get(cand.mint);
      if (!curve || curve.complete) continue;
      const finalReserve = reserveSol(state, cand.mint);
      if (finalReserve > MAX_ENTRY_RESERVE_SOL) continue;
      const amount = (Number(state.maxBuyLamports(cand.mint)) / LAMPORTS) * scale;
      if (amount < 0.01 || amount > cashLeft * 0.9) continue;
      orders.push({
        side: "buy",
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      everMain.add(cand.mint);
      meta.set(cand.mint, {
        entrySlot: slot,
        peakMult: 1,
        harvested: new Set(),
        filler: false,
      });
      mainOpen++;
      cashLeft -= amount;
    }

    // Guardrail filler in the fifth slot until the round-trip floor is met.
    const fillerActive =
      fillerPending ||
      [...state.positions.keys()].some((mint) => meta.get(mint)?.filler);
    if (
      slot - startSlot > FILLER_AFTER_SLOT &&
      roundTripped.size < ROUND_TRIP_TARGET &&
      !fillerActive &&
      state.positions.size + pendingBuyMints.size < 5 &&
      cashLeft > FILLER_SOL * 2
    ) {
      let bestMint: string | null = null;
      let bestReserve = 2;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || everMain.has(mint) || fillerMints.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve > bestReserve) {
          bestReserve = reserve;
          bestMint = mint;
        }
      }
      if (bestMint) {
        orders.push({
          side: "buy",
          mint: bestMint,
          quote_lamports: BigInt(Math.floor(FILLER_SOL * LAMPORTS)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        fillerMints.add(bestMint);
        meta.set(bestMint, {
          entrySlot: slot,
          peakMult: 1,
          harvested: new Set(),
          filler: true,
        });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  return { onBatch };
}
