import { et } from "./calendar.ts";
import type { Bar, Regime } from "./types.ts";

const M5 = 300_000;
export const completed = (bars: Bar[], now: number) => bars.filter((b) => b.t + M5 <= now);

function ema(xs: number[], n: number): number {
  const k = 2 / (n + 1);
  return xs.reduce((e, x, i) => (i ? e + k * (x - e) : x), 0);
}
export function to15(bars: Bar[]): Bar[] {
  const g = new Map<number, Bar[]>();
  for (const b of bars) { const k = Math.floor(b.t / (3 * M5)); g.set(k, [...(g.get(k) ?? []), b]); }
  return [...g.values()].filter((x) => x.length === 3).map((x) => ({
    t: x[0].t, o: x[0].o, h: Math.max(...x.map((b) => b.h)), l: Math.min(...x.map((b) => b.l)), c: x[2].c, v: x.reduce((s, b) => s + b.v, 0) }));
}
export interface Read { regime: Regime; score: number; efficiency: number; vwap: number; orHigh: number; orLow: number; close: number; reasons: string[]; early?: boolean }

export function read(all: Bar[], date: string, early = false): Read | null {
  const today = all.filter((b) => et(b.t).date === date && et(b.t).minute >= 570);
  const or = today.filter((b) => et(b.t).minute < (early ? 585 : 600));
  const m15 = to15(all);
  if (or.length < (early ? 3 : 6) || today.length < (early ? 4 : 7) || all.length < 40 || m15.length < 12) return null;

  const vwapAt = (n: number) => {
    let pv = 0, v = 0;
    for (const b of today.slice(0, n)) { pv += ((b.h + b.l + b.c) / 3) * b.v; v += b.v; }
    return v > 0 ? pv / v : NaN;
  };
  const vwap = vwapAt(today.length), before = vwapAt(Math.max(1, today.length - 6));
  if (!Number.isFinite(vwap) || !Number.isFinite(before)) return null;
  const close = today.at(-1)!.c;
  const orHigh = Math.max(...or.map((b) => b.h)), orLow = Math.min(...or.map((b) => b.l));
  const closes = all.map((b) => b.c), c15 = m15.map((b) => b.c);
  const fast = ema(closes, 9), slow = ema(closes, 21), f15 = ema(c15, 5), s15 = ema(c15, 13);
  const confirm15: number = f15 > s15 && c15.at(-1)! > s15 ? 1 : f15 < s15 && c15.at(-1)! < s15 ? -1 : 0;

  const votes: [string, number][] = [
    ["VWAP", Math.sign(close - vwap)],
    ["5m EMA 9/21", Math.sign(fast - slow)],
    ["15m trend", confirm15],
    ["opening range", close > orHigh ? 1 : close < orLow ? -1 : 0],
    ["VWAP slope", Math.sign(vwap - before)],
  ];
  const score = votes.reduce((s, [, v]) => s + v, 0);
  // Net move / total path over the last hour: near 1 is a clean trend, near 0 is chop.
  // Early on, only today's bars count: the overnight gap would look like a clean trend.
  const w = early ? [today[0].o, ...today.map((b) => b.c)] : closes.slice(-13);
  const path = w.slice(1).reduce((s, x, i) => s + Math.abs(x - w[i]), 0);
  const efficiency = path ? Math.abs(w.at(-1)! - w[0]) / path : 0;
  const pad = (orHigh - orLow) * 0.25;

  let regime: Regime = "unclear";
  if (early) { if (Math.abs(score) === 5 && efficiency >= 0.3) regime = score > 0 ? "up" : "down"; }
  else if (score >= 4 && confirm15 === 1 && efficiency >= 0.3) regime = "up";
  else if (score <= -4 && confirm15 === -1 && efficiency >= 0.3) regime = "down";
  else if (Math.abs(score) <= 2 && efficiency < 0.3 && close <= orHigh + pad && close >= orLow - pad) regime = "range";
  const reasons = votes.map(([n, v]) => `${n} ${v > 0 ? "up" : v < 0 ? "down" : "neutral"}`);
  return { regime, score, efficiency, vwap, orHigh, orLow, close, reasons, ...(early ? { early } : {}) };
}
/** Requires the same read on two completed 5m bars in a row, to skip one-bar flickers. */
export function confirmed(all: Bar[], date: string, early = false): Read | null {
  // Until there are two full reads to compare, only a unanimous early one counts.
  if (early && all.filter((b) => et(b.t).date === date && et(b.t).minute >= 570).length < 8) return read(all, date, true);
  const now = read(all, date), prev = read(all.slice(0, -1), date);
  if (!now) return null;
  return prev && prev.regime === now.regime ? now : { ...now, regime: "unclear" };
}
