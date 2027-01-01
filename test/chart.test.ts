import assert from "node:assert/strict";
import { test } from "node:test";
import { Refused } from "../src/broker.ts";
import { candles, fromBars, join, symbolOf } from "../src/candles.ts";
import { config } from "../src/config.ts";
import { dashboard } from "../src/server.ts";
import { newDay } from "../src/engine.ts";

const OPEN = Date.parse("2026-12-30T14:30:00Z"), MIN = 60_000, NOW = OPEN + 300 * MIN;
const raw = (i: number, size: number, word: string, extra = {}) => ({ begins_at: new Date(OPEN + i * size * MIN).toISOString(), [`open_${word}`]: String(100 + i), [`high_${word}`]: String(102 + i), [`low_${word}`]: String(99 + i), [`close_${word}`]: String(101 + i), volume: 10, ...extra });

test("15m and 1h bars start at the 9:30 open", () => {
  const b = Array.from({ length: 14 }, (_, i) => ({ t: OPEN + i * 30 * MIN, o: i, h: i + 2, l: i - 1, c: i + 1, v: 1 })).slice(0, 13);
  const h = join(b, 60);
  assert.equal(h.length, 7); assert.equal(h[0].t, OPEN); assert.deepEqual([h[0].o, h[0].h, h[0].l, h[0].c, h[0].v], [0, 3, -1, 2, 2]); assert.equal(h[6].v, 1);
});
test("a stock: filler bars are dropped, and a refresh asks only for the newest", async () => {
  const asked: any[] = [], f = candles(async (tool, a: any) => { asked.push({ tool, ...a }); return { results: [{ symbol: "AAPL", bars: [raw(0, 5, "price"), raw(1, 5, "price"), raw(2, 5, "price", { interpolated: true }), raw(3, 5, "price")] }] }; });
  const b = await f("AAPL", "15m", NOW);
  assert.equal(b.length, 2); assert.deepEqual([b[0].o, b[0].c, b[0].v], [100, 102, 20]); assert.equal(asked[0].interval, "5minute");
  await f("AAPL", "15m", NOW + 2000); assert.equal(asked.length, 1);
  await f("AAPL", "15m", NOW + 20_000); assert.ok(Date.parse(asked[1].start_time) > Date.parse(asked[0].start_time) + 86_400_000);
});
test("an index is looked up once and read from its own fields", async () => {
  const asked: string[] = [], f = candles(async (tool) => { asked.push(tool); return tool === "get_indexes" ? { indexes: [{ id: "x", symbol: "$SPX" }] } : { results: [{ bars: [raw(0, 30, "value"), raw(1, 30, "value")] }] }; });
  assert.equal((await f("SPX", "30m", NOW)).length, 2); assert.equal((await f("SPX", "1D", NOW)).length, 2);
  assert.deepEqual(asked, ["get_indexes", "get_index_historicals", "get_index_historicals"]);
});
test("too many bars: asks for a shorter span. Unknown symbol: says so", async () => {
  let n = 0; const f = candles(async () => { if (n++ < 2) throw new Refused("range would produce too many bars"); return { results: [{ symbol: "SPY", bars: [raw(0, 1, "price")] }] }; });
  assert.equal((await f("SPY", "1m", NOW)).length, 1); assert.equal(n, 3);
  await assert.rejects(candles(async () => ({ results: [] }))("ZZZZ", "5m", NOW), /no 5m prices for ZZZZ/);
  await assert.rejects(candles(async () => { throw new Refused("symbol not found"); })("ZZZZ", "5m", NOW), /doesn't know ZZZZ/);
  assert.equal(symbolOf(" $spx "), "SPX"); for (const bad of ["", "A B", "<b>", "TOOLONGNAME"]) assert.throws(() => symbolOf(bad));
});
test("the page and its data: sign-in, bad input, and the strikes of open trades", async () => {
  const st = newDay("2026-12-30"); st.trades.push({ id: "t", date: st.date, symbol: "SPY", status: "open", legs: [{ side: "sell", type: "put", strike: 95 }, { side: "buy", type: "put", strike: 94 }] } as any);
  const base = { cfg: config, state: () => st, save: () => {}, now: () => NOW, live: { lastMonitor: 0, lastSeek: 0, errors: [] }, journal: () => {}, history: () => ({}) as any, candles: fromBars(async () => [{ t: OPEN, o: 1, h: 2, l: 1, c: 2, v: 3 }], ["SPY"]) };
  const run = async (extra: object, go: (u: string) => Promise<void>) => { const s = dashboard({ ...base, ...extra } as any); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); try { await go(`http://127.0.0.1:${(s.address() as any).port}`); } finally { s.closeAllConnections(); s.close(); } };
  await run({}, async (u) => {
    assert.equal((await fetch(u + "/chart")).status, 200);
    const j: any = await (await fetch(u + "/api/bars?s=spy&tf=15m")).json();
    assert.deepEqual(j.bars, [[OPEN, 1, 2, 1, 2, 3]]); assert.equal(j.open, true); assert.deepEqual(j.levels.map((l: any) => [l.price, l.sold]), [[95, true], [94, false]]);
    for (const q of ["s=SPY&tf=2m", "s=SPY&tf=toString", "s=%3Cb%3E&tf=5m", "s=QQQ&tf=5m"]) assert.equal((await fetch(u + "/api/bars?" + q)).status, 400);
  });
  await run({ password: "secret" }, async (u) => { assert.equal((await fetch(u + "/chart", { redirect: "manual" })).status, 302); assert.equal((await fetch(u + "/api/bars?s=SPY&tf=5m")).status, 401); });
});
