// "Check now": what the rules see at this moment. It only looks. It never writes a ticket, changes the day's state or asks Claude.
import { clock, et, events, session } from "./calendar.ts";
import type { Config } from "./config.ts";
import { Chain } from "./pricing.ts";
import { completed, confirmed } from "./regime.ts";
import { entryBlock, lossBlock } from "./risk.ts";
import { kind, pick } from "./strategy.ts";
import type { DayState, Leg, Provider } from "./types.ts";

export interface Look { symbol: string; read: string; reasons: string[]; spot: number | null; expectedMove: number | null; setup: { strategy: string; legs: Leg[]; credit: number; maxLoss: number } | null; blocks: string[]; error?: string }
export interface Scan { at: number; clock: string; market: string; vix: number | null; looks: Look[] }

export async function scan(cfg: Config, provider: Provider, st: DayState, now: number): Promise<Scan> {
  const { date, minute } = et(now), ses = session(date), out: Scan = { at: now, clock: clock(minute), market: "open", vix: null, looks: [] };
  if (!ses || minute < ses.open || minute >= ses.close) { out.market = !ses ? "closed today" : minute < ses.open ? "not open yet" : "closed"; return out; }
  const evs = events(date);
  out.vix = await provider.vix(now).catch(() => null);
  for (const s of cfg.symbols) {
    const look: Look = { symbol: s.symbol, read: "", reasons: [], spot: null, expectedMove: null, setup: null, blocks: [] };
    out.looks.push(look);
    try {
      const bars = completed(await provider.bars(s.signal, now), now), last = bars.at(-1)?.t ?? 0;
      if (!last || now - (last + 300_000) > cfg.data.maxBarAgeMin * 60_000) throw new Error("price bars are stale");
      const chain = new Chain((await provider.chain(s.symbol, date, now)).filter((q) => q.root === s.root), ses.close - minute), newest = chain.newestQuote();
      if (newest !== null && now - newest > cfg.data.maxQuoteAgeMin * 60_000) throw new Error("option quotes are stale or delayed");
      look.spot = chain.spot; look.expectedMove = chain.expectedMove;
      const r = confirmed(bars, date, cfg.entry.early.on);
      if (!r) { look.read = "too early to read, needs more of today's bars"; continue; }
      look.reasons = r.reasons;
      look.read = r.regime === "unclear" ? "no clear read" : r.regime === "range" ? "range day" : `trend ${r.regime}${r.early ? " (early read)" : ""}`;
      const why = entryBlock(cfg, st, s.symbol, minute, ses.close, evs, now);
      if (why) look.blocks.push(why);
      if (out.vix !== null && out.vix > cfg.entry.maxVix) look.blocks.push(`VIX is over ${cfg.entry.maxVix}`);
      if (r.regime === "unclear") { look.blocks.push("no setup without a clear read"); continue; }
      const res = pick(cfg, s, r, chain, minute);
      if ("no" in res) { look.blocks.push(res.no); continue; }
      const p = res.ok, loss = lossBlock(cfg, st, p);
      look.setup = { strategy: p.strategy, legs: p.legs, credit: p.credit, maxLoss: p.maxLossPerContract * p.contracts };
      if (loss) look.blocks.push(loss);
      if (st.plan && !st.plan.allowed[kind[p.strategy]]) look.blocks.push(`today's plan rules out the ${p.strategy}`);
    } catch (e) { look.error = e instanceof Error ? e.message : String(e); }
  }
  return out;
}

/** One look at a time, reused for a few seconds, so tapping the button repeatedly can't crowd out the exit checks. */
export function scanner(run: () => Promise<Scan>, reuseMs = 10_000): () => Promise<Scan> {
  let last: { at: number; p: Promise<Scan> } | null = null;
  return () => {
    if (last && Date.now() - last.at < reuseMs) return last.p;
    const p = run(); last = { at: Date.now(), p };
    p.then(() => { if (last?.p === p) last.at = Date.now(); }, () => { if (last?.p === p) last = null; });
    return p;
  };
}
