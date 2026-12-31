import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeBrain, noBrain, parseRss } from "../src/brain.ts";
import { et, events, session } from "../src/calendar.ts";
import { config, type Config } from "../src/config.ts";
import { newDay, tick } from "../src/engine.ts";
import { Chain, delta, impliedVol, price } from "../src/pricing.ts";
import { entryBlock, lossBlock } from "../src/risk.ts";
import { sim, SIM_DATE, SIM_OPEN, type Scenario } from "../src/sim.ts";
import { parseBars, parseChain } from "../src/tradier.ts";
import type { Brain, Provider } from "../src/types.ts";

const wide: Config = { ...config, mode: "paper", risk: { ...config.risk, maxLossPerTrade: 1e5, maxDailyLoss: 1e6, maxOpen: 9, maxTradesPerDay: 9 } };
async function runDay(provider: Provider, brain: Brain = noBrain, cfg: Config = wide) {
  const st = newDay(SIM_DATE), log: any[] = [], notes: string[] = [], errors: string[] = [];
  const d = { cfg, provider, brain, journal: (event: string, x: object) => { log.push({ event, ...structuredClone(x) }); }, notify: async (t: string) => { notes.push(t); } };
  for (let i = 0; i <= 391; i++) errors.push(...(await tick(d, st, SIM_OPEN + i * 60_000)).errors);
  return { st, log, notes, errors };
}
test("calendar: DST, holidays, half day, events, end of coverage", () => {
  assert.equal(et(Date.parse("2027-01-05T14:30:00Z")).minute, 570);
  assert.equal(et(Date.parse("2027-07-06T13:30:00Z")).minute, 570);
  assert.deepEqual(session("2026-12-24"), { open: 570, close: 780 });
  assert.equal(session("2026-12-25"), null); assert.equal(session("2027-01-02"), null);
  assert.equal(events("2027-01-27")[0].name, "Fed decision");
  assert.throws(() => session("2028-01-03"));
});
test("pricing: known value, parity, IV round trip", () => {
  assert.ok(Math.abs(price("call", 100, 100, 1, 0.2) - 7.9656) < 1e-3);
  assert.ok(Math.abs(price("call", 100, 95, .1, .3) - price("put", 100, 95, .1, .3) - 5) < 1e-6);
  const t = 200 / 525600, p = price("put", 7000, 6970, t, 0.18);
  assert.ok(Math.abs(impliedVol("put", p, 7000, 6970, t)! - 0.18) < 1e-4);
  assert.ok(Math.abs(delta("call", 100, 100, .01, .2) - .504) < 1e-3);
});
test("chain recovers spot from options alone", async () => {
  const c = new Chain(await sim("range").chain("SPX", SIM_DATE, SIM_OPEN), 390);
  assert.ok(Math.abs(c.spot - 7000) < 0.5, String(c.spot));
});
test("trend days give the right side at 20 points; range days give 0.25/0.10 condors", async () => {
  const seen = { up: 0, down: 0, range: 0 };
  for (const kind of ["up", "down", "range"] as const) for (let seed = 1; seed <= 12; seed++) {
    const { log, errors } = await runDay(sim(kind, seed)); assert.deepEqual(errors, []);
    for (const e of log.filter((x) => x.event === "entry")) {
      const min = et(e.openedAt).minute; assert.ok(min >= (e.early ? 590 : 610) && min <= 810); if (e.early) assert.ok(e.strategy.includes("credit spread"));
      if (e.strategy === "iron condor") {
        for (const l of e.legs) assert.ok(Math.abs(Math.abs(l.delta) - (l.side === "sell" ? .25 : .10)) <= .05);
        if (kind === "range") seen.range++;
      } else if (e.symbol === "SPX" && e.strategy.includes("spread")) {
        const d = Math.abs(e.legs[0].strike - e.spot); assert.ok(d >= 20 && d < 25.01);
        if (kind === "up" && e.strategy.startsWith("put")) seen.up++;
        if (kind === "down" && e.strategy.startsWith("call")) seen.down++;
      }
      assert.ok(e.credit > 0 && e.credit < e.width);
    }
  }
  assert.ok(seen.up > 0 && seen.down > 0 && seen.range > 0, JSON.stringify(seen));
});
test("every idea is closed by day end, with one alert each way", async () => {
  let n = 0;
  for (const k of ["up", "range", "reversal"] as Scenario[]) for (let s = 1; s <= 8; s++) {
    const { st, notes } = await runDay(sim(k, s)); n += st.positions.length;
    assert.ok(st.positions.every((p) => p.status === "closed" && Number.isFinite(p.pnl)));
    assert.equal(notes.filter((x) => x.includes("setup:")).length, st.positions.length);
    assert.equal(notes.filter((x) => x.startsWith("CLOSE")).length, st.positions.length);
  }
  assert.ok(n > 5);
});
const seedWithTrade = async () => { for (let s = 1; s < 30; s++) if ((await runDay(sim("up", s))).st.positions.length) return s; throw new Error("none"); };
test("AI veto, AI failure and high news risk all block", async () => {
  const s = await seedWithTrade();
  for (const over of [
    { review: async () => ({ status: "ok", verdict: "veto", reason: "x" }) }, { review: async () => ({ status: "failed", verdict: "veto", reason: "" }) },
    { news: async () => ({ status: "failed", risk: "high", bias: "mixed", summary: "" }) }, { news: async () => ({ status: "ok", risk: "high", bias: "mixed", summary: "" }) },
  ]) assert.equal((await runDay(sim("up", s), { ...noBrain, ...over } as Brain)).st.positions.length, 0);
});
test("stale quotes, stale bars, and AM-settled roots are refused", async () => {
  const s = await seedWithTrade(), base = sim("up", s);
  const late = await runDay({ ...base, chain: async (a, b, n) => (await base.chain(a, b, n)).map((q) => ({ ...q, quoteTime: n - 900_000 })) });
  assert.equal(late.st.positions.length, 0); assert.ok(late.errors.some((e) => e.includes("stale")));
  const bars = await runDay({ ...base, bars: async (a, n) => (await base.bars(a, n)).filter((b) => b.t < n - 1_800_000) });
  assert.equal(bars.st.positions.length, 0);
  const am = await runDay({ ...base, chain: async (a, b, n) => (await base.chain(a, b, n)).map((q) => ({ ...q, root: q.root === "SPXW" ? "SPX" : q.root })) });
  assert.ok(!am.st.positions.some((p) => p.symbol === "SPX"));
});
test("risk gates: windows, half day, Fed day, daily cap", () => {
  const st = newDay(SIM_DATE), g = (m: number, close = 960, ev = events(SIM_DATE)) => entryBlock(config, st, "SPX", m, close, ev, 0);
  assert.ok(g(589)); assert.equal(g(590), null); assert.ok(entryBlock({ ...config, entry: { ...config.entry, early: { on: false, from: 590 } } }, st, "SPX", 599, 960, [], 0)); assert.equal(g(810), null); assert.ok(g(811));
  assert.equal(g(690, 780), null); assert.ok(g(691, 780));
  assert.ok(g(760, 960, events("2027-01-27"))!.includes("Fed")); assert.equal(g(700, 960, events("2027-01-27")), null);
  const p: any = { maxLossPerContract: 900, contracts: 1 };
  assert.equal(lossBlock(config, st, p), null);
  st.positions.push({ ...p, status: "open" }, { ...p, status: "closed", pnl: -300 });
  assert.ok(lossBlock(config, st, p));
});
test("Tradier parsing: single objects, nulls, missing quotes", () => {
  assert.deepEqual(parseChain({ options: null }), []); assert.deepEqual(parseBars({ series: null }), []);
  const o = { root_symbol: "SPXW", option_type: "put", strike: 6900, bid: 1, ask: 1.1, bid_date: 5, ask_date: 9 };
  assert.equal(parseChain({ options: { option: o } })[0].quoteTime, 9);
  assert.equal(parseChain({ options: { option: [{ ...o, bid: null }] } }).length, 0);
  assert.equal(parseBars({ series: { data: { timestamp: 10, open: 1, high: 2, low: 1, close: 2, volume: 5 } } })[0].t, 10_000);
});
test("RSS parsing and Claude request/response handling", async () => {
  const now = Date.now(), rss = `<rss><item><title><![CDATA[Stocks &amp; bonds <b>fall</b>]]></title><pubDate>${new Date(now - 6e4).toUTCString()}</pubDate></item></rss>`;
  assert.equal(parseRss(rss)[0].title, "Stocks & bonds fall");
  const real = globalThis.fetch; let body: any, stop = "end_turn", risk = "elevated";
  globalThis.fetch = (async (u: any, o: any) => String(u).includes("anthropic") ? (body = JSON.parse(o.body), Response.json({ stop_reason: stop, content: [{ type: "text", text: JSON.stringify({ risk, bias: "mixed", summary: "s" }) }] })) : new Response(rss)) as any;
  try {
    const quiet = () => {};
    assert.equal((await claudeBrain(config, "k", quiet).news(now)).risk, "elevated"); assert.equal(body.output_config.format.type, "json_schema");
    stop = "refusal"; assert.equal((await claudeBrain(config, "k", quiet).news(now)).status, "failed");
    stop = "end_turn"; risk = "banana"; assert.equal((await claudeBrain(config, "k", quiet).news(now)).status, "failed");
  } finally { globalThis.fetch = real; }
});
