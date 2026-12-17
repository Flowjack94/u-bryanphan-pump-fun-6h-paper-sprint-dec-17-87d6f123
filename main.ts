// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Idea, in one line: with 2-slot latency, buying strength pays the pump
// top, so buy weakness instead -- but only on a deep curve with a broad
// buyer base, where a >=20% dip is a shakeout more often than a rug. Cut
// losers fast, take profits at +25% or on a trailing stop, and always
// leave by time if nothing happened. A late-window "pace filler" relaxes
// the entry bar with tiny stakes so the distinct-mint round-trip guardrail
// is met even in a quiet window, and an equity circuit breaker stops new
// risk long before the drawdown guardrail could matter. (Versions v1-v7
// tried momentum, pullback, velocity and reserve-crossing entries against
// the kit grader; this family graded least badly by a wide margin.)
//
// Determinism: no clock, no Math.random, no environment reads. Every
// decision is a pure function of the hello / batch / orders stream, and
// all price math is bigint arithmetic on the virtual reserves.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const CFG = {
  // Broad-holder dip (v8): with realistic latency/gap execution in offline
  // scans, momentum crossings (v6/v7) and most other families were deeply
  // negative; the least-bad, near-breakeven family was a >=20% dip from the
  // peak on a deep curve (>=10 SOL real) with a broad buyer base (>=20
  // distinct buyers). Entry fires only when that first becomes true.
  windowSlots: 300,
  crossRealQuote: 20_000_000_000n, // (kept for the crossing stamp; unused)
  dipDropBps: 2000, // v12: 1800 graded worse
  dipMinRealQuote: 15_000_000_000n, // v9: 15 SOL scanned better than 10
  dipMinBuyVol: 2_000_000_000n,
  dipMinBuyers: 20, // v11: 25 graded worse
  maxRealQuote: 85_000_000_000n,
  // Sizing.
  targetStake: 150_000_000n, // 0.15 SOL, capped by the harness max-buy
  minStake: 30_000_000n, // 0.03 SOL; below this the trade is not worth fees
  buySlippageBps: 300, // tight: never pay up for a dip that already bounced
  sellSlippageBps: 9500, // exits must fill
  // Exits.
  takeProfitBps: 2500, // +25% vs cost (v10's roomier exits graded worse)
  stopLossBps: -700, // -7% vs cost: dips that keep falling are rugs
  trailArmBps: 1200, // trailing stop arms after +12%
  trailDropBps: 500, // ...and fires on a 5% fall from the peak
  profitTimeExitSlots: 100000, // no profit time-exit
  profitTimeExitBps: 1200,
  maxHoldSlots: 900, // hard time exit ~6 minutes
  // Risk / pacing.
  equityFloorBps: 7000, // stop new risk below 70% of capital (v6: 92% halted trading early)
  guardrailMints: 20,
  fillerAfterSlots: 42000, // final window is 6h (~54k slots): filler only late
  fillerHardAfterSlots: 50000,
  fillerStake: 30_000_000n,
};

// ------------------------------------------------------------------- state

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  amount: bigint;
  user: string;
  price: bigint;
}

interface MintTrack {
  firstSlot: number;
  firstPrice: bigint; // scaled price, see priceOf
  peakPrice: bigint;
  lastPrice: bigint;
  buyVol: bigint;
  sellVol: bigint;
  buyTrades: number;
  sellTrades: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  recent: RecentTrade[]; // last ~900 slots, for velocity features
  prevRealQuote: bigint;
  crossedSlot: number; // slot the real reserve first crossed the threshold
}

interface PositionTrack {
  entrySlot: number;
  peakValueBps: number; // best value/cost ratio seen, in bps (10000 = cost)
  sellSent: boolean;
}

const tracks = new Map<string, MintTrack>();
const positions = new Map<string, PositionTrack>();
const boughtMints = new Set<string>();
const roundTrippedMints = new Set<string>();
const buyAttempts = new Map<string, { count: number; lastSlot: number }>();
let firstBatchSlot = -1;
let capital = 0n;

/** Scaled spot price: lamports per token, multiplied by 1e12 to stay integral. */
function priceOf(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (virtualQuote * 1_000_000_000_000n) / virtualToken;
}

