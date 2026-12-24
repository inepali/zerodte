// Synthetic market for the demo and tests. Not real prices, and results on it say nothing about profitability.
import { price, YEAR_MIN } from "./pricing.ts";
import type { Bar, OptQuote, Provider } from "./types.ts";

export type Scenario = "up" | "down" | "range" | "reversal";
export const SIM_DATE = "2027-01-05", SIM_OPEN = Date.parse("2027-01-05T14:30:00Z");
export function sim(kind: Scenario, seed = 1): Provider {
  let s = seed * 7919 + 17;
  const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const walk = (n: number, drift: (i: number) => number, revert: number) => {
    const out = [0]; for (let i = 1; i <= n; i++) out.push(out[i - 1] * (1 - revert) + drift(i) + gauss() * 0.00016); return out; };
  const drift = (i: number) => kind === "up" ? 0.000022 : kind === "down" ? -0.000022 : kind === "reversal" ? (i < 45 ? 0.00006 : -0.00009) : 0;
  const day = walk(390, drift, kind === "range" ? 0.04 : 0), prior = walk(390, () => 0, 0.02);
  const base: Record<string, number> = { SPX: 7000, SPY: 700, QQQ: 620 };
  const spotAt = (sym: string, now: number) => base[sym] * (1 + day[Math.max(0, Math.min(390, Math.floor((now - SIM_OPEN) / 60_000)))]);
  const mk = (path: number[], start: number, sym: string): Bar[] => Array.from({ length: 78 }, (_, i) => {
    const w = path.slice(i * 5, i * 5 + 6).map((x) => base[sym] * (1 + x));
    return { t: start + i * 300_000, o: w[0], h: Math.max(...w), l: Math.min(...w), c: w.at(-1)!, v: 1e6 }; });
  return {
    bars: async (sym, now) => [...mk(prior, SIM_OPEN - 86_400_000, sym), ...mk(day, SIM_OPEN, sym)].filter((b) => b.t <= now),
    async chain(sym, _date, now) {
      const f = spotAt(sym, now), step = sym === "SPX" ? 5 : 1, t = Math.max(1, 390 - (now - SIM_OPEN) / 60_000) / YEAR_MIN, out: OptQuote[] = [];
      for (let k = Math.ceil((f * 0.96) / step) * step; k < f * 1.04; k += step) for (const type of ["call", "put"] as const) {
        const m = price(type, f, k, t, 0.2 + Math.max(0, (f - k) / f) * 2), half = Math.max(sym === "SPX" ? 0.05 : 0.01, m * 0.01);
        out.push({ root: sym === "SPX" ? "SPXW" : sym, type, strike: k, bid: Math.max(0, m - half), ask: m + half, quoteTime: now });
      }
      return out;
    },
    vix: async () => 16,
  };
}
