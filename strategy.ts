// Cushion runner: buy confirmed momentum at 30 SOL real reserve, add on the
// way to 42, let winners run to completion, cut losers fast. Equity floor
// 9.5 SOL caps total risk so a window with no runners cannot wipe capital.
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
export const P = {
  confirm: 15,        // real reserve (SOL) that confirms a runner
  chase: 35,          // keep adding while reserve below this
  maxAgeSec: 86400,     // only fresh coins
  minBuyers: 20,
  maxSellRatio: 1.5,  // sell volume / buy volume
  floor: 8.0,         // equity floor, SOL
  riskFrac: 2.0,      // stake budget = riskFrac * (equity - floor)
  startFrac: 0.4,     // first buy share of budget
  maxOpen: 5,
  stopFrac: 0.8,     // exit if position value < stopFrac * cost
  trailFrac: 0.5,     // exit if reserve < trailFrac * peak reserve
  exitReserve: 70,    // take profit near completion (~85)
  stallSec: 1800,     // exit stale positions
};

interface Coin {
  born: number; buyers: Set<string>; buyVol: number; sellVol: number;
  peak: number; entered: boolean; spent: number; bornSlot: number;
  lastAdd: number;
}

export function createStrategy(p = P) {
  const coins = new Map<string, Coin>();
  const entryTime = new Map<string, number>();

  function coin(mint: string, t: number, slot: number): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = { born: t, buyers: new Set(), buyVol: 0, sellVol: 0, peak: 0,
            entered: false, spent: 0, bornSlot: slot, lastAdd: 0 };
      coins.set(mint, c);
    }
    return c;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      let now = 0;
      for (const ev of batch.events) {
        const t = Number(ev.timestamp ?? 0);
        if (t > now) now = t;
        if (ev.event === 'CreateEvent') coin(ev.mint, t, ev.slot);
        if (ev.event === 'TradeEvent') {
          const c = coin(ev.mint, t, ev.slot);
          const amt = Number(ev.quote_amount) / SOL;
          if (ev.is_buy) { c.buyers.add(ev.user); c.buyVol += amt; }
          else c.sellVol += amt;
          const reserve = Number(ev.real_quote_reserves) / SOL;
          if (reserve > c.peak) c.peak = reserve;
        }
      }
      if (!now) return orders;

      const cash = Number(state.cash) / SOL;
      let equity = cash;
      for (const [mint, h] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve && curve.virtual_token_reserves > 0n) {
          equity += Number(h.token_amount) *
            Number(curve.virtual_quote_reserves) /
            Number(curve.virtual_token_reserves) / SOL;
        }
      }
      const budget = Math.max(0, p.riskFrac * (equity - p.floor));

      // exits first
      for (const [mint, h] of state.positions) {
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (!curve || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        const value = curve.virtual_token_reserves > 0n
          ? Number(h.token_amount) * Number(curve.virtual_quote_reserves) /
            Number(curve.virtual_token_reserves) / SOL : 0;
        const cost = Number(h.cost_lamports) / SOL;
        const held = now - (entryTime.get(mint) ?? now);
        const exit = reserve >= p.exitReserve || (cost > 0 && value > 1.2 * cost) ||
          (cost > 0 && value < p.stopFrac * cost) ||
          (c && c.peak > p.confirm && reserve < p.trailFrac * c.peak) ||
          held > p.stallSec;
        if (exit && h.token_amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: h.token_amount,
                        max_slippage_bps: 3000 });
          if (c) c.spent = 0; // entered stays true: never re-enter a coin
          entryTime.delete(mint);
        }
      }

      // entries and adds
      const open = state.positions.size;
      const candidates: { mint: string; reserve: number; c: Coin }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        const c = coins.get(mint);
        if (!c) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        const held0 = state.positions.has(mint);
        // capitulation dip: was a runner, now 35-60% of peak reserve
        if (held0) { if (reserve < 5) continue; }
        else if (c.peak < 30 || reserve < 0.35 * c.peak ||
                 reserve > 0.6 * c.peak) continue;
        if (now - c.born > p.maxAgeSec) continue;
        if (c.buyers.size < p.minBuyers) continue;
        if (c.buyVol > 0 && c.sellVol / c.buyVol > p.maxSellRatio) continue;
        candidates.push({ mint, reserve, c });
      }
      candidates.sort((a, b) => b.reserve - a.reserve);

      let spentTotal = 0;
      for (const c of coins.values()) spentTotal += c.spent;
      for (const { mint, reserve, c } of candidates) {
        if (orders.length >= 12) break;
        const held = state.positions.has(mint);
        if (!held && c.entered) continue;
        if (!held && open + orders.filter(o => o.side === 'buy').length >= p.maxOpen) continue;
        if (held && (reserve > p.chase || reserve < c.lastAdd + 5)) continue;
        const room = budget - spentTotal;
        if (room <= 0.02) break;
        const cap = reserve * 0.009; // under 1% reserve order cap
        let size = held ? 0.02 : 0.04;
        size = Math.min(size, cap, cash * 0.9, room);
        if (size < 0.02) continue;
        orders.push({ side: 'buy', mint,
                      quote_lamports: BigInt(Math.floor(size * SOL)),
                      max_slippage_bps: 3000 });
        c.entered = true;
        c.lastAdd = reserve;
        c.spent += size;
        spentTotal += size;
        if (!entryTime.has(mint)) entryTime.set(mint, now);
      }
      return orders;
    },
  };
}
