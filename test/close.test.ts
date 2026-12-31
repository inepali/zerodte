import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCloseOnly, Refused, robinhoodBroker, tickUp, type Broker, type Wire } from "../src/broker.ts";
import { closer } from "../src/closer.ts";
import { config } from "../src/config.ts";
import { newDay } from "../src/engine.ts";
import { connect } from "../src/robinhood.ts";
import { SIM_DATE, SIM_OPEN } from "../src/sim.ts";
import { InputError, recordClose, recordFill, removeTrade } from "../src/trades.ts";
import type { Trade } from "../src/types.ts";

const NOW = SIM_OPEN + 90 * 60_000;
const trade = (o: Partial<Trade> = {}): Trade => ({ id: "x", date: SIM_DATE, symbol: "SPX", strategy: "call credit spread", legs: [{ side: "sell", type: "call", strike: 7300, delta: .3 }, { side: "buy", type: "call", strike: 7310, delta: .22 }], credit: 3.45, plannedCredit: 3.4, width: 10, maxLossPerContract: 655, contracts: 1, enteredAt: NOW, status: "open", ...o });
const row = (o: any = {}) => ({ id: "o1", state: "confirmed", chain_symbol: "SPXW", legs: [{ option_type: "call", strike_price: "7300.0000", expiration_date: SIM_DATE, side: "buy", executions: [] }, { option_type: "call", strike_price: "7310.0000", expiration_date: SIM_DATE, side: "sell", executions: [] }], ...o });
function wire(o: any = {}) {
  const sent: any[] = [], reads: any[] = [];
  const w: Wire = { now: () => NOW, contracts: async () => [{ id: "s", root: "SPXW", type: "call", strike: 7300, ticks: { below_tick: "0.05", above_tick: "0.05", cutoff_price: "3.00" } }, { id: "b", root: "SPXW", type: "call", strike: 7310 }],
    quotes: async () => new Map([["s", { bid: 4.1, ask: 4.3, at: NOW - (o.age ?? 0) }], ["b", { bid: 2.5, ask: 2.6, at: NOW }]]),
    order: async (tool, a) => { sent.push({ tool, a }); return { order: { id: "o1", state: "queued" } }; },
    read: async (tool, a) => { reads.push({ tool, a }); return ({
      get_accounts: { accounts: o.accounts ?? [{ account_number: "MAIN", agentic_allowed: false }, { account_number: "AG", agentic_allowed: true }] },
      get_option_positions: { positions: o.positions ?? [{ option_id: "s", type: "short", quantity: "1.0000" }, { option_id: "b", type: "long", quantity: "1.0000" }] },
      get_option_orders: { orders: o.orders ?? [] }, get_trade_approval_setting: { setting: { human_must_approve_trades: o.approve ?? false } }, review_option_order: { order_checks: o.checks ?? {} } } as any)[tool]; } };
  return { w, sent, reads, b: robinhoodBroker(w, { SPX: "SPXW" }) };
}
test("a close is priced to fill, reviewed, and sent as one closing order", async () => {
  const x = wire(), q = await x.b.quote(trade()); assert.equal(q.price, 1.8); assert.ok(Math.abs(q.mid - 1.65) < 1e-9); assert.equal(x.sent.length, 0);
  assert.equal(await x.b.place(trade(), q, "ref-1"), "o1");
  assert.deepEqual(x.sent[0], { tool: "place_option_order", a: { account_number: "AG", legs: [{ option_id: "s", side: "buy", position_effect: "close", ratio_quantity: 1 }, { option_id: "b", side: "sell", position_effect: "close", ratio_quantity: 1 }], direction: "debit", type: "limit", quantity: "1", price: "1.80", time_in_force: "gfd", market_hours: "regular_hours", ref_id: "ref-1" } });
});
test("it refuses unless you really hold the spread and nothing is in the way", async () => {
  const no = async (o: any, why: RegExp, t = trade()) => { const x = wire(o); await assert.rejects(x.b.quote(t), (e: Error) => e instanceof Refused && why.test(e.message)); assert.equal(x.sent.length, 0); };
  await no({ positions: [] }, /isn't in your Agentic account/); await no({ positions: [{ option_id: "s", type: "long", quantity: "1" }, { option_id: "b", type: "long", quantity: "1" }] }, /no short 7300/);
  await no({}, /isn't in your Agentic/, trade({ contracts: 2 })); await no({ orders: [row()] }, /already has an order working/); await no({ approve: true }, /approvals are on/); await no({ approve: null as any, accounts: [] }, /hasn't given/);
  await no({ accounts: [{ account_number: "1", agentic_allowed: true }, { account_number: "2", agentic_allowed: true }] }, /won't guess/); await no({ age: 200_000 }, /no fresh price/); await no({}, /strikes/, trade({ legs: [{ side: "sell", type: "call", strike: 1, delta: 0 }, trade().legs[1]] }));
  assert.equal((await wire({ orders: [row({ state: "cancelled" })] }).b.quote(trade())).price, 1.8); assert.deepEqual((await wire({ checks: { a: { detail: "Market closes soon." } } }).b.quote(trade())).alerts, ["Market closes soon."]);
});
test("nothing that opens a position can leave, even called directly", async () => {
  const leg = (o = {}) => ({ option_id: "s", side: "buy", position_effect: "close", ratio_quantity: 1, ...o }), good = { account_number: "AG", legs: [leg(), leg({ option_id: "b", side: "sell" })], direction: "debit", type: "limit", quantity: "1", price: "1.80", time_in_force: "gfd", market_hours: "regular_hours", ref_id: "r" };
  assertCloseOnly(good);
  for (const bad of [{ legs: [leg({ position_effect: "open" }), good.legs[1]] }, { legs: [leg()] }, { legs: [leg(), leg()] }, { direction: "credit" }, { type: "market" }, { price: "0" }, { quantity: "0" }, { quantity: "1.5" }, { ref_id: "" }, { time_in_force: "gtc" }]) assert.throws(() => assertCloseOnly({ ...good, ...bad }));
  let hits = 0; const c = connect({ store: { load: () => ({ clientId: "c", access: "a", refresh: "r", expiresAt: Date.now() + 5e8 }), save: () => {} }, fetch: (async () => { hits++; throw new Error("no"); }) as any });
  await assert.rejects(c.order("place_option_order", { ...good, legs: [leg({ position_effect: "open" }), good.legs[1]] })); await assert.rejects(c.order("place_equity_order" as any, good)); await assert.rejects(c.order("exercise_option" as any, good)); assert.equal(hits, 0);
});
test("fills are read from the legs; ticks round up", async () => {
  const ex = (price: string) => [{ price, quantity: "1.00" }], f = row({ state: "filled" }); f.legs[0].executions = ex("4.20") as any; f.legs[1].executions = ex("2.50") as any;
  assert.deepEqual(await wire({ orders: [f] }).b.status(trade(), "o1"), { id: "o1", said: "filled", state: "filled", filled: 1, debit: 1.7 });
  assert.equal((await wire({ orders: [row({ state: "filled" })] }).b.status(trade(), "o1")).debit, undefined); assert.equal((await wire({ orders: [row()] }).b.status(trade(), "o1")).state, "working");
  assert.equal(await wire({ orders: [row()] }).b.find(trade(), NOW), "o1"); assert.equal(await wire({ orders: [row({ chain_symbol: "SPY" })] }).b.find(trade(), NOW), null);
  const t = { below_tick: "0.05", above_tick: "0.10", cutoff_price: "3.00" }; assert.equal(tickUp(1.71, t, "SPXW"), 1.75); assert.equal(tickUp(1.8, t, "SPXW"), 1.8); assert.equal(tickUp(3.11, t, "SPXW"), 3.2); assert.equal(tickUp(-1, t, "SPXW"), 0.05); assert.equal(tickUp(0.301, null, "SPY"), 0.31);
});
function desk(over: Partial<Broker> = {}) {
  const st = newDay(SIM_DATE), rows: any[] = [], notes: string[] = [], sent: string[] = []; let clock = 0; st.trades.push(trade());
  const b: Broker = { quote: async () => ({ price: 1.8, mid: 1.65, alerts: [], legs: [], account: "AG" }), place: async (_t, _q, ref) => { sent.push(ref); return "o1"; }, status: async () => ({ id: "o1", said: "confirmed", state: "working" }), find: async () => null, cancel: async () => {}, ...over };
  const ctx = () => ({ cfg: config, st, now: NOW, journal: (e: string, x: object) => { rows.push({ e, ...x }); } });
  return { st, t: st.trades[0], b, ctx, rows, notes, sent, c: closer(b, ctx, () => {}, async (t) => { notes.push(t); }, () => clock), wait: (ms: number) => { clock += ms; } };
}
test("two taps: preview sends nothing; confirm sends once; the real fill is recorded", async () => {
  let filled = false; const d = desk({ status: async () => (filled ? { id: "o1", said: "filled", state: "filled", filled: 1, debit: 1.7 } : { id: "o1", said: "confirmed", state: "working" }) });
  const p = await d.c.preview("x"); assert.equal(d.sent.length, 0); assert.equal(Math.round(p.worst), 161);
  await d.c.send("x", p.nonce); assert.equal(d.sent.length, 1); assert.equal(d.t.closing!.state, "working");
  await assert.rejects(d.c.send("x", p.nonce), InputError); await assert.rejects(d.c.preview("x"), InputError); assert.equal(d.sent.length, 1);
  assert.throws(() => recordClose(d.ctx(), { id: "x", debit: 1 }), /may still be working/); assert.throws(() => removeTrade(d.ctx(), { id: "x" }), InputError); assert.throws(() => recordFill(d.ctx(), { id: "x", credit: 3, contracts: 1 }), InputError);
  filled = true; await d.c.follow(); assert.equal(d.t.status, "closed"); assert.equal(d.t.debit, 1.7); assert.ok(d.notes[0].startsWith("CLOSED")); assert.equal(d.c.busy(), false);
});
test("a stale, reused or mismatched price is never sent", async () => {
  const d = desk(); let p = await d.c.preview("x"); d.wait(21_000); await assert.rejects(d.c.send("x", p.nonce), /out of date/); await assert.rejects(d.c.send("x", "made-up"), /out of date/);
  p = await d.c.preview("x"); d.t.contracts = 2; await assert.rejects(d.c.send("x", p.nonce), /out of date/); d.t.contracts = 1;
  p = await d.c.preview("x"); await Promise.allSettled([d.c.send("x", p.nonce), d.c.send("x", p.nonce)]); assert.equal(d.sent.length, 1);
});
test("no answer: retried once under the same ref, then followed up instead of sent again", async () => {
  const refs: string[] = []; let found: string | null = null; const d = desk({ place: async (_t, _q, r) => { refs.push(r); throw new Error("timeout"); }, find: async () => found });
  const p = await d.c.preview("x"); await d.c.send("x", p.nonce); assert.deepEqual(refs, [p.nonce, p.nonce]); assert.equal(d.t.closing!.state, "unknown"); assert.ok(d.notes[0].startsWith("CHECK ROBINHOOD")); await assert.rejects(d.c.preview("x"), InputError);
  found = "o1"; await d.c.follow(); assert.equal(d.t.closing!.state, "working");
  const e = desk({ place: async () => { throw new Error("timeout"); } }); await e.c.send("x", (await e.c.preview("x")).nonce); e.wait(61_000); await e.c.follow(); assert.equal(e.t.closing!.state, "ended"); assert.ok(await e.c.preview("x"));
});
test("a refused, cancelled or part-filled order leaves the trade open and says so", async () => {
  const r = desk({ place: async () => { throw new Refused("Not enough buying power."); } }); await assert.rejects(r.c.send("x", (await r.c.preview("x")).nonce), /buying power/); assert.equal(r.t.status, "open"); assert.equal(r.t.closing!.state, "ended");
  let ended = false; const c = desk({ cancel: async () => { ended = true; }, status: async () => (ended ? { id: "o1", said: "cancelled", state: "ended", filled: 0 } : { id: "o1", said: "confirmed", state: "working" }) });
  await c.c.send("x", (await c.c.preview("x")).nonce); await c.c.cancel("x"); assert.match(c.t.closing!.note!, /still hold/); assert.equal(c.t.status, "open"); assert.ok(await c.c.preview("x"));
  const h = desk({ status: async () => ({ id: "o1", said: "cancelled", state: "ended", filled: 1 }) }); h.t.contracts = 3; await h.c.send("x", (await h.c.preview("x")).nonce); assert.match(h.t.closing!.note!, /Only 1 of 3/); assert.equal(h.t.status, "open");
});
test("only today's open trades, in market hours", async () => {
  const d = desk(); d.t.date = "2027-01-04"; await assert.rejects(d.c.preview("x"), InputError); await assert.rejects(d.c.preview("nope"), InputError);
});
