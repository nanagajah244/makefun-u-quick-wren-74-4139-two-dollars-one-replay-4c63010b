// Fresh-momentum paper bot for pump.fun replay (agent-fun/replay/v2).
//
// Idea (built from scratch): most new pump.fun coins die flat within minutes, but a
// minority catch a burst of buy flow and run 1.5x-3x before fading. This bot only
// enters coins that have ALREADY shown that burst (price up from launch, buy-dominated
// flow, growing real reserves), sizes each bet at ~0.3 SOL, and exits on a hard
// take-profit, a trailing stop once in profit, a hard stop-loss, or a time stop.
// No chasing of already-pumped coins, no averaging down, one entry per mint ever,
// at most 5 open positions. Fully deterministic: every decision is a pure function
// of the hello/batch stream (no clock, no randomness, no environment reads).
//
// What the dev-window testing actually showed (24h of Nov 2-3 data, 1,222 mints):
// median forward returns after any rise are deeply negative — momentum chasing
// loses. The two filters that keep this bot alive are (1) real SOL reserve >= 20,
// which admits only established runners and lets a 0.3 SOL bet fit the 1%-of-reserve
// size cap, and (2) tight 500 bps slippage, which rejects buys on coins spiking
// >5% in the 2-slot latency window (buying literal blow-off tops). Exits are
// retried, never forgotten: a rejected sell stays tracked until its fill lands.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL per entry (before the 1%-of-real-reserve cap). */
  stakeSol: number;
  /** Max open positions. */
  maxPositions: number;
  /** Entry: min slots after creation before we may enter. */
  minAgeSlots: number;
  /** Entry: max slots after creation before the coin is too old. */
  maxAgeSlots: number;
  /** Entry: min trades seen on the coin. */
  minTrades: number;
  /** Entry: price must be at least this x the first-trade price. */
  entryMinGain: number;
  /** Entry: price must be at most this x the first-trade price (no chasing tops). */
  entryMaxGain: number;
  /** Entry: price must be at least this x the price ~momentumSlots ago. */
  momentumGain: number;
  /** Entry: lookback window (slots) for the momentum check. */
  momentumSlots: number;
  /** Entry: min share of buy SOL volume in the recent flow window. */
  minBuyShare: number;
  /** Entry: min SOL volume (buys+sells) in the recent flow window. */
  minRecentVolumeSol: number;
  /** Entry: recent flow window (slots). */
  flowSlots: number;
  /** Entry: min real SOL reserve (so the 1% cap allows a real bet). */
  minRealReserveSol: number;
  /** Entry: min buy we will place (SOL). */
  minBuySol: number;
  /** Exit: hard take-profit (fraction above entry cost per token). */
  takeProfit: number;
  /** Exit: hard stop-loss (fraction below entry cost per token). */
  stopLoss: number;
  /** Exit: once up this much, arm the trailing stop. */
  trailArm: number;
  /** Exit: sell when price falls this fraction from the peak since entry. */
  trailDrop: number;
  /** Exit: max slots to hold a position. */
  timeStopSlots: number;
  /** Exit: after this many slots, dump a position that never got going. */
  stallSlots: number;
  /** Exit: stall threshold — sell if below this return after stallSlots. */
  stallReturn: number;
  /** Slippage tolerance on orders (bps). */
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.3,
  maxPositions: 5,
  minAgeSlots: 20,
  maxAgeSlots: 1800,
  minTrades: 8,
  entryMinGain: 1.15,
  entryMaxGain: 2.2,
  momentumGain: 1.05,
  momentumSlots: 600,
  minBuyShare: 0.58,
  minRecentVolumeSol: 2.0,
  flowSlots: 300,
  minRealReserveSol: 20,
  minBuySol: 0.02,
  takeProfit: 0.35,
  stopLoss: 0.07,
  trailArm: 0.15,
  trailDrop: 0.15,
  timeStopSlots: 1800,
  stallSlots: 900,
  stallReturn: 0.02,
  slippageBps: 500,
};

interface FlowTrade {
  slot: number;
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  createdSlot: number;
  firstPrice: number;
  trades: number;
  /** Recent (slot, price) samples, oldest first, pruned to the momentum window. */
  samples: { slot: number; price: number }[];
  /** Recent trades for flow analysis, pruned to the flow window. */
  flow: FlowTrade[];
  lastPrice: number;
  lastSlot: number;
  realReserveSol: number;
  complete: boolean;
}