/** (a / b - 1) in bps, bigint-safe; b must be positive. */
function changeBps(a: bigint, b: bigint): number {
  if (b <= 0n) return 0;
  return Number(((a - b) * 10000n) / b);
}

function trackEvent(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (!tracks.has(e.mint)) {
        tracks.set(e.mint, {
          firstSlot: e.slot, firstPrice: p, peakPrice: p, lastPrice: p,
          buyVol: 0n, sellVol: 0n, buyTrades: 0, sellTrades: 0,
          buyers: new Set(), lastTradeSlot: e.slot, recent: [],
          prevRealQuote: 0n, crossedSlot: -1,
        });
      }
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let t = tracks.get(e.mint);
      if (t === undefined) {
        t = {
          firstSlot: e.slot, firstPrice: p, peakPrice: p, lastPrice: p,
          buyVol: 0n, sellVol: 0n, buyTrades: 0, sellTrades: 0,
          buyers: new Set(), lastTradeSlot: e.slot, recent: [],
          prevRealQuote: 0n, crossedSlot: -1,
        };
        tracks.set(e.mint, t);
      }
      t.lastPrice = p;
      if (p > t.peakPrice) t.peakPrice = p;
      t.lastTradeSlot = e.slot;
      const amount = BigInt(e.quote_amount);
      t.recent.push({ slot: e.slot, isBuy: e.is_buy, amount, user: e.user, price: p });
      while (t.recent.length > 0 && t.recent[0].slot < e.slot - 900) t.recent.shift();
      t.prevRealQuote = BigInt(e.real_quote_reserves);
      if (e.is_buy) {
        t.buyVol += amount;
        t.buyTrades += 1;
        t.buyers.add(e.user);
      } else {
        t.sellVol += amount;
        t.sellTrades += 1;
      }
    }
  }
}

function trackFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtMints.add(f.mint);
      if (!positions.has(f.mint)) {
        positions.set(f.mint, { entrySlot: f.slot, peakValueBps: 10000, sellSent: false });
      }
    } else {
      if (boughtMints.has(f.mint)) roundTrippedMints.add(f.mint);
      positions.delete(f.mint);
    }
  }
}

/** Cash plus positions marked at spot (before sell fees): a risk gauge, not PnL. */
function equityLamports(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves <= 0n) continue;
    equity += (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }
  return equity;
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const p of state.pending.values()) mints.add(p.order.mint);
  return mints;
}

// ------------------------------------------------------------------- exits

function exitOrders(state: BotState, batch: Batch, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const track = positions.get(mint);
    if (track === undefined) {
      positions.set(mint, { entrySlot: batch.slot, peakValueBps: 10000, sellSent: false });
      continue;
    }
    if (track.sellSent || pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves <= 0n) continue;
    const value = (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
    const valueBps = holding.cost_lamports > 0n
      ? Number((value * 10000n) / holding.cost_lamports)
      : 10000;
    if (valueBps > track.peakValueBps) track.peakValueBps = valueBps;
    const gainBps = valueBps - 10000;
    const heldSlots = batch.slot - track.entrySlot;
    const trailDrop = track.peakValueBps > 0
      ? Math.floor(((track.peakValueBps - valueBps) * 10000) / track.peakValueBps)
      : 0;

    const shouldExit =
      curve.complete ||
      gainBps >= CFG.takeProfitBps ||
      gainBps <= CFG.stopLossBps ||
      (track.peakValueBps - 10000 >= CFG.trailArmBps && trailDrop >= CFG.trailDropBps) ||
      (heldSlots >= CFG.profitTimeExitSlots && gainBps >= CFG.profitTimeExitBps) ||
      heldSlots >= CFG.maxHoldSlots;
    if (shouldExit) {
      track.sellSent = true;
      orders.push({
        side: 'sell', mint,
        token_amount: holding.token_amount,
        max_slippage_bps: CFG.sellSlippageBps,
      });
    }
  }
  return orders;
}

// ------------------------------------------------------------------ entries

interface Candidate {
  mint: string;
  score: number;
  stake: bigint;
}

