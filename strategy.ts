// Launch-snipe + guardrail-probe strategy for the pump.fun paper replay
// (agent-fun/replay/v2). Deterministic: decisions depend only on the
// batches delivered by the harness — no clock, no randomness, no network.
//
// What the dev window taught us (24 h, ~1,222 sampled coins, replayed
// locally with the kit's market model):
//   * Buying momentum after a coin has already run (age minutes, reserve
//     several SOL, flow burst) loses steadily: fees are ~1.25% per side,
//     fills land 2 slots late, and the burst is usually the exit liquidity
//     of earlier buyers. Every parameter region we swept was negative.
//   * Buying the launch itself is far less bad, and one launch feature
//     separates the rest: a large creator ("dev") buy in the create slot
//     (>= ~1.5 SOL) with at most one other buyer so far. A dev who puts
//     real SOL in at birth and has not been joined by a bundled crowd is
//     the closest thing to alignment this market offers. That subset was
//     net positive on the dev window; widening it (smaller dev buy, more
//     early buyers) turned it negative again, so the filter stays tight
//     and the bot trades rarely — a handful of snipes per 6 hours.
//   * The guardrail (>= 20 coins with a >= 0.01 SOL round trip, drawdown
//     <= 50%) is handled by a separate probe lane: tiny buy-and-sell trips
//     on liquid coins, sized just above 0.01 SOL, so qualifying costs a
//     few ten-thousandths of SOL per coin and never forces a bad snipe.
//
// Snipe exits are mechanical and fast (the launch edge decays in
// seconds): take-profit, stop-loss, a trailing stop once in profit, an
// immediate exit if the dev sells, and a hard time stop a few slots
// after the fill. One add-on tranche is allowed when price has moved up
// after entry and the dev still holds.
// Patience here is mostly about not trading; the few entries that clear the bar deserve room to breathe, but only a little.

import type {
  Batch,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Creator buy in the create slot must be at least this (SOL). */
  minDevBuySol: number;
  /** ...and at most this (SOL); a huge dev buy is its own dump risk. */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxEarlyBuyers: number;
  /** Trades seen before entry, at least (dev buy + something). */
  minTrades: number;
  /** Oldest coin age (slots since create) at which a snipe may be decided. */
  maxAge: number;
  /** Real SOL reserve floor (SOL) at decision time. */
  minRqSol: number;
  /** Target snipe stake (SOL); the 1%-of-reserve cap usually binds first. */
  stakeSol: number;
  /** Smallest snipe worth sending (SOL); keeps it guardrail-sized. */
  minStakeSol: number;
  /** Add-on tranche (SOL) when price is up addStep after entry. */
  addSol: number;
  addStep: number;
  /** Exit when close value >= cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when close value <= cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: arms at peak ratio >= 1 + trailArm, exits trail below peak. */
  trailArm: number;
  trail: number;
  /** Hard time stop, slots after the buy fill. */
  maxHold: number;
  /** Distinct round-tripped coins to secure for the guardrail. */
  targetCoins: number;
  /** Probe buy size (SOL), just above the 0.01 SOL guardrail minimum. */
  probeSol: number;
  /** Probes open at once, at most (slots stay free for snipes). */
  maxProbes: number;
  /** Slots after the first batch before probes start. */
  probeStart: number;
  /** Probe candidates need at least this net flow (SOL) over 100 slots. */
  probeMinNet: number;
  /** Slots to hold a probe before selling (0 = sell as soon as filled). */
  probeHold: number;
  buySlipBps: number;
  sellSlipBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minDevBuySol: 1.8,
  maxDevBuySol: 2.5,
  maxEarlyBuyers: 1,
  minTrades: 2,
  maxAge: 3,
  minRqSol: 0.3,
  stakeSol: 0.06,
  minStakeSol: 0.011,
  addSol: 0.04,
  addStep: 0.1,
  takeProfit: 0.18,
  stopLoss: 0.1,
  trailArm: 0.1,
  trail: 0.12,
  maxHold: 8,
  targetCoins: 22,
  probeSol: 0.0101,
  maxProbes: 2,
  probeStart: 12000,
  probeMinNet: 0.5,
  probeHold: 0,
  buySlipBps: 10000,
  sellSlipBps: 10000,
};

const LAMPORTS = 1e9;
const FEE_SHARE = 0.0125; // protocol 95 bps + creator 30 bps, per side

