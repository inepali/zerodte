import type { Config } from "./config.ts";
import { clock, type MarketEvent } from "./calendar.ts";
import type { DayState, Proposal } from "./types.ts";

/** Time and account checks that need no market data. Returns the reason to stay out, or null. */
export function entryBlock(cfg: Config, st: DayState, symbol: string, minute: number, close: number, evs: MarketEvent[], now: number): string | null {
  const latest = Math.min(cfg.entry.latest, close - cfg.entry.minMinutesBeforeClose);
  if (minute < cfg.entry.earliest) return `before ${clock(cfg.entry.earliest)} entry window`;
  if (minute > latest) return `after ${clock(latest)} entry cutoff`;
  for (const e of evs) if (e.minute > 570 && minute >= e.minute - 90 && minute < e.minute + 45) return `${e.name} at ${clock(e.minute)}`;
  if (st.positions.some((p) => p.symbol === symbol && p.status === "open")) return "already have an open idea";
  if (st.positions.filter((p) => p.status === "open").length >= cfg.risk.maxOpen) return "max open ideas reached";
  if (st.positions.length >= cfg.risk.maxTradesPerDay) return "max ideas for the day reached";
  if ((st.cooldownUntil[symbol] ?? 0) > now) return "cooling down after a veto";
  return null;
}
export function lossBlock(cfg: Config, st: DayState, p: Proposal): string | null {
  const realized = st.positions.reduce((s, x) => s + (x.status === "closed" ? x.pnl ?? 0 : 0), 0);
  const open = st.positions.reduce((s, x) => s + (x.status === "open" ? x.maxLossPerContract * x.contracts : 0), 0);
  const worst = Math.max(0, -realized) + open + p.maxLossPerContract * p.contracts;
  return worst > cfg.risk.maxDailyLoss ? `worst case $${worst.toFixed(0)} would pass the $${cfg.risk.maxDailyLoss} daily cap` : null;
}
