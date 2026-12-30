// Tests each connection once. Run during market hours for a full check.
import { claudeBrain } from "./brain.ts";
import { et, session } from "./calendar.ts";
import { config } from "./config.ts";
import { ntfy } from "./io.ts";
import { Chain } from "./pricing.ts";
import type { Provider } from "./types.ts";
import { source } from "./source.ts";
const { ANTHROPIC_API_KEY, NTFY_TOPIC } = process.env, now = Date.now(), { date, minute } = et(now);
const run = async (n: string, f: () => Promise<string>) => { try { console.log(`ok    ${n}: ${await f()}`); } catch (e) { console.log(`FAIL  ${n}: ${e instanceof Error ? e.message : e}`); process.exitCode = 1; } };
let p: Provider | undefined;
await run("Price source", async () => {
  p = source(process.env); await p.ready?.();
  const until = p.expiresAt?.();
  return until ? `Robinhood, signed in until ${new Date(until).toLocaleString("en-US", { timeZone: "America/New_York" })} ET (renews itself)` : "Tradier";
});
if (p && !process.exitCode) {
  const src = p, ses = session(date);
  await run("VIX", async () => { const v = await src.vix(now); return v === null ? "not available, so the VIX limit won't be checked" : v.toFixed(1); });
  for (const s of config.symbols) await run(`${s.symbol} data`, async () => {
    const bars = await src.bars(s.signal, now);
    if (!bars.length) throw new Error("no price bars");
    if (!ses || minute < ses.open || minute >= ses.close) return `${bars.length} bars; market closed, options not checked`;
    const t0 = Date.now(), c = new Chain((await src.chain(s.symbol, date, now)).filter((q) => q.root === s.root), ses.close - minute), t = c.newestQuote();
    return `${bars.length} bars, spot ${c.spot.toFixed(2)}, expected move ${c.expectedMove.toFixed(2)}, newest quote ${t ? Math.round((now - t) / 1000) + "s old" : "has no timestamp"}, loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`;
  });
}
if (ANTHROPIC_API_KEY) {
  const b = claudeBrain(config, ANTHROPIC_API_KEY);
  await run("Claude news", async () => { const n = await b.news(now); if (n.status !== "ok") throw new Error("see message above"); return `${n.risk} risk. ${n.summary}`; });
  await run("Claude review", async () => { const r = await b.review({ test: "Connection test. Approve." }); if (r.status !== "ok") throw new Error("see message above"); return r.verdict; });
} else console.log("skip  Claude: no key");
if (NTFY_TOPIC) { await ntfy(NTFY_TOPIC)("zerodte test", "If this reached your phone, alerts work."); } else console.log("skip  ntfy: no topic");
