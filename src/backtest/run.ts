import { Chain, mid } from "../pricing.ts";
import type { OptType } from "../types.ts";
import { CLOSE, type Day } from "./day.ts";

export interface Costs { slippage: number; feePerLeg: number } // slippage: 0 = mid, 1 = full bid/ask cross
export interface BtLeg { qty: 1 | -1; type: OptType; strike: number }
export interface Trade { strategy: string; date: string; entry: number; exit: number; legs: BtLeg[]; open: number; close: number; risk: number; pnl: number; r: number; reason: string }
export interface Signal { minute: number; legs: BtLeg[]; exit: (m: number, value: number, open: number) => string | null; last: number }
/** Finished earlier days only: strategies cannot see how today ends. */
export interface Past { moves: number[] }
export interface Strategy { name: string; signal(day: Day, past: Past): Signal | null }

/** Value of the package. side 1 = cost to open (negative is a credit), -1 = proceeds from closing. */
function fill(day: Day, m: number, legs: BtLeg[], side: 1 | -1, slip: number): number | null {
  let v = 0, half = 0;
  for (const l of legs) { const q = day.quote(m, l.type, l.strike); if (!q) return null; v += l.qty * mid(q); half += (q.ask - q.bid) / 2; }
  return v + side * half * slip;
}
const payoff = (legs: BtLeg[], s: number) => legs.reduce((v, l) => v + l.qty * Math.max(0, l.type === "call" ? s - l.strike : l.strike - s), 0);

/** Signals act on minute m; every fill, in and out, uses the next minute's quotes. */
export function execute(day: Day, name: string, sig: Signal, c: Costs): Trade | null {
  const entry = sig.minute + 1, open = fill(day, entry, sig.legs, 1, c.slippage);
  if (open === null) return null;
  const outcomes = [0, ...sig.legs.map((l) => l.strike), 1e6].map((s) => payoff(sig.legs, s));
  const risk = (open - Math.min(...outcomes)) * 100;
  if (!(risk > 0) || open >= Math.max(...outcomes)) return null; // no way to win, or no way to lose: bad quotes
  let reason = "", exit = CLOSE, close: number | null = null;
  for (let m = entry + 1; m < CLOSE && close === null; m++) {
    if (!reason) {
      const v = fill(day, m, sig.legs, -1, c.slippage);
      if (v !== null) reason = sig.exit(m, v, open) ?? "";
      if (!reason && m >= sig.last) reason = "time";
    }
    if (reason) { close = fill(day, m + 1, sig.legs, -1, c.slippage); exit = m + 1; }
  }
  let sides = 2;
  if (close === null) {
    const s = day.recentSpot(CLOSE); if (!Number.isFinite(s)) return null;
    close = payoff(sig.legs, s); exit = CLOSE; reason = "expired"; sides = 1;
  }
  const pnl = (close - open) * 100 - sig.legs.length * sides * c.feePerLeg;
  return { strategy: name, date: day.date, entry, exit, legs: sig.legs, open, close, risk, pnl, r: pnl / risk, reason };
}