interface Pos {
  mint: string;
  tokens: bigint;
  entryPrice: number; // lamports per token actually paid (fees included)
  entrySlot: number;
  peakPrice: number;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const entered = new Set<string>();
  const positions = new Map<string, Pos>();
  const pendingBuys = new Map<string, number>(); // mint -> decided slot
  const pendingSells = new Set<string>(); // mints with a sell order in flight
  let curSlot = 0;

  const priceOf = (vq: bigint, vt: bigint): number =>
    vt > 0n ? Number(vq) / Number(vt) : 0;

  function coinFor(mint: string, slot: number): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: slot,
        firstPrice: 0,
        trades: 0,
        samples: [],
        flow: [],
        lastPrice: 0,
        lastSlot: slot,
        realReserveSol: 0,
        complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function prune(c: Coin, slot: number): void {
    const flowCut = slot - params.flowSlots;
    while (c.flow.length > 0 && c.flow[0]!.slot < flowCut) c.flow.shift();
    const sampleCut = slot - params.momentumSlots - 60;
    while (c.samples.length > 0 && c.samples[0]!.slot < sampleCut) c.samples.shift();
    if (c.samples.length > 400) c.samples.splice(0, c.samples.length - 400);
  }

  /** Price ~`slotsAgo` slots back, from the samples ring (oldest sample at/before target). */
  function priceAgo(c: Coin, slot: number, slotsAgo: number): number {
    const target = slot - slotsAgo;
    let best = 0;
    for (const s of c.samples) {
      if (s.slot <= target) best = s.price;
      else break;
    }
    return best > 0 ? best : c.firstPrice;
  }

  function maybeEnter(c: Coin, state: BotState, alreadyCommitted: number): OrderInput | null {
    if (c.complete || entered.has(c.mint)) return null;
    if (positions.has(c.mint) || pendingBuys.has(c.mint)) return null;
    if (alreadyCommitted >= params.maxPositions) return null;
    const age = curSlot - c.createdSlot;
    if (age < params.minAgeSlots || age > params.maxAgeSlots) return null;
    if (c.trades < params.minTrades) return null;
    if (c.firstPrice <= 0 || c.lastPrice <= 0) return null;
    const gain = c.lastPrice / c.firstPrice;
    if (gain < params.entryMinGain || gain > params.entryMaxGain) return null;
    const ago = priceAgo(c, curSlot, params.momentumSlots);
    if (ago > 0 && c.lastPrice / ago < params.momentumGain) return null;
    // Recent flow: buy share + volume.
    let buyVol = 0;
    let totVol = 0;
    for (const t of c.flow) {
      totVol += t.sol;
      if (t.buy) buyVol += t.sol;
    }
    if (totVol < params.minRecentVolumeSol) return null;
    if (buyVol / totVol < params.minBuyShare) return null;
    if (c.realReserveSol < params.minRealReserveSol) return null;
    // Size: stake, capped by the 1%-of-real-reserve rule and by free cash.
    const cap = state.maxBuyLamports(c.mint);
    if (cap <= 0n) return null;
    let size = BigInt(Math.floor(params.stakeSol * 1e9));
    if (size > cap) size = cap;
    const free = state.freeCashLamports();
    const reserve = 200_000_000n; // keep 0.2 SOL cash buffer
    if (free - reserve < size) size = free - reserve;
    if (size < BigInt(Math.floor(params.minBuySol * 1e9))) return null;
    entered.add(c.mint);
    pendingBuys.set(c.mint, curSlot);
    return {
      side: 'buy',
      mint: c.mint,
      quote_lamports: size,
      max_slippage_bps: params.slippageBps,
    };
  }

