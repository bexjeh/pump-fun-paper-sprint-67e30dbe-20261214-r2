// Dip-bounce recycler for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Liquid coins that fell to 50-70% of their trailing peak and bounced at
// least 5% off the dip low, with recent flow leaning buy, tend to keep
// recovering. Enter with one SOL, pyramid adds toward a five-SOL target
// while liquidation-value gain stays above -10%, harvest at +25% and
// recycle into the next dip. A -12% stop, a trailing giveback armed at
// +20%, a stall harvest and a maximum hold bound the tail. The bot is
// deterministic across hello, batch, orders and slot: it reads no clock,
// no environment and no randomness.
import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_REAL_SOL = 13;
const DIP_LO = 0.5;
const DIP_HI = 0.7;
const BOUNCE = 1.05;
const PEAK_WINDOW = 1500;
const ENTRY_SOL = 1.0;
const TARGET_SOL = 5.0;
const ADD_MIN_GAIN = -0.1;
const TAKE_PROFIT = 0.25;
const STOP_LOSS = 0.12;
const TRAIL_ARM = 0.2;
const TRAIL_DROP = 0.12;
const STALL_SLOTS = 200;
const STALL_MIN_GAIN = 0.1;
const MAX_HOLD = 1200;
const COOLDOWN = 150;
const RESERVE_SOL = 0.02;
const CAP_FRACTION = 0.97;
const MIN_ORDER_SOL = 0.008;

interface Reserves {
  virtual_quote_reserves: bigint;
  virtual_token_reserves: bigint;
  real_quote_reserves: bigint;
}
interface PositionMeta {
  opened: number;
  bestGain: number;
  bestSlot: number;
}

const priceHist = new Map<string, { slot: number; price: number }[]>();
const flowHist = new Map<string, { buy: boolean; sol: number }[]>();
const meta = new Map<string, PositionMeta>();
const coolUntil = new Map<string, number>();

// What selling the whole holding into the curve returns, capped at the
// real reserve and haircut for the curve fee, over what it cost.
function liquidationGain(state: BotState, marks: Map<string, Reserves>, mint: string): number | null {
  const holding = state.positions.get(mint);
  if (!holding) return null;
  const res = marks.get(mint) ?? state.curves.get(mint);
  if (!res) return null;
  const tokens = Number(holding.token_amount);
  const cost = Number(holding.cost_lamports);
  if (!(tokens > 0) || !(cost > 0)) return null;
  const vq = Number(res.virtual_quote_reserves);
  const vt = Number(res.virtual_token_reserves);
  const rq = Number(res.real_quote_reserves);
  if (!(vt > 0) || !(vq > 0)) return null;
  let out = (tokens * vq) / (vt + tokens);
  if (out > rq) out = rq;
  return (out * (1 - 125 / 10000)) / cost - 1;
}

