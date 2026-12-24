import { clock, et, events, session } from "./calendar.ts";
import type { Config } from "./config.ts";
import { Chain } from "./pricing.ts";
import { completed, confirmed } from "./regime.ts";
import { entryBlock, lossBlock } from "./risk.ts";
import { packagePrice, pick } from "./strategy.ts";
import type { Brain, DayState, Journal, Notify, Position, Proposal, Provider } from "./types.ts";

export const newDay = (date: string): DayState => ({ date, positions: [], lastBar: {}, lastSpot: {}, cooldownUntil: {}, greeted: false });

export const legText = (p: Proposal) => p.legs.map((l) => `${l.side.toUpperCase()} ${l.strike} ${l.type}${Number.isFinite(l.delta) ? ` (${Math.abs(l.delta).toFixed(2)}Δ)` : ""}`).join("\n");
const usd = (x: number) => `${x < 0 ? "-" : ""}$${Math.abs(x).toFixed(0)}`;

export interface Deps { cfg: Config; provider: Provider; brain: Brain; notify: Notify; journal: Journal }

function closePosition(d: Deps, p: Position, cost: number, reason: string, now: number) {
  p.status = "closed"; p.closedAt = now; p.exitReason = reason; p.mark = cost;
  p.pnl = (p.credit - cost) * 100 * p.contracts - p.legs.length * 2 * d.cfg.fills.feePerLeg * p.contracts;
  d.journal("exit", p, now);
}

