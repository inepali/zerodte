// Track record from the journal. Fills can be corrected or reopened, so the last word on each trade wins.
import type { Position, Trade } from "./types.ts";

export interface Line { group: string; trades: number; winPct: number; total: number; avg: number; worst: number }
export interface Record_ { paper: Line[]; real: Line[]; avgFillVsPlan: number | null }

function lines(xs: { strategy: string; pnl?: number }[]): Line[] {
  if (!xs.length) return [];
  const line = (group: string, ys: { pnl?: number }[]): Line => {
    const p = ys.map((y) => y.pnl!), sum = p.reduce((a, b) => a + b, 0);
    return { group, trades: p.length, winPct: Math.round((100 * p.filter((x) => x > 0).length) / p.length), total: Math.round(sum), avg: Math.round(sum / p.length), worst: Math.round(Math.min(...p)) };
  };
  const by = Object.groupBy(xs, (x) => x.strategy) as Record<string, typeof xs>;
  return [line("All", xs), ...Object.entries(by).map(([k, v]) => line(k, v))];
}
export function closedTrades(rows: any[]): Trade[] {
  const real = new Map<string, Trade>();
  for (const r of rows) {
    if (r.event === "trade_close") real.set(r.id, r);
    else if (r.event === "trade_reopen" || r.event === "trade_remove") real.delete(r.id);
  }
  return [...real.values()].filter((t) => Number.isFinite(t.pnl));
}
export function record(rows: any[]): Record_ {
  const paper = rows.filter((r) => r.event === "exit" && Number.isFinite(r.pnl)) as Position[], real = closedTrades(rows);
  return { paper: lines(paper), real: lines(real),
    avgFillVsPlan: real.length ? real.reduce((s, t) => s + t.credit - t.plannedCredit, 0) / real.length : null };
}
