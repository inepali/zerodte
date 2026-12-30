import assert from "node:assert/strict";
import { test } from "node:test";
import { noBrain } from "../src/brain.ts";
import { config } from "../src/config.ts";
import { newDay, tick } from "../src/engine.ts";
import { scan, scanner } from "../src/scan.ts";
import { sim, SIM_DATE, SIM_OPEN } from "../src/sim.ts";
const M = 60_000, notes = { journal: () => {}, notify: async () => {} };
test("check now agrees with the bot, and changes nothing", async () => {
  const provider = sim("up", 4), st = newDay(SIM_DATE); let seen = 0;
  for (let i = 0; i <= 200; i++) {
    const now = SIM_OPEN + i * M, before = JSON.stringify(st), s = await scan(config, provider, st, now); assert.equal(JSON.stringify(st), before);
    const n = st.positions.length; await tick({ cfg: config, provider, brain: noBrain, ...notes }, st, now);
    for (const p of st.positions.slice(n)) { const l = s.looks.find((x) => x.symbol === p.symbol)!; if (l.blocks.length) continue; seen++; assert.deepEqual(l.setup!.legs.map((x) => x.strike), p.legs.map((x) => x.strike)); assert.equal(l.setup!.credit, p.credit); }
  }
  assert.ok(seen > 0);
});
test("check now explains itself: early, late, closed, feed down", async () => {
  const p = sim("up", 4), st = newDay(SIM_DATE), at = (i: number, q = p) => scan(config, q, st, SIM_OPEN + i * M);
  assert.match((await at(10)).looks[0].read, /too early/); assert.ok((await at(300)).looks[0].blocks.some((b) => b.includes("entry cutoff")));
  assert.deepEqual((await at(400)).looks, []); assert.equal((await at(-5)).market, "not open yet"); assert.equal((await scan(config, p, st, SIM_OPEN - 3 * 86_400_000)).market, "closed today");
  const down = await at(60, { ...p, chain: async (s, d, n) => { if (s === "SPX") throw new Error("feed down"); return p.chain(s, d, n); } }); assert.equal(down.looks[0].error, "feed down"); assert.equal(down.looks[1].error, undefined);
});
test("repeated taps share one look; a failed one isn't kept", async () => {
  let n = 0, fail = true; const go = scanner(async () => { n++; if (fail) throw new Error("x"); return { at: 0, clock: "", market: "", vix: null, looks: [] }; });
  await assert.rejects(go()); fail = false; await Promise.all([go(), go(), go()]); await go(); assert.equal(n, 2);
});
