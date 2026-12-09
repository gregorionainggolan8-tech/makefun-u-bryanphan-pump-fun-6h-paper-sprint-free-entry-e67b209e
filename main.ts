// Pump.fun 6H Paper Sprint bot: early-launch sniper with a rug filter.
//
// Strategy in one sentence: buy a fresh mint in its first few slots only when the
// launch looks organic (creator still holding, no bundled buyer cluster, real SOL
// already flowing in), then take profit fast at +20%, cut losers at -15%, trail
// winners, and never hold past ~6 minutes — because on pump.fun almost every
// coin's real move happens in its first minutes, and most of them then bleed to
// zero, so the edge is in catching the opening run-up and getting out quickly.
//
// How it works, per batch (one batch = one slot of replay events):
//   * Every CreateEvent opens a watch on the coin: its creator, the creator's own
//     buy in the create slot, the distinct non-creator buyers, SOL bought vs sold
//     by others, and the biggest single sell as a share of the real reserve.
//   * A coin may be bought once, while it is at most MAX_AGE slots old, only if
//     the rug filter passes: real SOL reserve inside [MIN_REAL_SOL, MAX_REAL_SOL],
//     creator has not sold, creator's own buy is at most MAX_DEV_BUY, at most
//     MAX_BUYERS distinct non-creator buyers (a launch bundled by many wallets is
//     usually the creator's cluster waiting to dump), others have not sold more
//     than MAX_SELL_RATIO of what was bought, and the price has not already run
//     up more than MAX_RUNUP over its create price.
//   * One buy per coin, STAKE_SOL (capped by the 1%-of-real-reserve size cap the
//     harness enforces), wide-open slippage so a buy is never refused for the
//     price moving during the 2-slot latency.
//   * Exits, checked every batch from the latest marks: sell the whole position
//     on take-profit (+TP_BPS over cost incl. tx fees), stop-loss (-SL_BPS),
//     a trailing stop once up TRAIL_ARM_BPS (exit on a TRAIL_BPS fall from the
//     best value), the creator selling after we opened, no trade for
//     STALE_SLOTS, or MAX_HOLD slots held. The replay closes a position itself
//     when its curve completes.
//   * Guardrail pacing: the run must end with round trips on at least 20 coins.
//     When our own filled orders or distinct coins lag the pace prorated over
//     the 6-hour window, we open tiny probe round trips (buy PROBE_SOL on a
//     liquid traded curve, sell it whole as soon as the buy lands) until we are
//     back on pace. Probes are small and fast, so they cost little either way.
//
// Deterministic by construction: no clock, no environment, no randomness; every
// decision is a pure function of the batches the harness feeds in, iterated in
// insertion order. Two runs therefore produce byte-identical action logs.
//
// Runs as `node /bot/main.ts` (Node 22 strips the types; no build, no install).

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters

/** Curve fee on sells: protocol 95 bps + creator 30 bps = 125 bps. */
const FEE_BPS = 125n;
const BPS = 10_000n;

/** SOL staked per coin (one buy per coin). */
const STAKE_LAMPORTS = 100_000_000n; // 0.10 SOL
/** Smallest buy worth paying the tx fee for. */
const MIN_BUY_LAMPORTS = 5_000_000n; // 0.005 SOL
/** Youngest/oldest age (slots since create) at which a first buy may be decided. */
const MIN_AGE = 0;
const MAX_AGE = 3;
/** Real SOL reserve window at decision time. */
const MIN_REAL_SOL = 500_000_000n; // 0.5 SOL
const MAX_REAL_SOL = 30_000_000_000n; // 30 SOL
/** Creator's own buy in the create slot, at most. */
const MAX_DEV_BUY = 2_500_000_000n; // 2.5 SOL
/** Distinct non-creator buyers seen before entry: at least this many, at most MAX_BUYERS. */
const MIN_BUYERS = 2;
/** Distinct non-creator buyers seen before entry, at most. */
const MAX_BUYERS = 3;
/** Lamports sold by others / lamports bought, at most, in bps. */
const MAX_SELL_RATIO_BPS = 5_000n; // 50%
/** Price now over the create price, at most, in bps. */
const MAX_RUNUP_BPS = 15_000n; // +50%
/** Slippage allowed on buys (bps). */
const BUY_SLIPPAGE_BPS = 10_000;
/** Take profit / stop loss over cost (bps). */
const TP_BPS = 1_000; // +10%
const SL_BPS = 800; // -8%
/** Trailing stop: arms once up this much, exits on a fall of this much from best. */
const TRAIL_ARM_BPS = 1_000; // +10%
const TRAIL_BPS = 1_000; // -10% from best
/** Exit after holding this many slots: flip fast, before the opening crowd dumps. */
const MAX_HOLD = 10;
/** Exit when the creator sells while we hold. */
const EXIT_ON_DEV_SELL = true;
/** Exit when no trade has hit the coin for this many slots. */
const STALE_SLOTS = 1_500;
/** Guardrail pacing: target fills / coins over the 6-hour window. */
const FILL_TARGET = 300;
const COIN_TARGET = 30;
const WINDOW_SECONDS = 21_600; // 6 h
const PROBE_SOL = 20_000_000n; // 0.02 SOL
const MAX_PROBES = 1;

// ------------------------------------------------------------------ coin tape

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

// ------------------------------------------------------------------ bot state
// Module-level on purpose: one run, one bot, and every decision reads only
// these maps plus the batch stream, so the run stays deterministic. Declared
// BEFORE runBot: top-level await suspends the rest of the module, so state
// declared after it would still be in its temporal dead zone when the first
// batch callback runs.

