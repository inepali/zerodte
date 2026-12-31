import type { Config } from "./config.ts";
import { clock, type MarketEvent } from "./calendar.ts";
import type { DayState, Position, Proposal, Trade } from "./types.ts";

/** Ideas that use up today's limits: paper ideas, tickets still waiting for you, and trades you took. Ones you passed on don't. */
const counted = (st: DayState): (Position | Trade)[] => st.positions
  .filter((p) => !p.ticket || p.ticket.state === "live" || p.ticket.state === "taken")
  .map((p) => st.trades.find((t) => t.id === p.id) ?? p);

export function exposure(st: DayState): { realized: number; atRisk: number; open: number; count: number } {
  const xs = counted(st), open = xs.filter((x) => x.status === "open");
  return { count: xs.length, open: open.length,
    realized: xs.reduce((s, x) => s + (x.status === "closed" ? x.pnl ?? 0 : 0), 0),
    atRisk: open.reduce((s, x) => s + x.maxLossPerContract * x.contracts, 0) };
}

/** Time and account checks that need no market data. Returns the reason to stay out, or null. */
export function entryBlock(cfg: Config, st: DayState, symbol: string, minute: number, close: number, evs: MarketEvent[], now: number): string | null {
  const earliest = cfg.entry.early.on ? cfg.entry.early.from : cfg.entry.earliest;
  const latest = Math.min(cfg.entry.latest, close - cfg.entry.minMinutesBeforeClose);
  if (minute < earliest) return `before ${clock(earliest)} entry window`;
  if (minute > latest) return `after ${clock(latest)} entry cutoff`;
  for (const e of evs) if (e.minute > 570 && minute >= e.minute - 90 && minute < e.minute + 45) return `${e.name} at ${clock(e.minute)}`;
  if ([...st.positions, ...st.trades.filter((t) => t.date === st.date)].some((p) => p.symbol === symbol && p.status === "open")) return "already have an open idea";
  const x = exposure(st);
  if (x.open >= cfg.risk.maxOpen) return "max open ideas reached";
  if (x.count >= cfg.risk.maxTradesPerDay) return "max ideas for the day reached";
  if (st.positions.filter((p) => p.ticket).length >= cfg.ticket.maxPerDay) return "enough tickets for one day";
  if ((st.cooldownUntil[symbol] ?? 0) > now) return "cooling down after a veto";
  return null;
}
export function lossBlock(cfg: Config, st: DayState, p: Proposal): string | null {
  const { realized, atRisk } = exposure(st);
  const worst = Math.max(0, -realized) + atRisk + p.maxLossPerContract * p.contracts;
  return worst > cfg.risk.maxDailyLoss ? `worst case $${worst.toFixed(0)} would pass the $${cfg.risk.maxDailyLoss} daily cap` : null;
}
