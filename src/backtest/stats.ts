import type { Trade } from "./run.ts";
export interface Stats { n: number; win: number; breakeven: number; pf: number; avg: number; total: number; drawdown: number; worst: number; meanR: number; loR: number; hiR: number }
const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
export function stats(ts: Trade[], conf = 0.95): Stats | null {
  if (!ts.length) return null;
  const p = ts.map((t) => t.pnl), r = ts.map((t) => t.r), w = p.filter((x) => x > 0), l = p.filter((x) => x <= 0), gw = sum(w), gl = -sum(l);
  let eq = 0, peak = 0, dd = 0; for (const x of p) { eq += x; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  let s = 12345; const rnd = () => (s = (s * 48271) % 2147483647) / 2147483647;
  const boots = Array.from({ length: 4000 }, () => { let a = 0; for (let i = 0; i < r.length; i++) a += r[Math.floor(rnd() * r.length)]; return a / r.length; }).sort((a, b) => a - b);
  const aw = w.length ? gw / w.length : 0, al = l.length ? gl / l.length : 0;
  return { n: p.length, win: w.length / p.length, breakeven: aw + al ? al / (aw + al) : 0, pf: gl ? gw / gl : Infinity, avg: eq / p.length, total: eq, drawdown: dd, worst: Math.min(...p),
    meanR: sum(r) / r.length, loR: boots[Math.floor(4000 * (1 - conf) / 2)], hiR: boots[Math.ceil(4000 * (1 + conf) / 2) - 1] };
}
/** Split by date, not trade count, so every strategy faces the same later period. The bar rises with the number of strategies tested. */
export function verdict(ts: Trade[], cutoff: string, tests: number) {
  const early = stats(ts.filter((t) => t.date < cutoff)), late = stats(ts.filter((t) => t.date >= cutoff)), all = stats(ts, 1 - 0.05 / tests);
  const text = !all || !early || !late || all.n < 100 || late.n < 40 ? "TOO FEW TRADES"
    : all.meanR <= 0 ? "FAIL: loses after costs"
    : all.loR > 0 && early.meanR > 0 && late.meanR > 0 ? "PASS: paper trade next" : "NOT PROVEN: could be luck";
  return { text, early, late };
}
