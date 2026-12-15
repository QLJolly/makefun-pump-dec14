// Pump.fun 6H Paper Sprint bot: disciplined early-launch small tickets.
//
// Idea: most new bonding curves die quickly, and curve fees (~1.25% each way)
// plus latency punish indiscriminate sniping. This bot only buys a young coin
// after demand looks broad rather than manufactured: several distinct buyers,
// buy volume well ahead of sell volume, no single buyer dominating, and the
// creator has not sold. Tickets are small (a few hundredths of a SOL, also
// capped by the harness at 1% of real reserves), at most five positions are
// open at once, and every position has a hard stop, a take-profit, a trailing
// exit once it has run, and a time stop so capital recycles into fresh coins.
// Pacing relaxes the entry bar as the window ages if the 20-coin guardrail is
// behind schedule, and entries stop late in the window so positions can close
// as round trips instead of being flattened at the end.
//
// Deterministic: decisions depend only on the event stream, never on clocks,
// randomness, or anything outside this repository.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
// A 6-hour window is roughly 54,000 slots at ~0.4s per slot. Only used for
// pacing (guardrail schedule, late-window entry cutoff), never for pricing.
const WINDOW_SLOTS = 54_000;
const GUARDRAIL_COINS = 20;

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  buyers: Set<string>;
  sellers: Set<string>;
  buySol: number;
  sellSol: number;
  biggestBuySol: number;
  creatorSold: boolean;
  trades: number;
  lastTradeSlot: number;
  // Spot price (virtual SOL per virtual token, scaled) at creation, so entry
  // can refuse coins that have already multiplied many times over.
  startPrice: number;
  decided: boolean;
}

interface Held {
  mint: string;
  entrySlot: number;
  peakValueSol: number;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
let firstSlot: number | null = null;

function priceOf(virtualSol: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualSol) / Number(virtualToken);
}

// Estimated SOL back from selling `tokens` into the curve now, after the
// ~1.25% curve fee. Constant-product: out = vSol * tokens / (vToken + tokens).
function sellValueSol(
  tokens: bigint,
  virtualSol: bigint,
  virtualToken: bigint,
): number {
  if (tokens === 0n || virtualToken === 0n) return 0;
  const gross =
    (Number(virtualSol) * Number(tokens)) /
    (Number(virtualToken) + Number(tokens));
  return (gross / SOL) * 0.9875;
}

interface Bar {
  minBuyers: number;
  minBuySol: number;
  maxAgeSlots: number;
  maxPriceMultiple: number;
  ticketSol: number;
}

// Entry bar by pacing: strict early, looser if the coin-count guardrail is
// behind the schedule the elapsed window implies.
function entryBar(elapsedFrac: number, roundTripsDone: number): Bar {
  const behind = roundTripsDone < GUARDRAIL_COINS * elapsedFrac - 2;
  if (elapsedFrac > 0.75 || behind) {
    return {
      minBuyers: 5,
      minBuySol: 1.2,
      maxAgeSlots: 2_400,
      maxPriceMultiple: 9,
      ticketSol: 0.04,
    };
  }
  return {
    minBuyers: 8,
    minBuySol: 2.5,
    maxAgeSlots: 1_500,
    maxPriceMultiple: 6,
    ticketSol: 0.06,
  };
}

