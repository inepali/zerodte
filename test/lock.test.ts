import assert from "node:assert/strict";
import { test } from "node:test";
import { noBrain } from "../src/brain.ts";
import { config } from "../src/config.ts";
import { manage, newDay, tick } from "../src/engine.ts";
import { exitSignal, kept, styles } from "../src/exits.ts";
import { record } from "../src/history.ts";
import { confirmed, read } from "../src/regime.ts";
import { sim, SIM_DATE, SIM_OPEN, type Scenario } from "../src/sim.ts";
import { recordFill } from "../src/trades.ts";
const M = 60_000, sp: any = { strategy: "put credit spread", credit: 2, width: 10, legs: [{ side: "sell", type: "put", strike: 100 }, { side: "buy", type: "put", strike: 90 }] };

test("lock: nothing at the target, close on a slip to the floor or at the far target, stop unchanged", () => {
  const run = (costs: number[]) => { let peak = -99; for (const c of costs) { peak = Math.max(peak, kept(sp, c)); const s = exitSignal(config, sp, c, 110, 700, 960, [], peak); if (s) return [c, s.reason]; } return null; };
  assert.equal(run([2, 1, 0.8, 1.2]), null);
  assert.deepEqual(run([2, 1, 0.8, 1.3]), [1.3, "locked profit is slipping"]);
  assert.deepEqual(run([1, 0.4]), [0.4, "profit target hit"]);
  assert.equal(run([1.1, 1.3, 1.9]), null); // never reached the lock
  assert.deepEqual(run([1, 4.2]), [4.2, "stop loss hit"]); // a jump past the floor is a loss, and says so
  assert.equal(exitSignal(config, sp, 1, 110, 700, 960, [], 0.5, styles["Take 50%"])!.reason, "profit target hit");
});
test("a real trade: told once when profit locks, then called on the slip; survives a restart", async () => {
  let cost = 2; const quote = (type: "put" | "call", strike: number, mid: number) => ({ root: "SPXW", type, strike, bid: mid, ask: mid, quoteTime: 0 });
  const chain = (now: number) => { const q: any[] = []; for (let k = 6900; k <= 7100; k += 5) { const c = Math.max(0, 7000 - k) + 5, p = Math.max(0, k - 7000) + 5; q.push(quote("call", k, c), quote("put", k, p)); } q.find((x) => x.type === "put" && x.strike === 6980).bid = q.find((x) => x.type === "put" && x.strike === 6980).ask = 5 + cost; return q.map((x) => ({ ...x, quoteTime: now })); };
  const notes: string[] = []; let st = newDay(SIM_DATE), now = SIM_OPEN + 90 * M;
  const d = { cfg: config, provider: { ...sim("up"), chain: async (_s: string, _d: string, n: number) => chain(n) }, brain: noBrain, journal: () => {}, notify: async (t: string) => { notes.push(t); } };
  st.positions.push({ id: "x", symbol: "SPX", strategy: "put credit spread", legs: [{ side: "sell", type: "put", strike: 6980, delta: -.2 }, { side: "buy", type: "put", strike: 6970, delta: -.1 }], credit: 2, width: 10, maxLossPerContract: 800, contracts: 1, spot: 7000, expectedMove: 30, openedAt: now, status: "closed", pnl: 0, ticket: { state: "live", until: now, minCredit: 1 } });
  recordFill({ cfg: config, st, now, journal: () => {} }, { id: "x", credit: 2, contracts: 1 });
  const step = async (c: number) => { cost = c; now += M; assert.deepEqual((await manage(d, st, now)).errors, []); };
  await step(1.5); assert.equal(notes.length, 0); await step(0.95); await step(0.9); assert.deepEqual(notes, ["PROFIT LOCK: SPX put credit spread"]);
  st = JSON.parse(JSON.stringify(st)); await step(1.1); assert.equal(notes.length, 1);
  await step(1.35); assert.match(notes[1], /CLOSE NOW.*slipping/); assert.ok(st.trades[0].pnl! > 0);
});
test("every idea is scored once under each exit style, and stays scored after its own exit", async () => {
  let ideas = 0;
  for (const [kind, seed] of [["up", 4], ["range", 6], ["reversal", 3]] as [Scenario, number][]) {
    const rows: any[] = [], st = newDay(SIM_DATE), d = { cfg: config, provider: sim(kind, seed), brain: noBrain, notify: async () => {}, journal: (event: string, x: object) => { rows.push({ event, ...structuredClone(x) }); } };
    for (let i = 0; i <= 391; i++) await tick(d, st, SIM_OPEN + i * M);
    ideas += st.positions.length; const r = record(rows);
    assert.deepEqual(record(rows.filter((x) => x.event !== "style" || x.style === "Take 25%")).styles, []); // half-finished ideas are left out
    if (st.positions.length) { assert.equal(r.styles.length, 3); assert.ok(r.styles.every((x) => x.trades === st.positions.length)); }
    // The live style and its paper twin must agree.
    for (const p of st.positions) assert.equal(p.tests!["Lock 50%, let it run"].pnl, p.pnl);
  }
  assert.ok(ideas > 4);
});
test("early reads: unanimous trends only, and never from the overnight gap", async () => {
  let found = 0;
  for (const kind of ["up", "down", "range"] as const) for (let seed = 1; seed <= 25; seed++) for (const n of [3, 4, 5, 6]) {
    const now = SIM_OPEN + n * 5 * M, bars = (await sim(kind, seed).bars("SPY", now)).filter((b) => b.t + 5 * M <= now), e = confirmed(bars, SIM_DATE, true);
    assert.ok((confirmed(bars, SIM_DATE)?.regime ?? "unclear") === "unclear"); if (n < 4) { assert.equal(e, null); continue; }
    if (e && e.regime !== "unclear") { found++; assert.equal(Math.abs(e.score), 5); assert.ok(e.early && e.regime !== "range"); }
  }
  assert.ok(found > 0);
  const gap = (await sim("range", 2).bars("SPY", SIM_OPEN + 20 * M)).map((b) => (b.t >= SIM_OPEN ? { ...b, o: b.o + 20, h: b.h + 20, l: b.l + 20, c: b.c + 20 } : b));
  assert.ok(read(gap, SIM_DATE, true)!.efficiency <= 1);
});
