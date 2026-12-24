import assert from "node:assert/strict";
import { test } from "node:test";
import { CLOSE, Day, pack, parseTheta, unpack, type Row } from "../src/backtest/day.ts";
import { fakeDays } from "../src/backtest/fake.ts";
import { backtest, execute, strategies } from "../src/backtest/run.ts";
import { stats, verdict } from "../src/backtest/stats.ts";
const FREE = { slippage: 0, feePerLeg: 0 };
const flat = (px: (m: number) => number) => { const rows: Row[] = []; for (let m = 570; m <= 960; m++) for (const k of [90, 95, 100, 105, 110]) {
  const s = px(m); rows.push([m, "call", k, Math.max(0, s - k) + 1, Math.max(0, s - k) + 1.2], [m, "put", k, Math.max(0, k - s) + 1, Math.max(0, k - s) + 1.2]); } return new Day("2024-01-02", rows); };

test("hand-checked trade: next-minute fills, slippage, fees, settlement", () => {
  const day = flat((m) => (m <= 600 ? 100 : 104));
  const legs = [{ qty: 1, type: "call", strike: 100 }, { qty: -1, type: "call", strike: 105 }] as any;
  const t = execute(day, "x", { minute: 600, legs, last: 700, exit: () => null }, { slippage: 1, feePerLeg: 1 })!;
  assert.equal(t.entry, 601); assert.ok(Math.abs(t.open - 4.2) < 1e-9); // filled at 104, not the 100 seen by the signal
  assert.equal(t.exit, 701); assert.ok(Math.abs(t.close - 3.8) < 1e-9); assert.ok(Math.abs(t.pnl - (-40 - 4)) < 1e-9);
  const h = execute(day, "x", { minute: 600, legs, last: CLOSE, exit: () => null }, { slippage: 0, feePerLeg: 1 })!;
  assert.equal(h.reason, "expired"); assert.ok(Math.abs(h.close - 4) < 1e-6); assert.ok(Math.abs(h.pnl - -2) < 1e-6);
});
test("signals never use quotes from after the signal minute", () => {
  let checked = 0;
  for (const day of fakeDays(12, { implied: .18, realized: .25, halfSpread: .05 })) for (const s of strategies) {
    const past = { moves: Array(20).fill(.001) }, a = s.signal(day, past); if (!a) continue;
    const cut: Row[] = []; for (let m = 570; m <= a.minute; m++) for (const q of day.chain(m)) cut.push([m, q.type, q.strike, q.bid, q.ask]);
    const b = s.signal(new Day(day.date, cut), past); assert.deepEqual(b?.legs, a.legs); assert.equal(b?.minute, a.minute); checked++;
  }
  assert.ok(checked > 15);
});
test("fairly priced options show no edge; real costs make it negative", () => {
  const [free, real] = backtest(fakeDays(700, { implied: .18, realized: .18, halfSpread: .05 }), [FREE, { slippage: .5, feePerLeg: 1 }]);
  for (const s of strategies) {
    const f = stats(free.filter((t) => t.strategy === s.name), .999)!, r = stats(real.filter((t) => t.strategy === s.name))!;
    console.log(s.name, f.n, "free", f.meanR.toFixed(4), [f.loR.toFixed(3), f.hiR.toFixed(3)], "real", r.meanR.toFixed(4), "win", r.win.toFixed(2));
    assert.ok(f.n > 100 && f.loR < 0 && f.hiR > 0, s.name); assert.ok(r.meanR < f.meanR);
    assert.ok(!verdict(real.filter((t) => t.strategy === s.name), "2023-10-01", 4).text.startsWith("PASS"));
  }
});
test("a real edge is found: overpriced options reward the seller", () => {
  const [t] = backtest(fakeDays(400, { implied: .22, realized: .13, halfSpread: .05 }), [{ slippage: .5, feePerLeg: 1 }]);
  assert.ok(verdict(t.filter((x) => x.strategy === "Condor, rich days only"), "2023-04-15", 4).text.startsWith("PASS"));
});
test("ThetaData CSV: any column order, bad data is refused, storage round trip", () => {
  const rows = parseTheta('ask,symbol,strike,right,timestamp,bid\n1.2,SPXW,"6000.000",CALL,2024-01-02T09:31:00.000,1.1\n2,SPXW,6000,P,2024-01-02T09:31:00.000,1.9');
  assert.deepEqual(rows, [[571, "call", 6000, 1.1, 1.2], [571, "put", 6000, 1.9, 2]]);
  assert.deepEqual(unpack("2024-01-02", pack(rows)).quote(571, "put", 6000), { root: "SPXW", type: "put", strike: 6000, bid: 1.9, ask: 2 });
  assert.throws(() => parseTheta("a,b\n1,2")); assert.throws(() => parseTheta("timestamp,right,strike,bid,ask\nx,C,1,1,1"));
});
