import { existsSync, readFileSync } from "node:fs";
import { JOURNAL } from "./io.ts";
if (!existsSync(JOURNAL)) { console.log("No journal yet."); process.exit(); }
const rows = readFileSync(JOURNAL, "utf8").trim().split("\n").map((l) => JSON.parse(l) as any);
const by = (xs: any[], k: (x: any) => string) => Object.groupBy(xs, k) as Record<string, any[]>;
const exits = rows.filter((r) => r.event === "exit");
const line = (n: string, xs: any[]) => {
  const p = xs.map((x) => x.pnl), sum = p.reduce((a, b) => a + b, 0);
  return { group: n, trades: p.length, "win %": Math.round((100 * p.filter((x) => x > 0).length) / p.length), "total $": Math.round(sum), "avg $": Math.round(sum / p.length), "worst $": Math.round(Math.min(...p)) };
};
if (exits.length) console.table([line("ALL", exits), ...Object.entries(by(exits, (x) => `${x.symbol} ${x.strategy}`)).map(([n, x]) => line(n, x))]);
else console.log("No closed ideas yet.");
if (exits.length && exits.length < 50) console.log(`Only ${exits.length} closed ideas: too few to judge. Short premium looks good until its first large loss.`);
const skips = by(rows.filter((r) => r.event === "skip"), (x) => x.why.replace(/[\d.]+/g, "#").slice(0, 60));
console.log("\nTop reasons for staying out:"); Object.entries(skips).sort((a, b) => b[1].length - a[1].length).slice(0, 8).forEach(([w, x]) => console.log(`${x.length}  ${w}`));
