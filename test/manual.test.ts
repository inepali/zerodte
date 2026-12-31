import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { noBrain } from "../src/brain.ts";
import { config, type Config } from "../src/config.ts";
import { manage, newDay, seek, tick, type Deps } from "../src/engine.ts";
import { exitSignal, stopPrice } from "../src/exits.ts";
import { record } from "../src/history.ts";
import { entryBlock, exposure, lossBlock } from "../src/risk.ts";
import { listen, snapshot, type ServerDeps } from "../src/server.ts";
import { sim, SIM_DATE, SIM_OPEN, type Scenario } from "../src/sim.ts";
import { feePerLeg, hold, InputError, pass, profit, recordClose, recordFill, removeTrade, reopen } from "../src/trades.ts";
import type { Brain, Provider } from "../src/types.ts";

const M = 60_000;
function desk(kind: Scenario = "reversal", seed = 3, brain: Brain = noBrain, provider: Provider = sim(kind, seed), cfg: Config = config) {
  const st = newDay(SIM_DATE), rows: any[] = [], notes: { t: string; m: string; at: number }[] = [];
  let i = 0;
  const journal = (event: string, x: object) => { rows.push({ event, ...structuredClone(x) }); };
  const d: Deps = { cfg, provider, brain, journal, notify: async (t, m) => { notes.push({ t, m, at: i }); } };
  const ctx = () => ({ cfg, st, now: SIM_OPEN + i * M, journal });
  const until = async (f: () => unknown, max = 600) => { while (!f() && i < max) { i++; await tick(d, st, SIM_OPEN + i * M); } return !!f(); };
  return { st, rows, notes, d, ctx, until, get i() { return i; } };
}
const live = (x: ReturnType<typeof desk>) => x.st.positions.find((p) => p.ticket?.state === "live");
const take = (x: ReturnType<typeof desk>, p = live(x)!, over = {}) => recordFill(x.ctx(), { id: p.id, credit: p.credit, contracts: 1, ...over });

