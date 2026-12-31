// Reads the orders you really placed in Robinhood and records them, so fills don't have to be typed in. It only reads.
import { InputError, recordClose, recordFill, profit, sameSpread, type Ctx } from "./trades.ts";
import { say } from "./team.ts";
import type { Leg, OptType, StrategyName, Trade } from "./types.ts";

export interface Placed { order: any; agentic: boolean }
/** One spread from its opening fill until it was fully bought back. */
export interface Round { id: string; symbol: string; strategy: StrategyName; legs: Leg[]; contracts: number; credit: number; openedAt: number; closed: number; debit: number; closedAt: number; agentic: boolean }
const num = (x: unknown) => (x === null || x === undefined || x === "" ? NaN : Number(x));

/** The kind of credit spread these legs make, or null for anything else. */
export function kindOf(legs: Leg[]): StrategyName | null {
  const one = (side: string, type: string) => { const x = legs.filter((l) => l.side === side && l.type === type); return x.length === 1 ? x[0].strike : null; };
  const sp = one("sell", "put"), bp = one("buy", "put"), sc = one("sell", "call"), bc = one("buy", "call");
  const puts = sp !== null && bp !== null && bp < sp, calls = sc !== null && bc !== null && bc > sc;
  if (legs.length === 2) return puts ? "put credit spread" : calls ? "call credit spread" : null;
  return legs.length === 4 && puts && calls && sp! <= sc! ? (sp === sc ? "iron butterfly" : "iron condor") : null;
}

/** Turns orders into spreads expiring on this date. Adding to a spread averages the credit; buying it all back ends the round. */
export function rounds(placed: Placed[], date: string, roots: Record<string, string>): Round[] {
  const parts = placed.flatMap(({ order: o, agentic }) => (["open", "close"] as const).flatMap((effect) => {
    const symbol = Object.keys(roots).find((s) => roots[s] === o.chain_symbol || s === o.chain_symbol), rows: any[] = (o.legs ?? []).filter((l: any) => l.position_effect === effect);
    if (!symbol || ![2, 4].includes(rows.length) || rows.some((l) => l.expiration_date !== date || Number(l.ratio_quantity ?? 1) !== 1)) return [];
    const done = rows.map((l) => { const e: any[] = l.executions ?? [], n = e.reduce((s, x) => s + num(x.quantity), 0); return { l, n, avg: e.reduce((s, x) => s + num(x.price) * num(x.quantity), 0) / n, at: Math.max(...e.map((x) => Date.parse(x.timestamp))) }; });
    const n = Math.min(...done.map((d) => d.n)), at = Math.max(...done.map((d) => d.at));
    if (!(n >= 1) || !Number.isFinite(at) || done.some((d) => !Number.isFinite(d.avg))) return [];
    // Legs are kept as they were opened, so a closing order is turned around.
    const legs: Leg[] = done.map(({ l }) => ({ side: (effect === "open" ? l.side === "sell" : l.side === "buy") ? "sell" : "buy", type: l.option_type as OptType, strike: num(l.strike_price), delta: NaN }));
    const price = done.reduce((s, d, i) => s + (legs[i].side === "sell" ? d.avg : -d.avg), 0), strategy = kindOf(legs);
    return strategy ? [{ id: String(o.id), effect, symbol, strategy, legs, n: Math.floor(n), price, at, agentic }] : [];
  })).sort((a, b) => a.at - b.at || (a.effect === "open" ? -1 : 1));
  const out: Round[] = [];
  for (const p of parts) {
    const r = out.findLast((x) => x.symbol === p.symbol && x.agentic === p.agentic && x.closed < x.contracts && sameSpread(x.legs, p.legs));
    if (p.effect === "open") {
      if (r) { r.credit = (r.credit * r.contracts + p.price * p.n) / (r.contracts + p.n); r.contracts += p.n; }
      else out.push({ id: p.id, symbol: p.symbol, strategy: p.strategy, legs: p.legs, contracts: p.n, credit: p.price, openedAt: p.at, closed: 0, debit: 0, closedAt: 0, agentic: p.agentic });
    } else if (r) { r.debit = (r.debit * r.closed + p.price * p.n) / (r.closed + p.n); r.closed += p.n; r.closedAt = p.at; }
  }
  return out;
}

const cents = (x: number) => Math.round(x * 1e4) / 1e4, waiting = (t: Trade) => !!t.closing && ["sending", "working", "unknown"].includes(t.closing.state);
/** Brings the bot's trades in line with what Robinhood shows. Returns what changed, for an alert. */
export function apply(ctx: Ctx, list: Round[]): string[] {
  const { st, cfg, now, journal } = ctx, news: string[] = [];
  for (const r of list) {
    if (st.ignored?.includes(r.id)) continue;
    const name = `${r.symbol} ${r.strategy}`, link = { rh: r.id, agentic: r.agentic, at: r.openedAt };
    try {
      const mine = (t: Trade) => t.date === st.date && t.symbol === r.symbol && sameSpread(t.legs, r.legs);
      let t = st.trades.find((x) => x.rh === r.id) ?? st.trades.find((x) => !x.rh && mine(x));
      const credit = cents(r.credit);
      if (!t) {
        const idea = st.positions.findLast((p) => p.symbol === r.symbol && sameSpread(p.legs, r.legs) && !st.trades.some((x) => x.id === p.id));
        t = recordFill(ctx, { id: idea?.id ?? `rh-${r.id}`, credit, contracts: r.contracts }, { ...link, found: r }).trade;
        news.push(`${name}: ${r.contracts} at ${credit.toFixed(2)}. ${r.closed >= r.contracts ? "Recorded." : `Watching it now${r.agentic ? "" : ". It's outside your Agentic account, so close it in Robinhood"}.`}`);
      } else if (t.status === "open" && !waiting(t) && (Math.abs(t.credit - credit) > 0.0001 || t.contracts !== r.contracts)) t = recordFill(ctx, { id: t.id, credit, contracts: r.contracts }, link).trade;
      else { t.rh = r.id; t.agentic = r.agentic; }
      if (r.closed < r.contracts) {
        if (r.closed > (t.boughtBack ?? 0)) { t.boughtBack = r.closed; say(st, now, "desk", "monitor", `${r.closed} of ${r.contracts} ${name} bought back. Watching until the rest is closed.`); }
        continue;
      }
      const debit = cents(Math.max(0, r.debit));
      if (t.status === "open") {
        if (waiting(t) && t.closing!.state !== "unknown") continue; // Close now is following this order itself
        recordClose(ctx, { id: t.id, debit }, r.closedAt);
        news.push(`${name} closed at ${debit.toFixed(2)}. Result about ${t.pnl! < 0 ? "-" : ""}$${Math.abs(t.pnl!).toFixed(0)}.`);
      } else if (!t.edited && Math.abs((t.debit ?? 0) - debit) > 0.0001) { t.debit = t.mark = debit; t.pnl = profit(cfg, t, debit, debit > 0); journal("trade_close", t, now); }
    } catch (e) { if (!(e instanceof InputError)) throw e; console.error(`${name} from Robinhood wasn't recorded: ${e.message}`); }
  }
  return news;
}
