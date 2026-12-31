import assert from "node:assert/strict";
import { test } from "node:test";
import { robinhoodBroker, Refused } from "../src/broker.ts";
import { config } from "../src/config.ts";
import { newDay } from "../src/engine.ts";
import { apply, rounds } from "../src/fills.ts";
import { record } from "../src/history.ts";
import { SIM_DATE, SIM_OPEN } from "../src/sim.ts";
import { recordFill } from "../src/trades.ts";

const NOW = SIM_OPEN + 90 * 60_000, roots = { SPX: "SPXW", SPY: "SPY", QQQ: "QQQ" };
const leg = (effect: string, side: string, type: string, strike: number, price: number, n = 1, min = 0, date = SIM_DATE) => ({ side, position_effect: effect, option_type: type, strike_price: strike.toFixed(4), expiration_date: date, ratio_quantity: 1, executions: n ? [{ price: price.toFixed(2), quantity: n.toFixed(5), timestamp: new Date(SIM_OPEN + min * 60_000).toISOString() }] : [] });
const spread = (id: string, effect: "open" | "close", a: number, b: number, o: { n?: number; min?: number; sym?: string; date?: string } = {}) => { const s = effect === "open" ? ["sell", "buy"] : ["buy", "sell"], n = o.n ?? 1, m = o.min ?? (effect === "open" ? 10 : 60);
  return { id, chain_symbol: o.sym ?? "SPY", state: "filled", legs: [leg(effect, s[0], "put", 720, a, n, m, o.date), leg(effect, s[1], "put", 715, b, n, m, o.date)] }; };
const all = (...os: any[]) => os.map((order) => ({ order, agentic: true })), read = (...os: any[]) => rounds(all(...os), SIM_DATE, roots);
const desk = () => { const st = newDay(SIM_DATE), rows: any[] = []; return { st, rows, ctx: { cfg: config, st, now: NOW, journal: (event: string, d: object) => { rows.push({ event, ...structuredClone(d) }); } } }; };

