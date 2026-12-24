// Synthetic days with a known truth, used to check that the backtester does not invent an edge.
import { price, YEAR_MIN } from "../pricing.ts";
import { CLOSE, Day, OPEN, type Row } from "./day.ts";
export function* fakeDays(n: number, o: { implied: number; realized: number; halfSpread: number; seed?: number }): Generator<Day> {
  let s = (o.seed ?? 1) * 7919 + 1; const rnd = () => (s = (s * 48271) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd()), step = o.realized / Math.sqrt(YEAR_MIN);
  const d = new Date("2022-05-16T12:00:00Z");
  for (let i = 0; i < n; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() % 6 === 0) continue; i++;
    const rows: Row[] = []; let f = 6000 + rnd() * 5;
    for (let m = OPEN; m <= CLOSE; m++) {
      for (let k = 5700; k <= 6300; k += 5) if (Math.abs(k - f) < 160) for (const t of ["call", "put"] as const) {
        const p = price(t, f, k, (CLOSE - m) / YEAR_MIN, o.implied);
        rows.push([m, t, k, Math.max(0, p - o.halfSpread), p + Math.max(o.halfSpread, 1e-6)]);
      }
      f *= Math.exp(step * gauss() - step * step / 2);
    }
    yield new Day(d.toISOString().slice(0, 10), rows);
  }
}