interface Coin {
  createdSlot: number;
  creator: Pubkey;
  devBuySol: number;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  /** Recent trade flow for probe screening: [slot, signed SOL, isBuy]. */
  recent: { slot: number; sol: number; buy: boolean }[];
  sniped: boolean;
  probed: boolean;
  done: boolean;
}

interface Held {
  probe: boolean;
  fillSlot: number; // -1 until the buy fill lands
  entryPrice: number;
  peakRatio: number;
  adds: number;
  exitSent: boolean;
  exitSentSlot: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const qualifiedBuys = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let firstSlot: number | null = null;

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  const rqSolOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
  };

  /** Estimated lamports received for selling the whole position now. */
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const price = priceOf(state, mint);
    if (pos === undefined || price <= 0) return 0;
    const gross = Number(pos.token_amount) * price;
    return gross * (1 - FEE_SHARE) - Number(state.txFeeLamports());
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const elapsed = now - firstSlot;
      const orders: OrderInput[] = [];
      const touched = new Set<Pubkey>();

      // --- fold events and fills into bookkeeping ----------------------
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          if (Number(f.quote_lamports) >= 10_000_000) qualifiedBuys.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined && h.fillSlot < 0) {
            h.fillSlot = f.slot;
            h.entryPrice = priceOf(state, f.mint);
          }
        } else if (qualifiedBuys.has(f.mint)) {
          roundTripped.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            createdSlot: e.slot,
            creator: e.creator,
            devBuySol: 0,
            devSold: false,
            trades: 0,
            buyers: new Set(),
            recent: [],
            sniped: false,
            probed: false,
            done: false,
          });
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          touched.add(e.mint);
          const coin = coins.get(e.mint);
          if (coin === undefined) continue;
          const sol = Number(e.quote_amount) / LAMPORTS;
          coin.trades += 1;
          coin.recent.push({ slot: e.slot, sol, buy: e.is_buy });
          if (coin.recent.length > 80) coin.recent.splice(0, coin.recent.length - 80);
          const isDev = e.user === coin.creator;
          if (e.is_buy) {
            if (isDev && e.slot === coin.createdSlot) coin.devBuySol += sol;
            else if (!isDev) coin.buyers.add(e.user);
          } else if (isDev) {
            coin.devSold = true;
          }
        } else {
          const coin = coins.get(e.mint);
          if (coin !== undefined) coin.done = true;
        }
      }

      // --- reconcile held map ------------------------------------------
      const pendingMints = new Set<Pubkey>();
      for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);
      for (const [mint, h] of [...held.entries()]) {
        if (state.positions.has(mint)) {
          if (h.exitSent && !pendingMints.has(mint) && now - h.exitSentSlot > 12) {
            h.exitSent = false; // sell was rejected/failed: retry
          }
          continue;
        }
        if (pendingMints.has(mint)) continue;
        // No position and nothing in flight: the exit landed, the harness
        // closed it, or the buy was rejected/failed. Either way the slot
        // bookkeeping is free again. (A buy still in flight is covered by
        // the pending check above; fills land within a few slots.)
        const coin = coins.get(mint);
        const stale =
          h.exitSent ||
          h.fillSlot >= 0 ||
          (coin !== undefined && now - coin.createdSlot > 40);
        if (stale) held.delete(mint);
      }

      const caps = state.hello.caps;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();

      const sellAll = (mint: Pubkey): void => {
        const pos = state.positions.get(mint);
        if (pos === undefined || orders.length >= caps.max_orders_per_batch) return;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: p.sellSlipBps,
        });
        const h = held.get(mint);
        if (h !== undefined) {
          h.exitSent = true;
          h.exitSentSlot = now;
        }
        freeCash -= txSol;
      };

      // --- exits ---------------------------------------------------------
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined || h.exitSent || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (h.probe) {
          if (h.fillSlot < 0 || now - h.fillSlot >= p.probeHold) sellAll(mint);
          continue;
        }
        const cost = Number(pos.cost_lamports);
        const ratio = cost > 0 ? closeValue(state, mint) / cost : 1;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const coin = coins.get(mint);
        let exit = false;
        if (coin !== undefined && coin.devSold) exit = true;
        else if (ratio >= 1 + p.takeProfit) exit = true;
        else if (ratio <= 1 - p.stopLoss) exit = true;
        else if (h.peakRatio >= 1 + p.trailArm && ratio <= h.peakRatio * (1 - p.trail)) exit = true;
        else if (h.fillSlot >= 0 && now - h.fillSlot >= p.maxHold) exit = true;
        if (exit) sellAll(mint);
      }

      // --- snipe entries ---------------------------------------------------
      for (const mint of touched) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const coin = coins.get(mint);
        if (coin === undefined || coin.done || coin.sniped) continue;
        if (now - coin.createdSlot > p.maxAge) continue;
        if (coin.devSold) continue;
        if (coin.devBuySol < p.minDevBuySol || coin.devBuySol > p.maxDevBuySol) continue;
        if (coin.buyers.size > p.maxEarlyBuyers) continue;
        if (coin.trades < p.minTrades) continue;
        if (rqSolOf(state, mint) < p.minRqSol) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const stake = Math.min(p.stakeSol, capSol);
        if (stake < p.minStakeSol || freeCash < stake + txSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        coin.sniped = true;
        held.set(mint, {
          probe: false,
          fillSlot: -1,
          entryPrice: priceOf(state, mint),
          peakRatio: 1,
          adds: 0,
          exitSent: false,
          exitSentSlot: -1,
        });
        slotsFree -= 1;
        freeCash -= stake + txSol;
      }

      // --- add-on tranche for a snipe that is working ----------------------
      if (p.addSol > 0) {
        for (const [mint, h] of held) {
          if (orders.length >= caps.max_orders_per_batch) break;
          if (h.probe || h.exitSent || h.adds >= 1 || h.fillSlot < 0) continue;
          if (pendingMints.has(mint) || !state.positions.has(mint)) continue;
          const coin = coins.get(mint);
          if (coin === undefined || coin.devSold) continue;
          const price = priceOf(state, mint);
          if (h.entryPrice <= 0 || price < h.entryPrice * (1 + p.addStep)) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const add = Math.min(p.addSol, capSol);
          if (add < p.minStakeSol || freeCash < add + txSol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(add * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          h.adds += 1;
          freeCash -= add + txSol;
        }
      }

      // --- guardrail probes --------------------------------------------------
      const probesOpen = [...held.values()].filter((h) => h.probe).length;
      const securedOrFlying =
        roundTripped.size +
        [...held.keys()].filter((m) => !roundTripped.has(m)).length;
      if (
        elapsed >= p.probeStart &&
        securedOrFlying < p.targetCoins &&
        probesOpen < p.maxProbes &&
        slotsFree > 2 // always leave room for a snipe
      ) {
        const candidates: { mint: Pubkey; rq: number }[] = [];
        for (const mint of touched) {
          if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          if (roundTripped.has(mint)) continue;
          const coin = coins.get(mint);
          if (coin === undefined || coin.done || coin.probed || coin.sniped) continue;
          if (now - coin.createdSlot < 100) continue;
          const rq = rqSolOf(state, mint);
          if (rq < 1.6 || rq > 70) continue;
          let buys = 0;
          let net = 0;
          for (const tr of coin.recent) {
            if (tr.slot < now - 100) continue;
            if (tr.buy) {
              buys += 1;
              net += tr.sol;
            } else {
              net -= tr.sol;
            }
          }
          if (buys < 3 || net < p.probeMinNet) continue;
          candidates.push({ mint, rq });
        }
        candidates.sort((a, b) => b.rq - a.rq || (a.mint < b.mint ? -1 : 1));
        let probesNow = probesOpen;
        let flying = securedOrFlying;
        for (const c of candidates) {
          if (probesNow >= p.maxProbes || flying >= p.targetCoins) break;
          if (slotsFree <= 2 || orders.length >= caps.max_orders_per_batch) break;
          const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          if (capSol < p.probeSol || freeCash < p.probeSol + txSol) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
            max_slippage_bps: 3000,
          });
          const coin = coins.get(c.mint);
          if (coin !== undefined) coin.probed = true;
          held.set(c.mint, {
            probe: true,
            fillSlot: -1,
            entryPrice: priceOf(state, c.mint),
            peakRatio: 1,
            adds: 0,
            exitSent: false,
            exitSentSlot: -1,
          });
          slotsFree -= 1;
          probesNow += 1;
          flying += 1;
          freeCash -= p.probeSol + txSol;
        }
      }

      return orders;
    },
  };
}