test("a spread you opened and closed in Robinhood is recorded at the real prices, once", () => {
  const d = desk(), open = spread("o1", "open", 3, 1.1), shut = spread("o2", "close", 1.5, 0.48);
  assert.match(apply(d.ctx, read(open))[0], /SPY put credit spread: 1 at 1.90. Watching/); const t = d.st.trades[0];
  assert.equal(t.credit, 1.9); assert.equal(t.width, 5); assert.equal(t.enteredAt, SIM_OPEN + 600_000); assert.equal(t.status, "open");
  const before = d.rows.length; assert.deepEqual(apply(d.ctx, read(open)), []); assert.equal(d.rows.length, before);
  assert.match(apply(d.ctx, read(shut, open))[0], /closed at 1.02. Result about \$88/); assert.equal(d.st.trades[0].status, "closed"); assert.equal(d.st.trades[0].pnl!.toFixed(2), "87.84");
  const n = d.rows.length; assert.deepEqual(apply(d.ctx, read(open, shut)), []); assert.equal(d.rows.length, n); assert.equal(d.st.trades.length, 1); assert.equal(record(d.rows).real[0].total, 88);
});
test("it links to the ticket it came from, and corrects a fill typed in wrong", () => {
  const legs = [{ side: "buy", type: "put", strike: 715, delta: .2 }, { side: "sell", type: "put", strike: 720, delta: .3 }] as any, idea = { id: "SPY-1", symbol: "SPY", strategy: "put credit spread", legs, credit: 1.85, width: 5, status: "open", ticket: { state: "live", until: NOW, minCredit: 1.7 } } as any;
  const a = desk(); a.st.positions.push(structuredClone(idea)); apply(a.ctx, read(spread("o1", "open", 3, 1.1))); assert.equal(a.st.trades[0].id, "SPY-1"); assert.equal(a.st.trades[0].plannedCredit, 1.85); assert.equal(a.st.positions[0].ticket!.state, "taken");
  const b = desk(); b.st.positions.push(structuredClone(idea)); recordFill(b.ctx, { id: "SPY-1", credit: 1.5, contracts: 1 }); assert.deepEqual(apply(b.ctx, read(spread("o1", "open", 3, 1.1))), []); assert.equal(b.st.trades.length, 1); assert.equal(b.st.trades[0].credit, 1.9);
});
test("adding averages the credit, a part close stays open, and the same strikes later are a new trade", () => {
  const d = desk(), one = spread("o1", "open", 3, 1.1), two = spread("o2", "open", 2.8, 1.1, { min: 20 });
  apply(d.ctx, read(one, two)); assert.equal(d.st.trades[0].contracts, 2); assert.equal(d.st.trades[0].credit, 1.8);
  apply(d.ctx, read(one, two, spread("o3", "close", 1.5, 0.5))); assert.equal(d.st.trades[0].status, "open"); assert.equal(d.st.trades[0].boughtBack, 1);
  const rest = [one, two, spread("o3", "close", 1.5, 0.5), spread("o4", "close", 1.0, 0.4, { min: 70 })];
  apply(d.ctx, read(...rest)); assert.equal(d.st.trades[0].status, "closed"); assert.equal(d.st.trades[0].debit, 0.8);
  apply(d.ctx, read(...rest, spread("o5", "open", 2, 1, { min: 80 }))); assert.equal(d.st.trades.length, 2); assert.equal(d.st.trades[1].status, "open");
});
test("anything that isn't a filled same-day credit spread is left alone", () => {
  const debit = spread("d", "open", 3, 1.1); debit.legs.forEach((l) => { l.side = l.side === "sell" ? "buy" : "sell"; });
  const single = spread("s", "open", 3, 1.1); single.legs.pop();
  assert.deepEqual(read(debit, single, spread("w", "open", 3, 1.1, { n: 0 }), spread("t", "open", 3, 1.1, { date: "2030-01-02" }), spread("a", "open", 3, 1.1, { sym: "AAPL" }), spread("c", "close", 3, 1.1)), []);
  assert.equal(read(spread("x", "open", 3, 1.1, { sym: "SPX" }))[0].symbol, "SPX"); assert.equal(read(spread("x", "open", 3, 1.1, { sym: "SPXW" }))[0].symbol, "SPX");
  const fly = { id: "f", chain_symbol: "SPXW", legs: [leg("open", "sell", "put", 7000, 9), leg("open", "buy", "put", 6980, 3), leg("open", "sell", "call", 7000, 9), leg("open", "buy", "call", 7020, 3)] }; assert.equal(read(fly)[0].strategy, "iron butterfly"); assert.equal(read(fly)[0].credit, 12);
});
test("a close this bot is still following is left to it", () => {
  const d = desk(); apply(d.ctx, read(spread("o1", "open", 3, 1.1))); d.st.trades[0].closing = { state: "working", price: 1.1, at: NOW, ref: "r" };
  assert.deepEqual(apply(d.ctx, read(spread("o1", "open", 3, 1.1), spread("o2", "close", 1.5, 0.48))), []); assert.equal(d.st.trades[0].status, "open");
});
test("every account that can trade spreads is read, nothing is sent, and one refusal doesn't stop the rest", async () => {
  const asked: any[] = [], b = robinhoodBroker({ now: () => NOW, contracts: async () => [], quotes: async () => new Map(), order: async () => { throw new Error("sent"); },
    read: async (tool, a: any) => { if (tool === "get_accounts") return { accounts: [{ account_number: "MAIN", option_level: "option_level_3", agentic_allowed: false }, { account_number: "AG", agentic_allowed: true }, { account_number: "IRA", option_level: "option_level_2" }, { account_number: "BAD", option_level: "option_level_3" }] };
      asked.push(a); if (a.account_number === "BAD") throw new Refused("no"); return { orders: a.account_number === "MAIN" ? [spread("m", "open", 3, 1.1)] : [], next: "" }; } }, roots);
  const quiet = console.error; console.error = () => {}; const got = await b.placed!(SIM_DATE); await b.placed!(SIM_DATE); console.error = quiet;
  assert.deepEqual(asked.map((a) => a.account_number), ["MAIN", "AG", "BAD", "MAIN", "AG"]); assert.ok(asked[0].created_at_gte < asked[3].created_at_gte);
  assert.equal(got.length, 1); assert.equal(got[0].agentic, false); const d = desk(); assert.match(apply(d.ctx, rounds(got, SIM_DATE, roots))[0], /outside your Agentic/); assert.equal(d.st.trades[0].agentic, false);
});
