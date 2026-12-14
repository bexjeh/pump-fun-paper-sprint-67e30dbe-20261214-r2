// Dip-bounce recycler for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Idea: liquid coins that have fallen to 50-70% of their trailing peak and
// started bouncing off the dip low, with recent order flow leaning buy, tend
// to keep recovering for a while. Enter small, then pyramid adds up to a
// five-SOL target while the position is no worse than ten percent under
// water on a liquidation-value basis. Harvest at +25%, recycle the capital
// into the next dip, and let a hard stop plus a trailing giveback rule keep
// the tail losses bounded. Every hello, batch, orders and slot decision is
// deterministic: no clock, no randomness, no environment reads.
import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_REAL_SOL = 13;
const DIP_FLOOR = 0.5;
const DIP_CEIL = 0.7;
const BOUNCE = 1.05;
const PEAK_WINDOW_SLOTS = 1500;
const FLOW_WINDOW = 6;
const FLOW_MIN_BUYS = 3;
const ENTRY_SOL = 1.0;
const TARGET_SOL = 5.0;
const ADD_MIN_GAIN = -0.1;
const TAKE_PROFIT = 0.25;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.2;
const TRAIL_DROP = 0.12;
const STALL_SLOTS = 200;
const STALL_MIN_GAIN = 0.1;
const MAX_HOLD_SLOTS = 1200;
const COOLDOWN_SLOTS = 150;
const RESERVE_SOL = 0.02;
const FEE_HAIRCUT = 0.9875;
const SLIPPAGE_BPS = 1000;

interface PricePoint {
  slot: number;
  price: number;
}
interface FlowPoint {
  buy: boolean;
  signedSol: number;
}
interface Track {
  prices: PricePoint[];
  flow: FlowPoint[];
  cooldownUntil: number;
  enteredSlot: number;
  peakGain: number;
}

const tracks = new Map<string, Track>();

function trackOf(mint: string): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { prices: [], flow: [], cooldownUntil: -1, enteredSlot: -1, peakGain: -Infinity };
    tracks.set(mint, t);
  }
  return t;
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

// Mark a holding at what selling it all into the curve would actually
// return, after a fee haircut, rather than at the marginal spot price.
function liquidationGain(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.cost_lamports === 0n) return 0;
  const tokens = Number(holding.token_amount);
  const vQuote = Number(curve.virtual_quote_reserves);
  const vTokens = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vTokens <= 0) return 0;
  const grossOut = (vQuote * tokens) / (vTokens + tokens);
  return (grossOut * FEE_HAIRCUT) / Number(holding.cost_lamports) - 1;
}

function pendingBuys(state: BotState): Map<string, number> {
  const sums = new Map<string, number>();
  for (const p of state.pending.values()) {
    if (p.order.side !== "buy") continue;
    sums.set(p.order.mint, (sums.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)) / SOL);
  }
  return sums;
}

function pendingSells(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === "sell") mints.add(p.order.mint);
  return mints;
}

