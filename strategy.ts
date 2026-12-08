// Pullback scalper for pump.fun bonding curves.
//
// Idea in one paragraph: most fresh pump.fun coins die within minutes, and every
// round trip pays roughly 1.25% in curve fees per side plus two fixed
// transaction fees, so indiscriminate trading — and chasing a price that has
// already run — bleeds steadily (chasing was this bot's first design and lost
// on the dev window at every horizon tried). What survived testing is the
// opposite posture: wait for a coin that has already proven itself with a
// strong uptrend over a ~600-slot trend window (price at least +160% from the
// window's start into its high, on a busy tape), then buy only the pause — a
// dip of 3–12% under that high once the tape has stopped falling — and leave
// quickly: +15% take-profit, −18% stop-loss, a trailing exit under the
// post-entry peak, and a 900-slot hard time stop. Stakes are small and flat so
// the fixed tx fee stays a minor cost and no single dead coin can hurt; the
// position cap is respected by counting held mints plus mints with a buy in
// flight. Each coin gets at most one entry per run. Everything is a pure
// function of the batches seen so far: no clock, no environment, no
// randomness, so two runs produce identical orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface ScalpParams {
  /** Entry style: chase a rising price, or buy a pullback inside an uptrend. */
  mode: 'chase' | 'pullback';
  /** Slots of trade history the entry signal looks back over. */
  lookbackSlots: number;
  /** Longer trend window (pullback mode), in slots. */
  trendSlots: number;
  /** Minimum trend-window price gain required in pullback mode. */
  minTrendGain: number;
  /** Pullback depth band below the trend-window high (fractions). */
  pullbackMin: number;
  pullbackMax: number;
  /** Minimum trades inside the lookback window before a coin is considered. */
  minWindowTrades: number;
  /** Minimum total SOL flow across the tape window. */
  minWindowVolumeSol: number;
  /** Minimum price gain over the lookback window (0.06 = +6%). */
  minMomentum: number;
  /** Minimum share of window SOL flow that must be buys (0.6 = 60%). */
  minBuyShare: number;
  /** Real SOL reserve band (SOL) a coin must sit in to be bought. */
  minReserveSol: number;
  maxReserveSol: number;
  /** Youngest a coin may be at entry, in slots since its CreateEvent. */
  minAgeSlots: number;
  /** Oldest a coin may be at entry, in slots since its CreateEvent (Infinity = no cap). */
  maxAgeSlots: number;
  /** Flat stake per position, in lamports. */
  stakeLamports: bigint;
  /** Smallest acceptable buy (the size cap must allow at least this). */
  minBuyLamports: bigint;
  /** Exit thresholds, as fractions of position cost. */
  takeProfit: number;
  stopLoss: number;
  /** Exit when mark value falls this fraction below its post-entry peak. */
  trailDrop: number;
  /** Hard holding limit in slots. */
  maxHoldSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Assumed total curve fee on a sale, for valuing a position. */
  sellFeeAssumed: number;
}

export const DEFAULT_PARAMS: ScalpParams = {
  mode: 'pullback',
  lookbackSlots: 90,
  trendSlots: 600,
  minTrendGain: 1.6,
  pullbackMin: 0.03,
  pullbackMax: 0.12,
  minWindowTrades: 26,
  minWindowVolumeSol: 0,
  minMomentum: 0.06,
  minBuyShare: 0.55,
  minReserveSol: 1.5,
  maxReserveSol: 60,
  minAgeSlots: 20,
  maxAgeSlots: Infinity,
  stakeLamports: 30_000_000n,
  minBuyLamports: 12_000_000n,
  takeProfit: 0.15,
  stopLoss: 0.18,
  trailDrop: 0.1,
  maxHoldSlots: 900,
  buySlippageBps: 800,
  sellSlippageBps: 1500,
  sellFeeAssumed: 0.0125,
};

const SOL = 1e9;

interface TapeEntry {
  slot: number;
  price: number;
  sol: number;
  buy: boolean;
}

interface HeldNote {
  /** Slot at which the position was first seen in the account. */
  sinceSlot: number;
  /** Best mark-to-exit value ratio (value / cost) seen since entry. */
  peakRatio: number;
}

