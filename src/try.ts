// A simulated day in the real dashboard, so you can practise recording fills. Nothing is saved and no keys are needed.
import { noBrain } from "./brain.ts";
import { clock, et } from "./calendar.ts";
import { config } from "./config.ts";
import { newDay, tick } from "./engine.ts";
import { fromBars } from "./candles.ts";
import { closedTrades, record } from "./history.ts";
import { scan, scanner } from "./scan.ts";
import type { Broker } from "./broker.ts";
import { closer } from "./closer.ts";
import { Chain } from "./pricing.ts";
import { packagePrice } from "./strategy.ts";
import { listen, type Live } from "./server.ts";
import { sim, SIM_DATE, SIM_OPEN, type Scenario } from "./sim.ts";

const kind = (process.argv[2] ?? "reversal") as Scenario, seed = Number(process.argv[3]) || 3, port = Number(process.env.PORT) || 8787;
if (!["up", "down", "range", "reversal"].includes(kind)) { console.error("Pick up, down, range or reversal."); process.exit(1); }
const st = newDay(SIM_DATE), rows: any[] = [], live: Live = { lastMonitor: 0, lastSeek: 0, errors: [], simulated: true };
let now = SIM_OPEN + 15 * 60_000;
const journal = (event: string, data: object) => { rows.push({ event, ...structuredClone(data) }); };
const deps = { cfg: config, provider: sim(kind, seed), brain: noBrain, journal, notify: async (t: string, m: string) => console.log(`\n${clock(et(now).minute)} ET  ${t}\n${m}`) };
// A pretend broker: fills three seconds after sending.
const sent = new Map<string, { at: number; price: number }>();
const pretend: Broker = {
  async quote(t) { const c = new Chain(await deps.provider.chain(t.symbol, SIM_DATE, now), 390), mid = packagePrice(c, t.legs, "close", 0) ?? 0, price = Math.ceil((packagePrice(c, t.legs, "close", 1) ?? 0) * 20) / 20 || 0.05; return { price, mid, alerts: [], legs: [], account: "" }; },
  async place(_t, q, ref) { sent.set(ref, { at: Date.now(), price: q.price }); return ref; },
  async status(t, id) { const o = sent.get(id)!, done = Date.now() - o.at > 3000; return { id, said: done ? "filled" : "confirmed", state: done ? "filled" : "working", ...(done ? { filled: t.contracts, debit: Math.max(0, o.price - 0.05) } : {}) }; },
  async find() { return null; }, async cancel() {},
};
const closing = closer(pretend, () => ({ cfg: config, st, now, journal }), () => {}, deps.notify);
setInterval(() => void closing.follow(), 1000).unref();
await listen({ candles: fromBars(deps.provider.bars, ["SPX", "SPY", "QQQ"]), closer: closing, cfg: config, state: () => st, save: () => {}, now: () => now, live, journal, history: () => record(rows), closed: () => closedTrades(rows), scan: scanner(() => scan(config, deps.provider, st, now), 1000) }, "127.0.0.1", port);
console.log(`SIMULATED PRICES. Open http://localhost:${port}. One second is one minute, slower while a ticket or an exit call waits for you.`);
for (; now < SIM_OPEN + 420 * 60_000; now += 60_000) {
  live.errors = (await tick(deps, st, now)).errors; live.lastMonitor = now;
  const waiting = st.positions.some((p) => p.ticket?.state === "live") || st.trades.some((t) => t.status === "open" && t.exit && !t.exit.held);
  await new Promise((r) => setTimeout(r, waiting ? 8000 : 1000));
}
console.log("\nThe simulated day is over. Ctrl+C to stop.");