test("manual: no paper close alerts; tickets expire and are capped", async () => {
  const x = desk("reversal", 1); await x.until(() => false, 400);
  assert.ok(x.st.positions.length > 0 && x.st.positions.length <= config.ticket.maxPerDay);
  assert.ok(x.st.positions.every((p) => p.ticket!.state === "expired" && p.status === "closed"));
  assert.equal(x.notes.filter((n) => n.t.startsWith("CLOSE")).length, 0);
  assert.ok(x.notes.find((n) => n.t.includes("setup:"))!.m.includes("Place it yourself by"));
});
test("a real fill is watched at your price, called once, reminded, held, and closed", async () => {
  const x = desk(); assert.ok(await x.until(() => live(x)));
  const p = live(x)!, { trade } = take(x, p, { credit: p.credit - 0.05 });
  assert.equal(p.ticket!.state, "taken"); assert.equal(trade.maxLossPerContract, (p.width - trade.credit) * 100);
  const t = () => x.st.trades.find((y) => y.id === p.id)!;
  assert.ok(await x.until(() => t().exit));
  assert.equal(t().exit!.reason, "stop loss hit"); assert.ok(t().mark! >= stopPrice(config, t()));
  const calls = () => x.notes.filter((n) => n.t.includes(`${p.symbol} ${p.strategy},`)), n0 = calls().length;
  assert.equal(n0, 1); const start = x.i;
  await x.until(() => calls().length === 2); assert.equal(x.i - start, config.alerts.remindMin); assert.ok(calls()[1].t.startsWith("STILL OPEN"));
  hold(x.ctx(), { id: p.id }); const held = x.i; await x.until(() => x.i >= held + 12); assert.equal(calls().length, 2);
  recordClose(x.ctx(), { id: p.id, debit: 4 });
  assert.equal(Math.round(t().pnl!), Math.round((trade.credit - 4) * 100 - 4));
  assert.equal(exposure(x.st).realized, t().pnl);
});
test("a more urgent exit alerts even after hold", async () => {
  const x = desk(); await x.until(() => live(x)); const { trade } = take(x);
  trade.exit = { reason: "profit target hit", rank: 1, at: 0, alertedAt: 0, held: true };
  assert.ok(await x.until(() => x.st.trades[0].exit!.rank > 1)); assert.ok(!x.st.trades[0].exit!.held);
});
test("losing prices on a held trade warns you, then says when they return", async () => {
  let dead = false; const base = sim("up", 3), x = desk("up", 3, noBrain, { ...base, chain: async (a, b, n) => { if (dead) throw new Error("feed down"); return base.chain(a, b, n); } });
  await x.until(() => live(x)); take(x); dead = true; const s = x.i;
  await x.until(() => x.notes.some((n) => n.t.startsWith("Can't see"))); assert.equal(x.i - s, 1 + config.alerts.blindMin);
  await x.until(() => x.i >= s + 9); assert.equal(x.notes.filter((n) => n.t.startsWith("Can't see")).length, 1);
  dead = false; await x.until(() => x.notes.some((n) => n.t.includes("prices are back"))); assert.equal(x.st.trades[0].blindSince, undefined);
});
test("bad fills are refused, risky ones recorded with a warning", async () => {
  const x = desk(); await x.until(() => live(x)); const p = live(x)!, bad = (o: object) => assert.throws(() => take(x, p, o), InputError);
  bad({ credit: 0 }); bad({ credit: "" }); bad({ credit: 181 }); bad({ contracts: 1.5 }); bad({ contracts: 0 }); bad({ strikes: [1] }); bad({ strikes: [p.legs[1].strike, p.legs[0].strike] });
  assert.throws(() => recordFill(x.ctx(), { id: "nope", credit: 1, contracts: 1 }), InputError); assert.equal(x.st.trades.length, 0);
  assert.equal(take(x, p).warnings.length, 0);
  assert.ok(take(x, p, { contracts: 5 }).warnings.length >= 2); assert.equal(x.st.trades.length, 1);
  assert.equal(entryBlock(config, x.st, "QQQ", 640, 960, [], 0), "max open ideas reached"); assert.ok(lossBlock(config, x.st, { ...p, maxLossPerContract: 100, contracts: 1 }));
  assert.throws(() => recordClose(x.ctx(), { id: p.id, debit: "" }), InputError); assert.throws(() => recordClose(x.ctx(), { id: p.id, debit: 90 }), InputError);
});
test("undo close, remove, pass; the record uses the last word", async () => {
  const x = desk(); await x.until(() => live(x)); const p = live(x)!; take(x, p);
  recordClose(x.ctx(), { id: p.id, debit: 1 }); assert.throws(() => take(x, p), InputError);
  reopen(x.ctx(), { id: p.id }); assert.equal(record(x.rows).real.length, 0);
  recordClose(x.ctx(), { id: p.id, debit: 0 }); const r = record(x.rows).real[0];
  assert.equal(r.trades, 1); assert.equal(r.total, Math.round(p.credit * 100 - 2 * feePerLeg(config, p.symbol))); // expired: opening fees only
  reopen(x.ctx(), { id: p.id }); removeTrade(x.ctx(), { id: p.id }); assert.equal(x.st.trades.length, 0); assert.equal(record(x.rows).real.length, 0);
  await x.until(() => live(x)); const q = live(x)!, before = exposure(x.st).count; pass(x.ctx(), { id: q.id }); assert.equal(exposure(x.st).count, before - 1);
  assert.throws(() => pass(x.ctx(), { id: q.id }), InputError);
});
test("a trade with no result after the close asks once and can still be recorded", async () => {
  const x = desk("up", 3); await x.until(() => live(x)); take(x); await x.until(() => x.i >= 395);
  assert.equal(x.notes.filter((n) => n.t.startsWith("Record your")).length, 1); assert.equal(x.st.trades[0].status, "open");
  recordClose(x.ctx(), { id: x.st.trades[0].id, debit: 0 });
});
test("exit rules: butterfly stop is reachable; Fed and time exits", () => {
  const legs: any = [{ side: "sell", type: "put", strike: 100 }], fly: any = { strategy: "iron butterfly", credit: 16, width: 25, legs };
  assert.equal(stopPrice(config, fly), 20.5); assert.equal(stopPrice(config, { ...fly, credit: 2, width: 10 }), 4);
  const sp = { ...fly, strategy: "put credit spread", credit: 2, width: 10 }, sig = (cost: number, spot: number, min: number, ev: any[] = []) => exitSignal(config, sp, cost, spot, min, 960, ev)?.reason;
  assert.equal(sig(1, 110, 700), undefined); assert.equal(sig(0.4, 110, 700), "profit target hit"); assert.equal(sig(4, 110, 700), "stop loss hit"); assert.equal(sig(3, 100, 700), "short strike touched");
  assert.equal(sig(2, 110, 930), "time exit"); assert.equal(sig(2, 110, 826, [{ name: "Fed decision", minute: 840 }]), "Fed decision coming up"); assert.equal(sig(2, 110, 700), undefined);
});
test("strategist: failed plan blocks and retries, a plan can only remove setups", async () => {
  let calls = 0; const plan = (status: string, on: boolean): any => async () => { calls++; return { status, allowed: { creditSpreads: on, condors: on, butterflies: on }, summary: "s", watch: "w" }; };
  const f = desk("up", 3, { ...noBrain, plan: plan("failed", false) }); await f.until(() => false, 100); assert.equal(f.st.positions.length, 0); assert.ok(calls > 2 && calls < 40);
  calls = 0; const off = desk("up", 3, { ...noBrain, plan: plan("ok", false) }); await off.until(() => false, 300);
  assert.equal(off.st.positions.length, 0); assert.equal(calls, 1); assert.ok(off.st.handoffs.some((h) => h.from === "strategist" && h.to === "desk"));
});
test("coach: waits for your results, runs once, and gives up after three failures", async () => {
  const seen: any[] = [], ok: any = async (f: any) => { seen.push(f); return { status: "ok", summary: "s", lessons: [], suggestions: [] }; };
  const x = desk("up", 3, { ...noBrain, debrief: ok }); await x.until(() => live(x)); take(x);
  await x.until(() => x.i >= 420); assert.equal(seen.length, 0);
  recordClose(x.ctx(), { id: x.st.trades[0].id, debit: 0.5 }); await x.until(() => x.i >= 440); assert.equal(seen.length, 1); assert.equal(seen[0].trades[0].paidToClose, 0.5);
  let n = 0; const y = desk("up", 3, { ...noBrain, debrief: async () => { n++; return { status: "failed", summary: "", lessons: [], suggestions: [] }; } }); await y.until(() => false, 560); assert.equal(n, 3);
});
test("exits keep running while Claude is still thinking about a new idea", async () => {
  let release = () => {}; const gate = new Promise<void>((r) => (release = r)), base = sim("reversal", 3), x = desk("reversal", 3); await x.until(() => live(x)); take(x);
  const slow: Deps = { ...x.d, brain: { ...noBrain, review: async () => { await gate; return { status: "ok", verdict: "approve", reason: "" }; } } }, state = x.st;
  const pending = Promise.all(Array.from({ length: 1 }, async () => { for (let k = 1; k < 60; k++) await seek(slow, state, SIM_OPEN + (x.i + k) * M); }));
  for (let k = 1; k < 90 && !state.trades[0].exit; k++) await manage(x.d, state, SIM_OPEN + (x.i + k) * M);
  assert.ok(state.trades[0].exit); release(); await pending; assert.ok(base);
});