// Exit rules, all read off the liquidation-value gain: take profit at
// +25% so capital recycles into the next dip instead of riding a runner,
// hard stop at -12%, a trailing giveback once the peak gain armed at
// +20%, a stall harvest for positions still green after 200 slots, and a
// 1200-slot maximum hold so nothing squats on a position slot forever.
function exitReason(state: BotState, mint: string, gain: number, slot: number): string | null {
  void state;
  const t = trackOf(mint);
  const heldSlots = t.enteredSlot >= 0 ? slot - t.enteredSlot : 0;
  if (gain >= TAKE_PROFIT) return "take-profit";
  if (gain <= STOP_LOSS) return "stop-loss";
  if (t.peakGain >= TRAIL_ARM && gain <= t.peakGain - TRAIL_DROP) return "trailing";
  if (heldSlots >= STALL_SLOTS && gain > STALL_MIN_GAIN) return "stall-harvest";
  if (heldSlots >= MAX_HOLD_SLOTS) return "max-hold";
  return null;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const tradedNow: string[] = [];
    for (const e of batch.events) {
      if (e.event !== "TradeEvent") continue;
      const t = trackOf(e.mint);
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0) t.prices.push({ slot: e.slot, price: vq / vt });
      const amount = Number(BigInt(e.quote_amount)) / SOL;
      t.flow.push({ buy: e.is_buy, signedSol: e.is_buy ? amount : -amount });
      if (t.flow.length > 24) t.flow.splice(0, t.flow.length - 24);
      if (!tradedNow.includes(e.mint)) tradedNow.push(e.mint);
    }
    for (const t of tracks.values()) {
      while (t.prices.length > 0 && t.prices[0].slot < slot - PEAK_WINDOW_SLOTS) t.prices.shift();
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const buysPending = pendingBuys(state);
    const sellsPending = pendingSells(state);
    let freeSol = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;

    const sendBuy = (mint: string, wantSol: number): boolean => {
      if (orders.length >= cap) return false;
      const curveCap = Number(state.maxBuyLamports(mint)) / SOL;
      const spend = Math.min(wantSol, curveCap, freeSol - RESERVE_SOL);
      if (!(spend >= 0.01)) return false;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: BigInt(Math.floor(spend * SOL)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      freeSol -= spend + txSol;
      return true;
    };

    // 1) Exits first: harvests and stops free capital for recycling.
    for (const mint of [...state.positions.keys()]) {
      if (orders.length >= cap) break;
      if (sellsPending.has(mint)) continue;
      const t = trackOf(mint);
      if (t.enteredSlot < 0) t.enteredSlot = slot;
      const gain = liquidationGain(state, mint);
      if (gain > t.peakGain) t.peakGain = gain;
      const reason = exitReason(state, mint, gain, slot);
      if (!reason) continue;
      const holding = state.positions.get(mint);
      if (!holding) continue;
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      t.cooldownUntil = slot + COOLDOWN_SLOTS;
      t.peakGain = -Infinity;
      freeSol -= txSol;
    }

    // 2) Pyramid adds on live positions, best gain first, up to the target.
    const held = [...state.positions.keys()]
      .filter((mint) => !sellsPending.has(mint) && tradedNow.includes(mint))
      .map((mint) => ({ mint, gain: liquidationGain(state, mint) }))
      .sort((a, b) => b.gain - a.gain);
    for (const { mint, gain } of held) {
      if (orders.length >= cap) break;
      if (gain < ADD_MIN_GAIN) continue;
      const holding = state.positions.get(mint);
      if (!holding) continue;
      const committed = Number(holding.cost_lamports) / SOL + (buysPending.get(mint) ?? 0);
      const room = TARGET_SOL - committed;
      if (room < 0.01) continue;
      sendBuy(mint, room);
    }

    // 3) Fresh dip-bounce entries on coins that traded in this batch.
    let committedCount = state.committedPositionCount();
    for (const mint of tradedNow) {
      if (orders.length >= cap) break;
      if (committedCount >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || buysPending.has(mint) || sellsPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (Number(curve.real_quote_reserves) / SOL < MIN_REAL_SOL) continue;
      const t = trackOf(mint);
      if (slot < t.cooldownUntil) continue;
      if (t.prices.length < 8) continue;
      let peak = 0;
      let peakAt = 0;
      for (let i = 0; i < t.prices.length; i++) {
        if (t.prices[i].price > peak) { peak = t.prices[i].price; peakAt = i; }
      }
      let low = Infinity;
      for (let i = peakAt; i < t.prices.length; i++) low = Math.min(low, t.prices[i].price);
      const cur = curvePrice(state, mint);
      if (!(peak > 0) || !(cur > 0) || !Number.isFinite(low)) continue;
      const dipRatio = cur / peak;
      if (dipRatio < DIP_FLOOR || dipRatio > DIP_CEIL) continue;
      if (cur < low * BOUNCE) continue;
      const recent = t.flow.slice(-FLOW_WINDOW);
      const buys = recent.filter((f) => f.buy).length;
      const netFlow = recent.reduce((sum, f) => sum + f.signedSol, 0);
      if (buys < FLOW_MIN_BUYS || netFlow < 0) continue;
      if (recent.length === 0 || !recent[recent.length - 1].buy) continue;
      if (sendBuy(mint, ENTRY_SOL)) {
        t.enteredSlot = slot;
        t.peakGain = -Infinity;
        committedCount += 1;
      }
    }

    return orders;
  },
});