/** One pass: manage what is open first, then look for something new. Per-symbol errors never stop the other symbols. */
export async function tick(d: Deps, st: DayState, now: number): Promise<{ errors: string[] }> {
  const { cfg } = d, { date, minute } = et(now), ses = session(date), errors: string[] = [];
  if (!ses || date !== st.date || minute < ses.open) return { errors };
  const evs = events(date);

  if (minute >= ses.close) {
    for (const p of st.positions.filter((x) => x.status === "open")) {
      const spot = st.lastSpot[p.symbol] ?? p.spot;
      const value = p.legs.reduce((s, l) => s + (l.side === "sell" ? 1 : -1) * Math.max(0, l.type === "call" ? spot - l.strike : l.strike - spot), 0);
      closePosition(d, p, value, "expired (estimated from last seen price)", now);
      await d.notify(`${p.symbol} idea expired`, `Estimated ${usd(p.pnl!)}. The bot had no quote for a timed exit, so check your broker.`, 4);
    }
    return { errors };
  }
  if (!st.greeted) {
    st.greeted = true;
    const ev = evs.length ? evs.map((e) => `${e.name} ${clock(e.minute)}`).join(", ") : "none on the calendar";
    await d.notify("zerodte is watching", `${cfg.symbols.map((s) => s.symbol).join(", ")} until ${clock(ses.close)} ET. Big events: ${ev}.`, 2);
  }

  const vix = await d.provider.vix(now).catch(() => null);
  for (const s of cfg.symbols) {
    try {
      const open = st.positions.find((p) => p.symbol === s.symbol && p.status === "open");
      const block = entryBlock(cfg, st, s.symbol, minute, ses.close, evs, now);
      if (!open && block) continue;

      let bars = null, lastBar = 0;
      if (!open) {
        bars = completed(await d.provider.bars(s.signal, now), now);
        lastBar = bars.at(-1)?.t ?? 0;
        if (!lastBar || now - (lastBar + 300_000) > cfg.data.maxBarAgeMin * 60_000) throw new Error("price bars are stale");
        if (st.lastBar[s.symbol] === lastBar) continue; // already judged this bar
      }

      const quotes = (await d.provider.chain(s.symbol, date, now)).filter((q) => q.root === s.root);
      if (!quotes.length) throw new Error("no same-day options returned");
      const chain = new Chain(quotes, ses.close - minute);
      const newest = chain.newestQuote();
      if (newest !== null && now - newest > cfg.data.maxQuoteAgeMin * 60_000) throw new Error("option quotes are stale or delayed");
      st.lastSpot[s.symbol] = chain.spot;

      if (open) {
        const cost = packagePrice(chain, open.legs, "close", cfg.fills.slippage);
        if (cost === null) throw new Error("cannot price the open idea");
        open.mark = cost;
        const breached = open.strategy !== "iron butterfly" &&
          open.legs.some((l) => l.side === "sell" && (l.type === "call" ? chain.spot >= l.strike : chain.spot <= l.strike));
        const event = evs.find((e) => e.minute > 570 && minute >= e.minute - 15 && minute < e.minute + 45);
        const reason = cost <= open.credit * (1 - cfg.exit.takeProfitPct) ? "profit target hit"
          : cost >= open.credit * cfg.exit.stopMultiple ? "stop loss hit"
          : breached ? "short strike touched"
          : event ? `${event.name} coming up`
          : minute >= ses.close - cfg.exit.minutesBeforeClose ? "time exit" : null;
        if (reason) {
          closePosition(d, open, cost, reason, now);
          await d.notify(`CLOSE ${s.symbol} ${open.strategy}: ${reason}`,
            `Buy back near ${cost.toFixed(2)} (opened at ${open.credit.toFixed(2)}).\nPaper result: ${usd(open.pnl!)} on ${open.contracts} contract(s), fees included.`, 5);
        }
        continue;
      }

      const r = confirmed(bars!, date);
      st.lastBar[s.symbol] = lastBar;
      if (!r || r.regime === "unclear") continue;
      const skip = (why: string) => d.journal("skip", { symbol: s.symbol, regime: r.regime, why }, now);
      if (vix !== null && vix > cfg.entry.maxVix) { skip(`VIX ${vix} over limit`); continue; }
      const res = pick(cfg, s, r, chain, minute);
      if ("no" in res) { skip(res.no); continue; }
      const p = res.ok, loss = lossBlock(cfg, st, p);
      if (loss) { skip(loss); continue; }

      const news = await d.brain.news(now);
      if (news.status === "failed") { skip("news check failed"); continue; }
      if (news.status === "ok" && news.risk === "high") { skip(`high news risk: ${news.summary}`); st.cooldownUntil[s.symbol] = now + cfg.entry.vetoCooldownMin * 60_000; continue; }
      const review = await d.brain.review({ time: clock(minute), date, vix, events: evs, news, signal: s.signal, read: r, proposal: p });
      if (review.status === "failed") { skip("AI review failed"); continue; }
      if (review.verdict === "veto") { skip(`AI veto: ${review.reason}`); st.cooldownUntil[s.symbol] = now + cfg.entry.vetoCooldownMin * 60_000; continue; }

      const pos: Position = { ...p, id: `${date}-${s.symbol}-${minute}`, openedAt: now, status: "open" };
      st.positions.push(pos);
      d.journal("entry", { ...pos, read: r, news, review }, now);
      await d.notify(`${s.symbol} setup: ${p.strategy}${review.verdict === "caution" ? " (caution)" : ""}`, [
        legText(p),
        `Credit ~${p.credit.toFixed(2)} | max loss ${usd(p.maxLossPerContract * p.contracts)} | max gain ${usd(p.credit * 100 * p.contracts)}, before fees`,
        `Spot ${p.spot.toFixed(2)}, expected move ±${p.expectedMove.toFixed(2)}${vix ? `, VIX ${vix.toFixed(1)}` : ""}`,
        `Why (${s.signal} ${r.regime === "range" ? "range" : `trend ${r.regime}`}): ${r.reasons.join(", ")}`,
        `Exit: take profit at ${(p.credit * (1 - cfg.exit.takeProfitPct)).toFixed(2)}, stop at ${(p.credit * cfg.exit.stopMultiple).toFixed(2)}, out by ${clock(ses.close - cfg.exit.minutesBeforeClose)} ET`,
        news.status === "ok" ? `News (${news.risk} risk): ${news.summary}` : "News: not checked (AI is off)",
        review.status === "ok" ? `AI review: ${review.reason}` : "AI review: off",
      ].join("\n"), 4);
    } catch (e) {
      errors.push(`${s.symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { errors };
}