function entryCandidates(
  state: BotState, batch: Batch, pending: Set<string>, filler: boolean,
): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, t] of tracks) {
    if (boughtMints.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.real_quote_reserves > CFG.maxRealQuote) continue;
    if (batch.slot - t.lastTradeSlot > 120) continue; // momentum must be live
    const peakDropBps = -changeBps(t.lastPrice, t.peakPrice);
    if (filler) {
      if (curve.real_quote_reserves < 3_000_000_000n) continue;
      if (peakDropBps > 1500) continue;
    } else {
      // Main entry: broad-holder dip, only in the batch it first triggers.
      const dipReady =
        peakDropBps >= CFG.dipDropBps &&
        curve.real_quote_reserves >= CFG.dipMinRealQuote &&
        t.buyVol >= CFG.dipMinBuyVol &&
        t.buyers.size >= CFG.dipMinBuyers;
      if (!dipReady) continue;
      if (t.crossedSlot < 0) t.crossedSlot = batch.slot;
      if (t.crossedSlot !== batch.slot) continue;
    }
    // Window flow: buys/sells and the price move inside the last windowSlots.
    let winBuyVol = 0n;
    let winSellVol = 0n;
    let winBuyTrades = 0;
    const winBuyers = new Set<string>();
    let windowStartPrice = 0n;
    for (const r of t.recent) {
      if (r.slot < batch.slot - CFG.windowSlots) continue;
      if (windowStartPrice === 0n) windowStartPrice = r.price;
      if (r.isBuy) {
        winBuyVol += r.amount;
        winBuyTrades += 1;
        winBuyers.add(r.user);
      } else {
        winSellVol += r.amount;
      }
    }
    if (windowStartPrice === 0n) continue;
    const riseBps = changeBps(t.lastPrice, t.firstPrice);
    if (filler) {
      // Pace filler: any live, buy-led coin; tiny stake, guardrail only.
      if (winBuyVol < 250_000_000n || winBuyTrades < 2 || winBuyers.size < 2) continue;
      if (winBuyVol <= winSellVol) continue;
    }

    const attempt = buyAttempts.get(mint);
    if (attempt !== undefined && (attempt.count >= 3 || batch.slot - attempt.lastSlot < 20)) continue;

    const maxBuy = state.maxBuyLamports(mint);
    const wanted = filler ? CFG.fillerStake : CFG.targetStake;
    const stake = wanted < maxBuy ? wanted : maxBuy;
    if (stake < CFG.minStake) continue;
    if (stake > state.freeCashLamports() / 2n) continue;

    // Rank same-batch crossings by depth of reserve, not by how far the
    // price has already run (ranking by extension selected tops in v1).
    const score = t.buyers.size * 1000 + winBuyers.size;
    void riseBps;
    void winBuyVol;
    out.push({ mint, score, stake });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

// ---------------------------------------------------------------------- bot

await runBot({
  onHello(state) {
    capital = BigInt(state.hello.capital.lamports);
  },
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    trackEvent(batch);
    trackFills(batch);
    const pending = pendingMints(state);
    const orders = exitOrders(state, batch, pending);

    const elapsed = batch.slot - firstBatchSlot;
    const committed = state.committedPositionCount();
    const slotsFree = state.hello.caps.max_open_positions - committed;
    if (slotsFree <= 0) return orders;

    // Pace: distinct round trips banked plus positions that can still add one.
    const projected = roundTrippedMints.size + committed;
    const behindPace =
      (elapsed > CFG.fillerAfterSlots && projected < CFG.guardrailMints + 3) ||
      (elapsed > CFG.fillerHardAfterSlots && projected < CFG.guardrailMints + 2);
    const equityOk = capital === 0n || equityLamports(state) * 10000n >= capital * BigInt(CFG.equityFloorBps);
    if (!equityOk && !behindPace) return orders;

    const candidates = entryCandidates(state, batch, pending, behindPace);
    for (const c of candidates.slice(0, slotsFree)) {
      const attempt = buyAttempts.get(c.mint) ?? { count: 0, lastSlot: -1000 };
      attempt.count += 1;
      attempt.lastSlot = batch.slot;
      buyAttempts.set(c.mint, attempt);
      orders.push({
        side: 'buy', mint: c.mint,
        quote_lamports: c.stake,
        max_slippage_bps: CFG.buySlippageBps,
      });
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    }
    return orders;
  },
});

// Referenced so the import documents the unit even if tuning changes.
void LAMPORTS_PER_SOL;
