import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { DIR, unpack } from "./day.ts";
import { fakeDays } from "./fake.ts";
import { FED_DAYS, HALF_DAYS } from "./past-events.ts";
import { backtest, strategies, type Trade } from "./run.ts";
import { stats, verdict } from "./stats.ts";

const demo = process.argv.includes("--demo"), files = existsSync(DIR) ? readdirSync(DIR).filter((f) => f.endsWith(".gz")).sort() : [];
if (!demo && files.length < 60) { console.error(`Found ${files.length} days in ${DIR}. Run \`npm run download\` first, or \`npm run backtest -- --demo\` for synthetic data.`); process.exit(1); }
if (demo) console.log("SYNTHETIC DATA with fairly priced options, so nothing should pass.\n");
const COSTS = [0, 0.5, 1].map((slippage) => ({ slippage, feePerLeg: 1 }));
const dates: string[] = [], skip = (d: string) => FED_DAYS.has(d) || HALF_DAYS.has(d);
function* load() { for (const f of files) if (!skip(f.slice(0, 10))) yield unpack(f.slice(0, 10), readFileSync(`${DIR}/${f}`)); }
function* track() { for (const d of demo ? fakeDays(250, { implied: 0.18, realized: 0.18, halfSpread: 0.05 }) : load()) { if (!skip(d.date)) dates.push(d.date); yield d; } }
const dropped: Record<string, number> = {}, runs = backtest(track(), COSTS, skip, dropped);
const cutoff = dates[Math.floor(dates.length * 0.6)], real = runs[1], by = (ts: Trade[], n: string) => ts.filter((t) => t.strategy === n);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`, usd = (x: number) => Math.round(x);
console.log(`${dates.length} days, ${dates[0]} to ${dates.at(-1)}. One contract, Fed days and half days skipped.\nDollars use realistic costs. "later" is the last 40% of days, from ${cutoff}.\n`);
console.table(Object.fromEntries(strategies.map((s) => { const x = stats(by(real, s.name)); return [s.name, x ? { trades: x.n, win: pct(x.win), "win needed": pct(x.breakeven), "profit factor": +x.pf.toFixed(2), "avg $": usd(x.avg), "total $": usd(x.total), "max drawdown $": usd(x.drawdown), "worst $": usd(x.worst) } : { trades: 0 }]; })));
console.table(Object.fromEntries(strategies.map((s) => {
  const ts = by(real, s.name), v = verdict(ts, cutoff, strategies.length), x = stats(ts), at = (i: number) => { const y = stats(by(runs[i], s.name)); return y ? pct(y.meanR) : "-"; };
  return [s.name, { "return on risk": x ? `${pct(x.meanR)} (${pct(x.loR)} to ${pct(x.hiR)})` : "-", earlier: v.early ? pct(v.early.meanR) : "-", later: v.late ? pct(v.late.meanR) : "-", "mid fills": at(0), "worst fills": at(2), verdict: v.text }];
})));
for (const [n, x] of Object.entries(dropped)) console.log(`Warning: ${n} had about ${Math.ceil(x / COSTS.length)} signals with unusable quotes. If that is more than a few, do not trust its result.`);
const daily = (n: string) => new Map(by(real, n).map((t) => [t.date, t.r])), a = daily("Condor, rich days only"), b = daily("Trend buyer"), both = dates.filter((d) => a.has(d) && b.has(d));
if (both.length > 30) {
  const m = (z: number[]) => z.reduce((p, q) => p + q, 0) / z.length, xs = both.map((d) => a.get(d)!), ys = both.map((d) => b.get(d)!), mx = m(xs), my = m(ys);
  const c = m(xs.map((x, i) => (x - mx) * (ys[i] - my))) / Math.sqrt(m(xs.map((x) => (x - mx) ** 2)) * m(ys.map((y) => (y - my) ** 2)));
  console.log(`Rich condor vs trend buyer, ${both.length} shared days: correlation ${c.toFixed(2)} (below 0 means they offset each other).`);
}
if (!demo) {
  writeFileSync("data/backtest-trades.csv", ["strategy,date,entry_min,exit_min,legs,open,close,risk,pnl,reason", ...real.map((t) => [`"${t.strategy}"`, t.date, t.entry, t.exit, t.legs.map((l) => `${l.qty > 0 ? "+" : "-"}${l.strike}${l.type[0].toUpperCase()}`).join(" "), t.open.toFixed(2), t.close.toFixed(2), t.risk.toFixed(0), t.pnl.toFixed(0), t.reason].join(","))].join("\n"));
  console.log("Every trade is in data/backtest-trades.csv");
}
console.log("Do not keep tuning rules until something passes: each retry makes a lucky pass more likely.");