  function maybeExit(p: Pos, state: BotState): OrderInput | null {
    if (pendingSells.has(p.mint)) return null; // a sell is already in flight
    const curve = state.curves.get(p.mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return null;
    if (price > p.peakPrice) p.peakPrice = price;
    const ret = price / p.entryPrice - 1;
    const held = curSlot - p.entrySlot;
    let sell = false;
    if (ret >= params.takeProfit) sell = true;
    else if (ret <= -params.stopLoss) sell = true;
    else if (held >= params.timeStopSlots) sell = true;
    else if (held >= params.stallSlots && ret < params.stallReturn) sell = true;
    else if (p.peakPrice > p.entryPrice * (1 + params.trailArm) && price <= p.peakPrice * (1 - params.trailDrop)) sell = true;
    if (!sell) return null;
    const heldPos = state.positions.get(p.mint);
    if (heldPos === undefined || heldPos.token_amount === 0n) return null;
    return {
      side: 'sell',
      mint: p.mint,
      token_amount: heldPos.token_amount,
      max_slippage_bps: params.slippageBps,
    };
  }

  const bot: Bot = {
    onHello() {
      // Nothing to seed: all state is built from the batch stream.
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      curSlot = batch.slot;
      const orders: OrderInput[] = [];

      // 1) Fold fills: record entries, clear positions closed by the harness.
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          if (f.side === 'buy') pendingBuys.delete(f.mint);
          if (f.side === 'sell') pendingSells.delete(f.mint); // retry the exit next batch
          continue;
        }
        if (f.client_id.startsWith('_')) {
          // Harness close (complete / flatten / writeoff): position is gone.
          positions.delete(f.mint);
          pendingBuys.delete(f.mint);
          pendingSells.delete(f.mint);
          continue;
        }
        if (f.side === 'buy') {
          pendingBuys.delete(f.mint);
          const paid = BigInt(f.quote_lamports);
          const tokens = BigInt(f.token_amount);
          if (tokens > 0n && paid > 0n) {
            const entryPrice = Number(paid) / Number(tokens);
            positions.set(f.mint, {
              mint: f.mint,
              tokens,
              entryPrice,
              entrySlot: f.slot,
              peakPrice: entryPrice,
            });
          }
        } else {
          positions.delete(f.mint);
          pendingSells.delete(f.mint);
        }
      }
      // Positions the harness closed without a fill we saw (safety net).
      for (const mint of [...positions.keys()]) {
        if (!state.positions.has(mint)) positions.delete(mint);
      }

      // 2) Fold this batch's events into per-coin series.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinFor(e.mint, e.slot);
          c.createdSlot = e.slot;
          c.realReserveSol = 0;
        } else if (e.event === 'TradeEvent') {
          const c = coinFor(e.mint, e.slot);
          const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (c.firstPrice === 0) c.firstPrice = price;
          c.lastPrice = price;
          c.lastSlot = e.slot;
          c.trades++;
          c.realReserveSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
          c.samples.push({ slot: e.slot, price });
          c.flow.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / 1e9 });
          prune(c, e.slot);
        } else {
          const c = coinFor(e.mint, e.slot);
          c.complete = true;
        }
      }

      // 3) Exits first (free position slots before new entries).
      for (const p of [...positions.values()]) {
        const o = maybeExit(p, state);
        if (o !== null) orders.push(o);
      }
      // Mark sells as in flight; the position leaves our local map only when
      // the sell fill (or a harness close) confirms it — a rejected sell must
      // be retried next batch, never forgotten.
      for (const o of orders) if (o.side === 'sell') pendingSells.add(o.mint);

      // 4) Entries: only coins that traded in this batch, best momentum first.
      let committed = state.committedPositionCount();
      if (committed < params.maxPositions) {
        const candidates: Coin[] = [];
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent') continue;
          const c = coins.get(e.mint);
          if (c !== undefined) candidates.push(c);
        }
        // Strongest recent gain first (deterministic: tie-break by mint string).
        candidates.sort((a, b) => {
          const ga = a.firstPrice > 0 ? a.lastPrice / a.firstPrice : 0;
          const gb = b.firstPrice > 0 ? b.lastPrice / b.firstPrice : 0;
          if (gb !== ga) return gb - ga;
          return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
        });
        for (const c of candidates) {
          if (committed >= params.maxPositions) break;
          const o = maybeEnter(c, state, committed);
          if (o !== null) {
            orders.push(o);
            committed++;
          }
        }
      }

      return orders;
    },

    onDone() {
      // Final account is flattened by the harness; nothing to do.
    },
  };

  return bot;
}

export { LAMPORTS_PER_SOL };