function qualifies(coin: Coin, slot: number, bar: Bar): boolean {
  const age = slot - coin.createdSlot;
  if (age < 2 || age > bar.maxAgeSlots) return false;
  if (coin.creatorSold) return false;
  if (coin.buyers.size < bar.minBuyers) return false;
  if (coin.buySol < bar.minBuySol) return false;
  // Demand must be broad: no single wallet is most of the buying, and
  // sellers have not already taken a large share back out.
  if (coin.biggestBuySol > 0.45 * coin.buySol) return false;
  if (coin.sellSol > 0.3 * coin.buySol) return false;
  if (coin.sellers.size > coin.buyers.size / 2) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const elapsedFrac = Math.min(1, elapsed / WINDOW_SLOTS);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's events into per-coin demand statistics.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            creator: e.creator,
            createdSlot: e.slot,
            buyers: new Set(),
            sellers: new Set(),
            buySol: 0,
            sellSol: 0,
            biggestBuySol: 0,
            creatorSold: false,
            trades: 0,
            lastTradeSlot: e.slot,
            startPrice: priceOf(
              BigInt(e.virtual_quote_reserves),
              BigInt(e.virtual_token_reserves),
            ),
            decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          // First seen mid-life (created before the window): age unknown,
          // so it can never pass the early-launch age test. Track it only
          // so held-position exits can see creator sells.
          coin = {
            mint: e.mint,
            creator: e.creator,
            createdSlot: e.slot - WINDOW_SLOTS,
            buyers: new Set(),
            sellers: new Set(),
            buySol: 0,
            sellSol: 0,
            biggestBuySol: 0,
            creatorSold: false,
            trades: 0,
            lastTradeSlot: e.slot,
            startPrice: 0,
            decided: true,
          };
          coins.set(e.mint, coin);
        }
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        coin.trades += 1;
        coin.lastTradeSlot = e.slot;
        if (e.is_buy) {
          coin.buyers.add(e.user);
          coin.buySol += sol;
          if (sol > coin.biggestBuySol) coin.biggestBuySol = sol;
        } else {
          coin.sellers.add(e.user);
          coin.sellSol += sol;
          if (e.user === coin.creator || e.user === e.creator) {
            coin.creatorSold = true;
          }
        }
      }
    }

    // Register fills: a filled buy starts exit tracking; any sell fill for a
    // held mint clears it. Rejected/failed buys free the mint to be skipped
    // for good (no chasing a coin whose price ran during latency).
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        held.set(f.mint, {
          mint: f.mint,
          entrySlot: batch.slot,
          peakValueSol: 0,
          sellSent: false,
        });
      }
      if (f.side === 'sell' && f.status === 'filled') held.delete(f.mint);
    }
    // Positions the harness closed (completion/flatten/writeoff) vanish from
    // the account; drop stale exit tracking for them.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- Exits first: freeing a slot matters more than a new entry. ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const track = held.get(mint);
      if (track === undefined || track.sellSent) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const valueSol = sellValueSol(
        pos.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (valueSol > track.peakValueSol) track.peakValueSol = valueSol;
      const ret = valueSol / costSol - 1;
      const peakRet = track.peakValueSol / costSol - 1;
      const coin = coins.get(mint);
      const holdSlots = batch.slot - track.entrySlot;
      const quietSlots =
        coin === undefined ? 0 : batch.slot - coin.lastTradeSlot;

      let exit = false;
      if (ret <= -0.28) exit = true; // hard stop
      // Take profit only past a double: on the dev window, cutting winners
      // at +60%/+85% gave back most of the edge, because the payoff here is
      // right-tailed — a few coins running several-fold pay for the many
      // small stops. The trailing exit below still protects a run that
      // stalls before doubling.
      else if (ret >= 1.2) exit = true;
      else if (peakRet >= 0.4 && valueSol <= 0.78 * track.peakValueSol) {
        exit = true; // trailing exit after a real run
      } else if (coin !== undefined && coin.creatorSold && ret < 0.25) {
        exit = true; // creator dumping: leave unless well in profit
      } else if (holdSlots > 4_500) exit = true; // ~30 min time stop
      else if (quietSlots > 900 && ret < 0.1) exit = true; // dead coin
      else if (elapsedFrac > 0.94) exit = true; // close before flatten

      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 3_000,
        });
        track.sellSent = true;
      }
    }

    // ---- Entries. ----
    const roundTripsDone = everBought.size;
    const bar = entryBar(elapsedFrac, roundTripsDone);
    // Stop opening late unless the guardrail is still unmet.
    const entriesOpen =
      elapsedFrac < 0.86 ||
      (roundTripsDone < GUARDRAIL_COINS + 2 && elapsedFrac < 0.93);
    if (!entriesOpen) return orders;

    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch will free slots only after they fill, so they do
    // not count here; committedPositionCount already covers pending buys.
    let freeCash = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // Rank fresh candidates by breadth of demand, then buy volume, so a
    // batch with several qualifiers spends its slots on the broadest ones.
    const candidates: Coin[] = [];
    for (const coin of coins.values()) {
      if (coin.decided || everBought.has(coin.mint)) continue;
      if (batch.slot - coin.createdSlot > bar.maxAgeSlots) {
        coin.decided = true; // too old now, never reconsider
        continue;
      }
      if (qualifies(coin, batch.slot, bar)) candidates.push(coin);
    }
    candidates.sort(
      (a, b) =>
        b.buyers.size - a.buyers.size || b.buySol - a.buySol,
    );

    for (const coin of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      const curve = state.curves.get(coin.mint);
      if (curve === undefined || curve.complete) {
        coin.decided = true;
        continue;
      }
      // Refuse coins that already multiplied far past their launch price:
      // broad demand at 10x is usually exit liquidity, not a fresh launch.
      if (coin.startPrice > 0) {
        const now = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (now > bar.maxPriceMultiple * coin.startPrice) {
          coin.decided = true;
          continue;
        }
      }
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (reserveSol < 1.2 || reserveSol > 45) continue; // wait or too late
      const cap = state.maxBuyLamports(coin.mint);
      // Ticket: base size, nudged up for very broad demand, never above cap.
      const breadthBoost = coin.buyers.size >= 16 ? 1.4 : 1;
      let ticket = BigInt(
        Math.round(bar.ticketSol * breadthBoost * SOL),
      );
      if (ticket > cap) ticket = cap;
      // Guardrail round trips need at least 0.01 SOL; keep a margin above it.
      if (ticket < 15_000_000n) continue;
      if (freeCash < ticket + tx) break;
      orders.push({
        side: 'buy',
        mint: coin.mint,
        quote_lamports: ticket,
        max_slippage_bps: 1_200,
      });
      coin.decided = true;
      everBought.add(coin.mint);
      freeCash -= ticket + tx;
      slotsFree -= 1;
    }
    return orders;
  },
});
