// Local replay simulator for the Demand-Ladder Patient Harvester.
//
// Approximation of the pumpfun-replay/v2 harness over the kit's frozen 24h
// dev dataset: batches grouped by slot, orders decided on slot s fill at
// s + 2 against the latest known curve, 1.25% total fee (95 + 30 bps),
// 0.000105 SOL tx fee per filled order, buy cap 1% of real reserve per mint
// per batch, at most 5 open positions, complete curves reject buys and
// close held positions at the last mark, everything flattened at the end.
//
// Usage: node tools/sim.ts <dataset-events-dir>
// Prints one JSON line: full 24h result, four independent 6h slice results,
// and the equity-delta slices of the full run. Deterministic: reruns are
// byte-identical.

import { readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { BotState } from "../vendor/makefun-bot.ts";
import type { Batch, Fill, Hello } from "../vendor/makefun-bot.ts";
import { createStrategy } from "../strategy.ts";

const LAMPORTS = 1_000_000_000;
const FEE_KEEP = 0.9875;
const TX_FEE_SOL = 0.000105;
const LATENCY = 2;

interface RawEvent {
  event: string;
  mint: string;
  slot: number;
  chain_seq?: number;
  [key: string]: unknown;
}

function loadBatches(dir: string): { slot: number; events: RawEvent[] }[] {
  const events: RawEvent[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".ndjson.gz")) continue;
    const text = gunzipSync(readFileSync(`${dir}/${name}`)).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line) continue;
      const ev = JSON.parse(line) as RawEvent;
      if (ev.event === "TradeEvent" || ev.event === "CreateEvent" || ev.event === "CompleteEvent") {
        events.push(ev);
      }
    }
  }
  events.sort((a, b) => a.slot - b.slot || (a.chain_seq ?? 0) - (b.chain_seq ?? 0));
  const batches: { slot: number; events: RawEvent[] }[] = [];
  for (const ev of events) {
    const last = batches[batches.length - 1];
    if (last && last.slot === ev.slot) last.events.push(ev);
    else batches.push({ slot: ev.slot, events: [ev] });
  }
  return batches;
}

const HELLO: Hello = {
  type: "hello",
  protocol: "agent-fun/replay/v2",
  seed: "1",
  universe: {
    program: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
    quote: "SOL",
    mayhem: "excluded",
    exclude_cashback: true,
    sample: { hash: "sha256", modulus: 16, residue: 15 },
  },
  capital: { lamports: "10000000000" },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 },
  latency_slots: LATENCY,
  fees: {
    protocol_bps_fallback: 95,
    creator_bps_fallback: 30,
    base_fee_lamports: "5000",
    priority_fee_lamports: "100000",
    failed_tx_bps: 200,
  },
};

interface SimPos {
  tokens: number; // raw token units
  cost: number; // SOL
}

interface Pending {
  fillSlot: number;
  clientId: string;
  side: "buy" | "sell";
  mint: string;
  amount: number; // SOL for buys, raw tokens for sells
}