/** Price of a curve in SOL per token, from virtual reserves. */
function curvePrice(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

export function createStrategy(params: ScalpParams = DEFAULT_PARAMS): Bot {
  const p = params;
  // Recent trades per mint, oldest first, pruned to the lookback window.
  const tapes = new Map<Pubkey, TapeEntry[]>();
  // Mints bought at any point in this run: each coin gets at most one entry.
  const entered = new Set<Pubkey>();
  // Bookkeeping for positions we hold.
  const heldNotes = new Map<Pubkey, HeldNote>();

  /** What selling `tokens` right now would net, as a ratio over cost. */
  function exitRatio(state: BotState, mint: Pubkey, tokens: bigint, cost: bigint): number | null {
    const c = state.curves.get(mint);
    if (c === undefined || c.complete) return null;
    // Constant-product quote: SOL out of the virtual curve for `tokens` in.
    const gross = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
    const net = Number(gross) * (1 - p.sellFeeAssumed) - Number(state.txFeeLamports());
    return net / Number(cost);
  }

  function manageExits(state: BotState, orders: OrderInput[]): void {
    const selling = new Set<Pubkey>();
    for (const po of state.pending.values()) if (po.order.side === 'sell') selling.add(po.order.mint);
    for (const [mint, pos] of state.positions) {
      let note = heldNotes.get(mint);
      if (note === undefined) {
        note = { sinceSlot: state.slot, peakRatio: 1 };
        heldNotes.set(mint, note);
      }
      if (selling.has(mint)) continue;
      const ratio = exitRatio(state, mint, pos.token_amount, pos.cost_lamports);
      if (ratio !== null && ratio > note.peakRatio) note.peakRatio = ratio;
      const aged = state.slot - note.sinceSlot >= p.maxHoldSlots;
      const hitTp = ratio !== null && ratio >= 1 + p.takeProfit;
      const hitSl = ratio !== null && ratio <= 1 - p.stopLoss;
      const faded = ratio !== null && note.peakRatio > 1 && ratio <= note.peakRatio * (1 - p.trailDrop);
      if (aged || hitTp || hitSl || faded) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
      }
    }
    // Forget notes for mints no longer held (position closed by us or the harness).
    for (const mint of [...heldNotes.keys()]) if (!state.positions.has(mint)) heldNotes.delete(mint);
  }

  /** Evaluate the entry signal for one mint; returns a buy size or null. */
  function entrySize(state: BotState, mint: Pubkey): bigint | null {
    if (entered.has(mint)) return null;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    if (curve.created_slot === null || state.slot - curve.created_slot < p.minAgeSlots) return null;
    if (state.slot - curve.created_slot > p.maxAgeSlots) return null;
    const rqSol = Number(curve.real_quote_reserves) / SOL;
    if (rqSol < p.minReserveSol || rqSol > p.maxReserveSol) return null;
    const tape = tapes.get(mint);
    if (tape === undefined || tape.length < p.minWindowTrades) return null;
    const first = tape[0]!;
    const last = tape[tape.length - 1]!;
    if (first.price <= 0) return null;
    let buySol = 0;
    let sellSol = 0;
    for (const t of tape) {
      if (t.buy) buySol += t.sol;
      else sellSol += t.sol;
    }
    const flow = buySol + sellSol;
    if (flow <= 0 || buySol / flow < p.minBuyShare) return null;
    if (flow < p.minWindowVolumeSol) return null;
    if (p.mode === 'chase') {
      if (last.price / first.price - 1 < p.minMomentum) return null;
    } else {
      // Pullback: the tape spans the trend window. Require a real uptrend into
      // a high, a current price a few percent under that high, and a short
      // window that has stopped falling (last trade not below the tape's
      // midpoint price by more than a hair).
      let high = 0;
      for (const t of tape) if (t.price > high) high = t.price;
      if (high <= 0 || first.price <= 0 || high / first.price - 1 < p.minTrendGain) return null;
      const depth = 1 - last.price / high;
      if (depth < p.pullbackMin || depth > p.pullbackMax) return null;
      const mid = tape[Math.floor(tape.length / 2)]!;
      if (last.price < mid.price * 0.97) return null;
    }
    const cap = state.maxBuyLamports(mint);
    if (cap < p.minBuyLamports) return null;
    return cap < p.stakeLamports ? cap : p.stakeLamports;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Fold this batch's trades into the tapes, then prune to the window.
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        let tape = tapes.get(e.mint);
        if (tape === undefined) {
          tape = [];
          tapes.set(e.mint, tape);
        }
        tape.push({
          slot: e.slot,
          price: curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          sol: Number(e.sol_amount) / SOL,
          buy: e.is_buy,
        });
        touched.add(e.mint);
      }
      const cutoff = batch.slot - Math.max(p.lookbackSlots, p.trendSlots);
      for (const mint of touched) {
        const tape = tapes.get(mint)!;
        let drop = 0;
        while (drop < tape.length && tape[drop]!.slot < cutoff) drop++;
        if (drop > 0) tape.splice(0, drop);
        if (tape.length === 0) tapes.delete(mint);
      }

      const orders: OrderInput[] = [];
      manageExits(state, orders);

      // Entries: only while a position slot is genuinely free.
      let committed = state.committedPositionCount();
      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      for (const mint of touched) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (committed >= state.hello.caps.max_open_positions) break;
        const size = entrySize(state, mint);
        if (size === null) continue;
        if (free < size + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.buySlippageBps });
        entered.add(mint);
        committed += 1;
        free -= size + tx;
      }
      return orders;
    },
  };
}
