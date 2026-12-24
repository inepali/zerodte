// Downloads 1-minute SPXW same-day quotes from a running Theta Terminal v3. Safe to stop and restart.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { et } from "../calendar.ts";
import { DIR, pack, parseTheta } from "./day.ts";
const [from = "2022-05-16", to = et(Date.now() - 86_400_000).date] = process.argv.slice(2), base = process.env.THETA_URL ?? "http://127.0.0.1:25503";
if (![from, to].every((x) => /^\d{4}-\d\d-\d\d$/.test(x)) || to >= et(Date.now()).date) { console.error("Usage: npm run download -- 2022-05-16 2026-12-23 (finished days only)"); process.exit(1); }
mkdirSync(DIR, { recursive: true });
const none = `${DIR}/no-data.txt`, empty = new Set(existsSync(none) ? readFileSync(none, "utf8").split("\n") : []), dates: string[] = [];
for (const d = new Date(`${from}T12:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
  const x = d.toISOString().slice(0, 10); if (d.getUTCDay() % 6 && !empty.has(x) && !existsSync(`${DIR}/${x}.gz`)) dates.push(x); }
console.log(`${dates.length} days to download`);
let done = 0, stop = "";
const worker = async () => {
  for (let x: string | undefined; !stop && (x = dates.shift()); ) try {
    const q = new URLSearchParams({ symbol: "SPXW", expiration: x, date: x, interval: "1m", strike_range: "100", format: "csv" });
    const r = await fetch(`${base}/v3/option/history/quote?${q}`, { signal: AbortSignal.timeout(300_000) }), body = await r.text();
    if (r.status === 472 || (r.ok && body.trim().split("\n").length < 2)) { appendFileSync(none, x + "\n"); continue; } // holiday
    if (!r.ok) throw new Error(`Theta Terminal returned ${r.status}: ${body.slice(0, 200)}`);
    writeFileSync(`${DIR}/${x}.tmp`, pack(parseTheta(body))); renameSync(`${DIR}/${x}.tmp`, `${DIR}/${x}.gz`);
    if (++done % 20 === 0) console.log(`${done} saved, ${dates.length} left`);
  } catch (e) { stop = `${x}: ${e instanceof Error ? e.message : e}${(e as any)?.cause?.code === "ECONNREFUSED" ? " (is Theta Terminal running?)" : ""}`; }
};
await Promise.all([worker(), worker()]); // the $40 plan allows 2 requests at once
console.log(stop ? `Stopped at ${stop}\nRun the same command to resume.` : `Done: ${done} days saved.`); process.exitCode = stop ? 1 : 0;
