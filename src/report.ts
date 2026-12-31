import { history, readJournal } from "./io.ts";
const rows = readJournal(), h = history();
if (!rows.length) { console.log("No journal yet."); process.exit(); }
const by = (xs: any[], k: (x: any) => string) => Object.groupBy(xs, k) as Record<string, any[]>;
const show = (title: string, xs: object[]) => { console.log(`\n${title}`); if (xs.length) console.table(xs); else console.log("Nothing closed yet."); };
show("Trades you placed", h.real);
if (h.avgFillVsPlan !== null) console.log(`Your credit against the ticket: ${h.avgFillVsPlan >= 0 ? "+" : ""}${h.avgFillVsPlan.toFixed(2)} per share on average.`);
show("Every idea, on paper", h.paper);
show("The same ideas under each exit style", h.styles);
show("Early against regular entries, on paper", h.entries);
const n = Math.max(h.real[0]?.trades ?? 0, h.paper[0]?.trades ?? 0);
if (n && n < 50) console.log(`Only ${n} closed: too few to judge. Short premium looks good until its first large loss.`);
const skips = by(rows.filter((r) => r.event === "skip"), (x) => x.why.replace(/[\d.]+/g, "#").slice(0, 60));
console.log("\nTop reasons for staying out:"); Object.entries(skips).sort((a, b) => b[1].length - a[1].length).slice(0, 8).forEach(([w, x]) => console.log(`${x.length}  ${w}`));