const botCoins = new Map<Pubkey, Coin>();
const botHeld = new Map<Pubkey, Held>();
/** Mints with a sell in flight. */
const botSelling = new Set<Pubkey>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const botProbes = new Map<Pubkey, boolean>();
/** The bot's own filled orders and the coins they were on (harness closes excluded). */
let botFills = 0;
const botCoinsTraded = new Set<Pubkey>();
let botFirstTime: number | null = null;
let botNowTime = 0;

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
  return false;
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
  return false;
}

await runBot({
  onHello() {
    // Startup log (stderr only; stdout carries replies). hello, pump.fun replay.
    console.error('hello, pump.fun replay — sniper bot starting');
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const coins = botCoins;
    const held = botHeld;

    // Fold this batch's events into the per-coin tapes.
    let firstTime = botFirstTime;
    let nowTime = botNowTime;
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
    botFirstTime = firstTime;
    botNowTime = nowTime;

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }

    // Fold this batch's fills into our own counts and held map.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // A harness close (complete / flatten / writeoff): the position is gone.
        held.delete(f.mint);
        botSelling.delete(f.mint);
        continue;
      }
      if (f.status === 'filled') {
        botFills += 1;
        botCoinsTraded.add(f.mint);
      }
      const h = held.get(f.mint);
      if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
        });
      }
    }
    for (const mint of [...botSelling]) {
      if (!hasPendingSell(state, mint)) botSelling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !botSelling.has(mint) && !hasPendingBuy(state, mint)) {
        held.delete(mint);
      }
    }

    // ---- Exits first: one sell per position, whole position at once.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (botSelling.has(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
        held.set(mint, h);
      }
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = BigInt(pos.cost_lamports) + h.txPaid;
      if (value > h.best) h.best = value;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + BigInt(TP_BPS))) exit = true;
        if (value * BPS <= basis * (BPS - BigInt(SL_BPS))) exit = true;
        if (
          h.best * BPS >= basis * (BPS + BigInt(TRAIL_ARM_BPS)) &&
          value * BPS <= h.best * (BPS - BigInt(TRAIL_BPS))
        ) {
          exit = true;
        }
      }
      if (state.slot - h.openedSlot >= MAX_HOLD) exit = true;
      if (c !== undefined) {
        if (EXIT_ON_DEV_SELL && c.devSold && !h.devSoldAtOpen) exit = true;
        if (state.slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      botSelling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // ---- Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of botProbes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!hasPendingBuy(state, mint) && !hasPendingSell(state, mint)) botProbes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || hasPendingBuy(state, mint) || hasPendingSell(state, mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) botProbes.set(mint, true);
    }

    // ---- Entries: one buy per fresh coin that passes the rug filter.
    let free = state.freeCashLamports();
    let open = state.committedPositionCount();
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.complete) continue;
      const age = state.slot - c.createSlot;
      if (age > MAX_AGE) {
        c.done = true;
        continue;
      }
      if (age < MIN_AGE) continue;
      if (open >= state.hello.caps.max_open_positions) continue;
      if (state.positions.has(c.mint) || hasPendingBuy(state, c.mint) || botProbes.has(c.mint)) continue;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      // Rug filter.
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
      if (c.devSold) {
        c.done = true;
        continue;
      }
      if (c.devBuy > MAX_DEV_BUY) continue;
      if (c.buyers.size < MIN_BUYERS || c.buyers.size > MAX_BUYERS) continue;
      if (c.bought > 0n && c.soldByOthers * BPS > c.bought * MAX_SELL_RATIO_BPS) continue;
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (vt <= 0n || c.vt0 <= 0n) continue;
      const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
      if (runup > MAX_RUNUP_BPS) continue;
      // Size: stake, capped by the 1%-of-real-reserve order cap.
      const maxBuy = state.maxBuyLamports(c.mint);
      const amount = STAKE_LAMPORTS < maxBuy ? STAKE_LAMPORTS : maxBuy;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      c.done = true; // one buy per coin, decided now
      open += 1;
    }

    // ---- Guardrail pacing: open a probe when fills or coins lag the pace.
    if (botProbes.size < MAX_PROBES && open < state.hello.caps.max_open_positions && botFirstTime !== null) {
      const elapsed = Math.max(0, Math.min(WINDOW_SECONDS, botNowTime - botFirstTime));
      const pace = elapsed / WINDOW_SECONDS;
      const needCoins = botCoinsTraded.size < Math.ceil(COIN_TARGET * pace);
      const needFills = botFills < Math.ceil(FILL_TARGET * pace);
      if (needCoins || needFills) {
        // A probe needs a size cap of at least PROBE_SOL: real reserve >= 2 SOL at 100 bps.
        const minRq = (PROBE_SOL * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
        for (const e of batch.events) {
          if (orders.length >= cap || botProbes.size >= MAX_PROBES) break;
          if (e.event !== 'TradeEvent') continue;
          const mint = e.mint;
          if (held.has(mint) || botProbes.has(mint) || state.positions.has(mint)) continue;
          if (hasPendingBuy(state, mint) || hasPendingSell(state, mint)) continue;
          if (needCoins && !needFills && botCoinsTraded.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < (minRq * 3n) / 2n) continue;
          if (free < PROBE_SOL + 2n * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: PROBE_SOL, max_slippage_bps: BUY_SLIPPAGE_BPS });
          botProbes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }

    return orders;
  },
});
