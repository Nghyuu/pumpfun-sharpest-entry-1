// Second-Wave Reclaim — a pump.fun paper-sprint bot.
//
// Idea: the first vertical burst on a pump.fun curve is mostly a trap for a
// bot that fills two slots late; by the time a momentum order lands, the
// price has usually already overshot and reverts through the fees. The
// trades that paid in the dev window were quieter: coins that had already
// attracted serious money (25-70 SOL of real reserve, dozens of trades),
// pulled back roughly a tenth from their peak, and then started reclaiming
// — price lifting off its recent trough with fresh buyers arriving. Those
// "second wave" entries are sized up to the 1%-of-reserve order cap, given
// room to run (take-profit far away, a tight trailing stop once up 15%),
// and cut at -12% or after a long hold. (A wider stop was tested first;
// tightening it improved every 6-hour slice of the dev window, because
// reclaim entries that fail tend to keep failing rather than recover.)
//
// A second, deliberately small sleeve exists only to protect the
// guardrail of round-tripping at least 20 distinct coins in a 6-hour
// window: if the pace of completed round trips falls behind the slot
// clock, the bot takes 0.03 SOL reclaim scalps on smaller coins until the
// pace recovers. It never uses more than three of the five position slots.
//
// Everything is deterministic: decisions depend only on hello, batch and
// slot data, candidates are sorted before ordering, and there is no clock
// or randomness anywhere.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Main sleeve: seasoned coins reclaiming after a shallow pullback.
const MAIN = {
  reserveMin: 25, // SOL of real reserve: the coin has proven demand
  reserveMax: 70, // above this the graduation crowd makes fills chaotic
  minTrades: 40,
  dip: 0.09, // at least 9% below the all-time peak price
  bounce: 0.04, // at least 4% above the recent trough
  windowSlots: 400, // flow/bounce lookback
  minBuyers: 2, // distinct buyers inside the window
  flowRatio: 0.3, // buy volume at least this multiple of sell volume
  sizeSol: 0.5, // further capped by the 1%-of-reserve order cap
  takeProfit: 0.45,
  stopLoss: 0.12,
  holdSlots: 10_000,
  trailArm: 0.15,
  trailGap: 0.03,
};

// Guardrail sleeve: small scalps, only while round-trip pace is behind.
const FILLER = {
  reserveMin: 3,
  reserveMax: 70,
  minTrades: 15,
  dip: 0.05,
  bounce: 0.02,
  sizeSol: 0.03,
  takeProfit: 0.09,
  stopLoss: 0.09,
  holdSlots: 1_500,
  trailArm: 0.06,
  trailGap: 0.03,
  maxOpen: 3, // never crowd out the main sleeve
  startAfterSlots: 12_000,
  targetCoins: 26, // aim past the 20-coin bar with margin
  windowSlots: 100_000, // a 6-hour window is roughly this many slots
};

const COOLDOWN_SLOTS = 20_000; // per coin, between entry attempts
const MIN_ORDER_SOL = 0.02; // comfortably above the 0.01 round-trip bar
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1_500;

interface RecentTrade {
  slot: number;
  signedSol: number; // + buy, - sell
  user: string;
  price: number;
}

interface CoinWatch {
  peakPrice: number;
  trades: number;
  recent: RecentTrade[];
  lastBuySlot: number;
}

interface PositionWatch {
  kind: 'main' | 'filler';
  entrySlot: number;
  peakPrice: number;
}

const watch = new Map<string, CoinWatch>();
const positions = new Map<string, PositionWatch>();
const kindByMint = new Map<string, 'main' | 'filler'>();
const boughtCoins = new Set<string>(); // filled buys of at least 0.01 SOL
const roundTripped = new Set<string>();
let firstSlot: number | null = null;

function watchFor(mint: string): CoinWatch {
  let w = watch.get(mint);
  if (!w) {
    w = { peakPrice: 0, trades: 0, recent: [], lastBuySlot: -1_000_000_000 };
    watch.set(mint, w);
  }
  return w;
}