function dipSignal(mint: string): boolean {
  const pts = priceHist.get(mint);
  if (!pts || pts.length < 3) return false;
  let peakAt = 0;
  for (let i = 1; i < pts.length; i++) if (pts[i].price > pts[peakAt].price) peakAt = i;
  if (peakAt >= pts.length - 1) return false;
  const peak = pts[peakAt].price;
  if (!(peak > 0)) return false;
  let low = Infinity;
  for (let i = peakAt + 1; i < pts.length; i++) if (pts[i].price < low) low = pts[i].price;
  const cur = pts[pts.length - 1].price;
  const lowRatio = low / peak;
  const curRatio = cur / peak;
  if (lowRatio < DIP_LO || lowRatio > DIP_HI) return false;
  if (curRatio < DIP_LO || curRatio > DIP_HI) return false;
  if (cur < low * BOUNCE) return false;
  const flow = flowHist.get(mint);
  if (!flow || flow.length === 0) return false;
  const last6 = flow.slice(-6);
  let buys = 0;
  let net = 0;
  for (const f of last6) {
    if (f.buy) { buys += 1; net += f.sol; } else net -= f.sol;
  }
  if (buys < 3 || net < 0) return false;
  return last6[last6.length - 1].buy;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const traded: string[] = [];
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== "TradeEvent") continue;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      if (vt > 0 && vq > 0) {
        let pts = priceHist.get(e.mint);
        if (!pts) { pts = []; priceHist.set(e.mint, pts); }
        pts.push({ slot: e.slot, price: vq / vt });
        const cut = e.slot - PEAK_WINDOW;
        let drop = 0;
        while (drop < pts.length && pts[drop].slot < cut) drop += 1;
        if (drop > 0) pts.splice(0, drop);
        let flow = flowHist.get(e.mint);
        if (!flow) { flow = []; flowHist.set(e.mint, flow); }
        flow.push({ buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL });
        if (flow.length > 24) flow.shift();
      }
      if (!seen.has(e.mint)) { seen.add(e.mint); traded.push(e.mint); }
    }

    for (const f of batch.fills) {
      if (f.side === "buy" && f.status === "filled" && !meta.has(f.mint)) {
        meta.set(f.mint, { opened: f.slot, bestGain: -Infinity, bestSlot: f.slot });
      }
      if (f.side === "sell" && f.status === "filled" && !state.positions.has(f.mint)) {
        meta.delete(f.mint);
        coolUntil.set(f.mint, f.slot + COOLDOWN);
      }
    }
    for (const mint of state.positions.keys()) {
      if (!meta.has(mint)) meta.set(mint, { opened: batch.slot, bestGain: -Infinity, bestSlot: batch.slot });
    }

    const marks = new Map<string, Reserves>();
    for (const m of batch.marks) {
      marks.set(m.mint, {
        virtual_quote_reserves: BigInt(m.virtual_quote_reserves),
        virtual_token_reserves: BigInt(m.virtual_token_reserves),
        real_quote_reserves: BigInt(m.real_quote_reserves),
      });
    }

    const orders: OrderInput[] = [];
    const tx = Number(state.txFeeLamports()) / SOL;
    let budget = Number(state.freeCashLamports()) / SOL - RESERVE_SOL;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const exiting = new Set<string>();
    const hasPending = (mint: string, side: string): boolean => {
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === side) return true;
      }
      return false;
    };

    // Exits: harvest, stop, trailing giveback, stall, maximum hold.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (hasPending(mint, "sell")) { exiting.add(mint); continue; }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const gain = liquidationGain(state, marks, mint);
      if (gain === null) continue;
      const m = meta.get(mint);
      if (m && gain > m.bestGain) { m.bestGain = gain; m.bestSlot = batch.slot; }
      const held = m ? batch.slot - m.opened : 0;
      const trailing = m !== undefined && m.bestGain >= TRAIL_ARM && gain <= m.bestGain - TRAIL_DROP;
      const stalled =
        m !== undefined && batch.slot - m.bestSlot >= STALL_SLOTS && gain > STALL_MIN_GAIN && held >= STALL_SLOTS;
      const harvest = gain >= TAKE_PROFIT;
      const stopped = gain <= -STOP_LOSS;
      const expired = held >= MAX_HOLD;
      if (harvest || stopped || trailing || expired || stalled) {
        orders.push({ side: "sell", mint, token_amount: holding.token_amount, max_slippage_bps: 3000 });
        exiting.add(mint);
        budget -= tx;
      }
    }

    // Pyramid adds toward the target while the dip is still alive.
    for (const mint of state.positions.keys()) {
      if (orders.length >= maxOrders) break;
      if (exiting.has(mint) || hasPending(mint, "sell")) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const holding = state.positions.get(mint);
      if (!holding) continue;
      const filled = Number(holding.cost_lamports) / SOL;
      let pendingBuy = 0;
      for (const p of state.pending.values()) {
        if (p.order.side === "buy" && p.order.mint === mint) pendingBuy += Number(BigInt(p.order.quote_lamports)) / SOL;
      }
      const gain = liquidationGain(state, marks, mint);
      if (gain === null || gain < ADD_MIN_GAIN) continue;
      const committed = filled + pendingBuy;
      if (committed >= TARGET_SOL) continue;
      const cap = (Number(state.maxBuyLamports(mint)) / SOL) * CAP_FRACTION;
      let amount = Math.min(cap, TARGET_SOL - committed, budget - tx);
      if (amount < MIN_ORDER_SOL) continue;
      amount = Math.floor(amount * SOL) / SOL;
      if (amount < MIN_ORDER_SOL) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: BigInt(Math.round(amount * SOL)),
        max_slippage_bps: 10000,
      });
      budget -= amount + tx;
    }

    // Fresh dip-bounce entries on coins that traded in this batch.
    let committedCount = state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= maxOrders || committedCount >= Math.min(5, state.hello.caps.max_open_positions)) break;
      const curve = state.curves.get(mint);
      if (!curve || Number(curve.real_quote_reserves) / SOL < MIN_REAL_SOL) continue;
      if (!dipSignal(mint)) continue;
      if (state.positions.has(mint) || hasPending(mint, "buy") || hasPending(mint, "sell")) continue;
      const cool = coolUntil.get(mint);
      if (cool !== undefined && batch.slot < cool) continue;
      if (curve.complete) continue;
      const cap = (Number(state.maxBuyLamports(mint)) / SOL) * CAP_FRACTION;
      let amount = Math.min(ENTRY_SOL, cap, budget - tx);
      if (amount < MIN_ORDER_SOL) continue;
      amount = Math.floor(amount * SOL) / SOL;
      if (amount < MIN_ORDER_SOL) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: BigInt(Math.round(amount * SOL)),
        max_slippage_bps: 500,
      });
      budget -= amount + tx;
      committedCount += 1;
    }

    return orders;
  },
});