const nearest = (xs: number[], x: number) => xs.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a));
/** First 5-minute close outside the 9:30-10:30 range, before noon. */
function breakout(day: Day): { minute: number; dir: 1 | -1; hi: number; lo: number } | null {
  const or = Array.from({ length: 61 }, (_, i) => day.spotAt(570 + i)).filter(Number.isFinite);
  if (or.length < 50) return null;
  const hi = Math.max(...or), lo = Math.min(...or);
  if ((hi - lo) / lo < 0.002) return null;
  for (let m = 635; m <= 720; m += 5) { const s = day.spotAt(m); if (s > hi) return { minute: m, dir: 1, hi, lo }; if (s < lo) return { minute: m, dir: -1, hi, lo }; }
  return null;
}
function condor(day: Day): { legs: BtLeg[]; em: number } | null {
  let c: Chain;
  try { c = new Chain(day.chain(630), CLOSE - 630); } catch { return null; }
  const pick = (type: OptType, target: number) => {
    let best: number | null = null, err = 0.05;
    for (const k of c.strikes) if (type === "call" ? k > c.spot : k < c.spot) {
      const d = c.delta(type, k), e = d === null ? 1 : Math.abs(Math.abs(d) - target); if (e < err) { err = e; best = k; } }
    return best;
  };
  const sp = pick("put", .25), lp = pick("put", .10), sc = pick("call", .25), lc = pick("call", .10);
  if (sp === null || lp === null || sc === null || lc === null || lp >= sp || lc <= sc) return null;
  return { em: c.expectedMove, legs: [{ qty: -1, type: "put", strike: sp }, { qty: 1, type: "put", strike: lp }, { qty: -1, type: "call", strike: sc }, { qty: 1, type: "call", strike: lc }] };
}
// Credits are negative, so -v is the cost to buy back. Take half the credit; stop at twice the credit.
const creditExit = (_m: number, v: number, open: number) => (-v <= -open * 0.5 ? "target" : -v >= -open * 2 ? "stop" : null);
const LOOKBACK = 20, RICH = 1.1;

export const strategies: Strategy[] = [
  { name: "Opening range spread", signal(day) {
    const b = breakout(day); if (!b) return null;
    const type: OptType = b.dir === 1 ? "put" : "call", pool = day.strikes.filter((k) => (b.dir === 1 ? k <= b.lo : k >= b.hi));
    if (!pool.length) return null;
    const short = b.dir === 1 ? pool.at(-1)! : pool[0];
    return { minute: b.minute, last: CLOSE, exit: () => null, legs: [{ qty: -1, type, strike: short }, { qty: 1, type, strike: short - b.dir * 15 }] };
  } },
  { name: "Condor, rich days only", signal(day, past) {
    const s = day.spotAt(630); if (past.moves.length < LOOKBACK || !Number.isFinite(s)) return null;
    const c = condor(day), typical = past.moves.slice(-LOOKBACK).reduce((a, b) => a + b, 0) / LOOKBACK;
    return c && c.em / s >= typical * RICH ? { minute: 630, legs: c.legs, last: 900, exit: creditExit } : null;
  } },
  { name: "Condor, every day", signal(day, past) { // control: shows whether the filter helps
    const c = past.moves.length < LOOKBACK ? null : condor(day); return c && { minute: 630, legs: c.legs, last: 900, exit: creditExit };
  } },
  { name: "Trend buyer", signal(day) {
    const b = breakout(day); if (!b) return null;
    const type: OptType = b.dir === 1 ? "call" : "put", k = nearest(day.strikes, day.spotAt(b.minute));
    const c = day.quote(b.minute, "call", k), p = day.quote(b.minute, "put", k); if (!c || !p) return null;
    const far = nearest(day.strikes, k + b.dir * (mid(c) + mid(p))); if (far === k) return null;
    const half = (b.hi + b.lo) / 2;
    return { minute: b.minute, last: 930, legs: [{ qty: 1, type, strike: k }, { qty: -1, type, strike: far }],
      exit: (m) => (b.dir === 1 ? day.spotAt(m) <= half : day.spotAt(m) >= half) ? "failed breakout" : null };
  } },
];

export function backtest(days: Iterable<Day>, costs: Costs[], skip: (date: string) => boolean = () => false, dropped: Record<string, number> = {}): Trade[][] {
  const out: Trade[][] = costs.map(() => []), past: Past = { moves: [] };
  for (const day of days) {
    if (skip(day.date)) continue;
    for (const s of strategies) {
      const sig = s.signal(day, past);
      if (sig) costs.forEach((c, i) => { const t = execute(day, s.name, sig, c); if (t) out[i].push(t); else dropped[s.name] = (dropped[s.name] ?? 0) + 1; });
    }
    const a = day.spotAt(630), z = day.recentSpot(CLOSE);
    if (Number.isFinite(a) && Number.isFinite(z)) past.moves.push(Math.abs(z / a - 1));
  }
  return out;
}