function curvePrice(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function feeRate(state: BotState): number {
  const f = state.hello.fees;
  return (f.protocol_bps_fallback + f.creator_bps_fallback) / 10_000;
}

function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

// Fold this batch's fills and trade events into the local watch state.
// Returns the mints that traded in this batch (entry candidates).
function absorb(state: BotState, batch: Batch): string[] {
  if (firstSlot === null) firstSlot = batch.slot;
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
      boughtCoins.add(fill.mint);
    }
    if (fill.side === 'sell' && boughtCoins.has(fill.mint)) {
      roundTripped.add(fill.mint);
      kindByMint.delete(fill.mint);
      positions.delete(fill.mint);
    }
  }
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const w = watchFor(e.mint);
    const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
    w.trades += 1;
    if (price > w.peakPrice) w.peakPrice = price;
    const sol = Number(e.sol_amount) / SOL;
    w.recent.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol, user: e.user, price });
    while (w.recent.length > 0 && w.recent[0].slot < batch.slot - MAIN.windowSlots) {
      w.recent.shift();
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      traded.push(e.mint);
    }
  }
  return traded;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const fee = feeRate(state);
  for (const [mint, holding] of state.positions) {
    const price = curvePrice(state, mint);
    if (price === null) continue;
    let pw = positions.get(mint);
    if (!pw) {
      pw = { kind: kindByMint.get(mint) ?? 'main', entrySlot: batch.slot, peakPrice: price };
      positions.set(mint, pw);
    }
    if (price > pw.peakPrice) pw.peakPrice = price;
    if (hasPending(state, mint, 'sell')) continue;
    const cfg = pw.kind === 'filler' ? FILLER : MAIN;
    const value = (Number(holding.token_amount) * price) / (1 + fee);
    const ret = value / Number(holding.cost_lamports) - 1;
    const age = batch.slot - pw.entrySlot;
    const trailing =
      pw.peakPrice > 0 &&
      value / Number(holding.cost_lamports) > 1 && // only trail a winner
      price < pw.peakPrice * (1 - cfg.trailGap) &&
      pw.peakPrice >= price / (1 - cfg.trailArm);
    const armed =
      pw.peakPrice > 0 &&
      (Number(holding.token_amount) * pw.peakPrice) / (1 + fee) / Number(holding.cost_lamports) - 1 >=
        cfg.trailArm;
    if (ret >= cfg.takeProfit || ret <= -cfg.stopLoss || age >= cfg.holdSlots || (armed && trailing)) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  // Drop watch rows for positions that are gone (completed / flattened).
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint)) positions.delete(mint);
  }
  return orders;
}

interface Candidate {
  mint: string;
  kind: 'main' | 'filler';
  reserveSol: number;
  amountLamports: bigint;
}

function entryCandidates(state: BotState, batch: Batch, traded: string[]): Candidate[] {
  const elapsed = firstSlot === null ? 0 : batch.slot - firstSlot;
  const paceBehind =
    elapsed > FILLER.startAfterSlots &&
    roundTripped.size + state.positions.size <
      (FILLER.targetCoins * elapsed) / FILLER.windowSlots + 3;
  const out: Candidate[] = [];
  for (const mint of traded) {
    if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const w = watchFor(mint);
    if (batch.slot - w.lastBuySlot <= COOLDOWN_SLOTS) continue;
    const price = curvePrice(state, mint);
    if (price === null || w.peakPrice <= 0) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    const trough = w.recent.reduce((m, t) => Math.min(m, t.price), price);

    const tryKind = (kind: 'main' | 'filler'): Candidate | null => {
      const cfg = kind === 'main' ? MAIN : FILLER;
      if (reserveSol < cfg.reserveMin || reserveSol > cfg.reserveMax) return null;
      if (w.trades < cfg.minTrades) return null;
      if (price > w.peakPrice * (1 - cfg.dip)) return null;
      if (price < trough * (1 + cfg.bounce)) return null;
      if (kind === 'main') {
        let buyVol = 0;
        let sellVol = 0;
        const buyers = new Set<string>();
        for (const t of w.recent) {
          if (t.signedSol > 0) {
            buyVol += t.signedSol;
            buyers.add(t.user);
          } else {
            sellVol -= t.signedSol;
          }
        }
        if (buyers.size < MAIN.minBuyers) return null;
        if (buyVol < MAIN.flowRatio * Math.max(sellVol, 0.01)) return null;
      }
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.floor(cfg.sizeSol * SOL));
      const amount = (want < cap ? want : cap) * 98n / 100n;
      if (amount < BigInt(Math.floor(MIN_ORDER_SOL * SOL))) return null;
      return { mint, kind, reserveSol, amountLamports: amount };
    };

    const main = tryKind('main');
    if (main) {
      out.push(main);
    } else if (paceBehind && state.positions.size < FILLER.maxOpen) {
      const filler = tryKind('filler');
      if (filler) out.push(filler);
    }
  }
  // Deterministic order: main sleeve first, then largest reserve, then mint.
  out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'main' ? -1 : 1;
    if (b.reserveSol !== a.reserveSol) return b.reserveSol - a.reserveSol;
    return a.mint < b.mint ? -1 : 1;
  });
  return out;
}

await runBot({
  onBatch(state, batch) {
    const traded = absorb(state, batch);
    const orders = exitOrders(state, batch);
    let committed = state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    for (const cand of entryCandidates(state, batch, traded)) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (committed >= state.hello.caps.max_open_positions) break;
      if (cand.amountLamports + state.txFeeLamports() > freeCash) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.amountLamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      watchFor(cand.mint).lastBuySlot = batch.slot;
      kindByMint.set(cand.mint, cand.kind);
      committed += 1;
      freeCash -= cand.amountLamports + state.txFeeLamports();
    }
    return orders;
  },
});