const http = (port: number, path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) => new Promise<{ code: number; text: string; headers: any }>((ok, no) => {
  const r = request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers: { host: `localhost:${port}`, ...o.headers } }, (res) => { let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => ok({ code: res.statusCode!, text: s, headers: res.headers })); });
  r.on("error", no); r.end(o.body);
});
test("server: records fills; blocks other sites, other hosts and missing passwords", async () => {
  const x = desk(); await x.until(() => live(x)); const p = live(x)!; let saves = 0;
  const base: ServerDeps = { cfg: config, state: () => x.st, save: () => { saves++; }, now: () => x.ctx().now, live: { lastMonitor: 0, lastSeek: 0, errors: [] }, journal: () => {}, history: () => record([]) };
  const js = { "content-type": "application/json" }, body = JSON.stringify({ id: p.id, credit: p.credit, contracts: 1 });
  const a = await listen(base, "127.0.0.1", 0), port = (a.address() as any).port;
  try {
    assert.equal((await http(port, "/")).code, 200); assert.equal((await http(port, "/api/state")).code, 200);
    assert.equal((await http(port, "/api/state", { headers: { host: "evil.example" } })).code, 403);
    assert.equal((await http(port, "/api/fill", { method: "POST", headers: { ...js, origin: "https://evil.example" }, body })).code, 403);
    assert.equal((await http(port, "/api/fill", { method: "POST", headers: { "content-type": "text/plain" }, body })).code, 415);
    assert.equal((await http(port, "/api/fill", { method: "POST", headers: js, body: "{" })).code, 400);
    assert.equal((await http(port, "/api/fill", { method: "POST", headers: js, body: "null" })).code, 400); assert.equal(saves, 0);
    assert.equal((await http(port, "/api/fill", { method: "POST", headers: js, body })).code, 200); assert.equal(saves, 1); assert.equal(snapshot(base).trades.length, 1);
  } finally { a.close(); }
  assert.throws(() => listen(base, "0.0.0.0", 0), /DASHBOARD_PASSWORD/); assert.throws(() => listen({ ...base, password: "short" }, "0.0.0.0", 0));
  const b = await listen({ ...base, password: "a-long-test-value" }, "127.0.0.1", 0), q = (b.address() as any).port, login = (password: string) => http(q, "/login", { method: "POST", headers: js, body: JSON.stringify({ password }) });
  try {
    assert.equal((await http(q, "/api/state")).code, 401); assert.equal((await login("nope")).code, 401);
    const cookie = (await login("a-long-test-value")).headers["set-cookie"][0].split(";")[0]; assert.equal((await http(q, "/api/state", { headers: { cookie } })).code, 200);
    for (let k = 0; k < 5; k++) await login("nope"); assert.equal((await login("a-long-test-value")).code, 429);
  } finally { b.close(); }
});
test("profit uses each symbol's own fee", () => {
  const legs = [{}, {}] as any, at = (symbol: string) => profit(config, { symbol, credit: 1.9, contracts: 1, legs }, 1.02);
  assert.equal(at("SPY").toFixed(2), "87.84"); assert.equal(at("QQQ").toFixed(2), "87.84"); assert.equal(at("SPX").toFixed(2), "83.60");
});