function run(batches: { slot: number; events: RawEvent[] }[]) {
  const state = new BotState(HELLO);
  const strategy = createStrategy();
  let cash = 10;
  const positions = new Map<string, SimPos>();
  let pending: Pending[] = [];
  const completed = new Set<string>();
  let fills = 0;
  let peakEquity = 10;
  let maxDrawdown = 0;
  const equitySeries: { slot: number; equity: number }[] = [];

  function priceSolPerRaw(mint: string): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) / LAMPORTS;
  }

  function equity(): number {
    let eq = cash;
    for (const [mint, pos] of positions) eq += pos.tokens * priceSolPerRaw(mint) * FEE_KEEP;
    return eq;
  }

  let seq = 0;
  for (const { slot, events } of batches) {
    // Resolve orders whose latency has elapsed, at the latest known curve.
    const fillReports: Fill[] = [];
    const still: Pending[] = [];
    for (const order of pending) {
      if (order.fillSlot > slot) {
        still.push(order);
        continue;
      }
      const curve = state.curves.get(order.mint);
      const price = priceSolPerRaw(order.mint);
      let status: Fill["status"] = "filled";
      let quote = 0;
      let tokens = 0;
      if (!curve || price <= 0 || (order.side === "buy" && curve.complete)) {
        status = "rejected";
      } else if (order.side === "buy") {
        const spend = Math.min(order.amount, cash);
        if (spend < 0.005 || (positions.size >= 5 && !positions.has(order.mint))) {
          status = "rejected";
        } else {
          cash -= spend + TX_FEE_SOL;
          tokens = (spend * FEE_KEEP) / price;
          quote = spend;
          const pos = positions.get(order.mint) ?? { tokens: 0, cost: 0 };
          pos.tokens += tokens;
          pos.cost += spend;
          positions.set(order.mint, pos);
          fills++;
        }
      } else {
        const pos = positions.get(order.mint);
        if (!pos || pos.tokens <= 0) {
          status = "rejected";
        } else {
          tokens = Math.min(order.amount, pos.tokens);
          quote = tokens * price * FEE_KEEP;
          cash += quote - TX_FEE_SOL;
          const frac = tokens / pos.tokens;
          pos.tokens -= tokens;
          pos.cost *= 1 - frac;
          fills++;
          if (pos.tokens <= 1) {
            positions.delete(order.mint);
            completed.add(order.mint);
          }
        }
      }
      fillReports.push({
        client_id: order.clientId,
        mint: order.mint,
        side: order.side,
        status,
        reason: status === "rejected" ? "token_complete" : null,
        decided_slot: order.fillSlot - LATENCY,
        slot,
        quote_lamports: String(Math.floor(quote * LAMPORTS)),
        token_amount: String(Math.floor(tokens)),
        fee_lamports: "0",
        tx_fee_lamports: String(Math.floor(TX_FEE_SOL * LAMPORTS)),
        fee_fallback: false,
      });
    }
    pending = still;

    // Complete events close held positions at the last mark.
    for (const ev of events) {
      if (ev.event === "CompleteEvent" && positions.has(ev.mint)) {
        const pos = positions.get(ev.mint)!;
        cash += pos.tokens * priceSolPerRaw(ev.mint) * FEE_KEEP - TX_FEE_SOL;
        positions.delete(ev.mint);
        completed.add(ev.mint);
        fills++;
      }
    }

    const batch: Batch = {
      type: "batch",
      seq: seq++,
      slot,
      events: events as unknown as Batch["events"],
      marks: [],
      fills: fillReports,
      account: {
        cash_lamports: String(Math.floor(cash * LAMPORTS)),
        positions: [...positions.entries()].map(([mint, pos]) => ({
          mint,
          token_amount: String(Math.floor(pos.tokens)),
          cost_lamports: String(Math.floor(pos.cost * LAMPORTS)),
        })),
      },
    };
    state.applyBatch(batch);

    const eq = equity();
    if (eq > peakEquity) peakEquity = eq;
    if (peakEquity > 0) maxDrawdown = Math.max(maxDrawdown, (peakEquity - eq) / peakEquity);
    equitySeries.push({ slot, equity: eq });

    const orders = state.toOrders(strategy.onBatch(state, batch));
    state.recordOrders(orders);
    // Enforce the 1%-of-reserve buy cap per mint for this batch.
    const buyByMint = new Map<string, number>();
    for (const order of orders) {
      if (order.side === "buy") {
        const cap = Number(state.maxBuyLamports(order.mint)) / LAMPORTS;
        const already = buyByMint.get(order.mint) ?? 0;
        const amount = Number(BigInt(order.quote_lamports)) / LAMPORTS;
        if (already + amount > cap + 1e-9) continue;
        buyByMint.set(order.mint, already + amount);
        pending.push({
          fillSlot: slot + LATENCY,
          clientId: order.client_id,
          side: "buy",
          mint: order.mint,
          amount,
        });
      } else {
        pending.push({
          fillSlot: slot + LATENCY,
          clientId: order.client_id,
          side: "sell",
          mint: order.mint,
          amount: Number(BigInt(order.token_amount)),
        });
      }
    }
  }

  let finalEquity = cash;
  for (const [mint, pos] of positions) {
    finalEquity += pos.tokens * priceSolPerRaw(mint) * FEE_KEEP - TX_FEE_SOL;
    completed.add(mint);
  }

  const start = batches[0]?.slot ?? 0;
  const span = (batches[batches.length - 1]?.slot ?? start) - start;
  const eqAt: number[] = [];
  for (let i = 0; i <= 4; i++) {
    const bound = start + (span * i) / 4;
    let value = 10;
    for (const point of equitySeries) {
      if (point.slot <= bound) value = point.equity;
      else break;
    }
    eqAt.push(value);
  }
  const deltaSlices = [0, 1, 2, 3].map((i) => round3(eqAt[i + 1] - eqAt[i]));

  return {
    net: round3(finalEquity - 10),
    finalEquity: round3(finalEquity),
    maxDrawdownPct: round3(maxDrawdown * 100),
    roundTrips: completed.size,
    fills,
    deltaSlices,
  };
}

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node tools/sim.ts <dataset-events-dir>");
  process.exit(2);
}
const batches = loadBatches(dir);
const full = run(batches);
const start = batches[0].slot;
const span = batches[batches.length - 1].slot - start;
const slices: number[] = [];
for (let i = 0; i < 4; i++) {
  const lo = start + (span * i) / 4;
  const hi = start + (span * (i + 1)) / 4;
  slices.push(run(batches.filter((b) => b.slot >= lo && b.slot < hi)).net);
}
console.log(JSON.stringify({ full, independentSlices: slices }));
