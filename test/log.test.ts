import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { newDay } from "../src/engine.ts";
import { closedTrades, record } from "../src/history.ts";
import { csv, logRows } from "../src/log.ts";
import { listen } from "../src/server.ts";
import { SIM_DATE, SIM_OPEN } from "../src/sim.ts";
import { profit, recordClose, reopen } from "../src/trades.ts";

const legs = [{ side: "sell", type: "put", strike: 720, delta: .3 }, { side: "buy", type: "put", strike: 715, delta: .2 }] as any;
const open = (id: string, min: number, credit = 1.9, contracts = 1): any => ({ id, date: SIM_DATE, symbol: "SPY", strategy: "put credit spread", legs, credit, plannedCredit: credit, width: 5, maxLossPerContract: (5 - credit) * 100, contracts, enteredAt: SIM_OPEN + min * 60_000, status: "open" });
const desk = (...ts: any[]) => { const st = newDay(SIM_DATE), rows: any[] = []; st.trades = ts; return { st, rows, ctx: { cfg: config, st, now: SIM_OPEN + 300 * 60_000, journal: (event: string, d: object) => { rows.push({ event, ...structuredClone(d) }); } } }; };

test("a closed trade shows real times, dollars after fees and percent of the credit", () => {
  const d = desk(open("a", 12)); d.st.trades[0].exit = { reason: "profit slipped to the floor", rank: 1, at: 0, alertedAt: 0 }; recordClose(d.ctx, { id: "a", debit: 1.02 }, SIM_OPEN + 90 * 60_000);
  const [r] = logRows(closedTrades(d.rows), d.st.trades);
  assert.equal(r.opened, `${SIM_DATE} 09:42`); assert.equal(r.closed, `${SIM_DATE} 11:00`); assert.equal(r.heldMin, 78); assert.equal(r.strikes, "720/715 put");
  assert.equal(r.pnl, 87.84); assert.equal(r.fees, 0.16); assert.equal(r.pct, 46.3); assert.equal(r.onRisk, 28.3); assert.equal(r.call, "profit slipped to the floor");
});
test("losses, expiry, open and reopened trades are listed once each, newest first", () => {
  const d = desk(open("loss", 10), open("exp", 20, 1.5, 2), open("held", 30), open("undo", 40)); recordClose(d.ctx, { id: "loss", debit: 3 }); recordClose(d.ctx, { id: "exp", debit: 0 }); recordClose(d.ctx, { id: "undo", debit: 1 }); reopen(d.ctx, { id: "undo" });
  const rows = logRows(closedTrades(d.rows), d.st.trades), by = Object.fromEntries(rows.map((r) => [r.id, r])); assert.deepEqual(rows.map((r) => r.id), ["undo", "held", "exp", "loss"]);
  assert.equal(by.loss.pct, -57.9); assert.equal(by.loss.pnl, -110.16); assert.equal(by.exp.expired, true); assert.equal(by.exp.closed, null); assert.equal(by.exp.pct, 100); assert.equal(by.exp.fees, 0.16); assert.equal(by.undo.status, "open"); assert.equal(by.undo.pnl, null);
  assert.equal(rows.filter((r) => r.pnl != null).reduce((s, r) => s + r.pnl!, 0).toFixed(0), String(record(d.rows).real[0].total)); assert.equal(profit(config, d.st.trades[0], 3).toFixed(2), "-110.16");
});
test("the CSV has every trade, keeps numbers as numbers and defuses formulas", () => {
  const d = desk(open("a", 1)); d.st.trades[0].exit = { reason: '=HYPERLINK("x"), now', rank: 1, at: 0, alertedAt: 0 }; recordClose(d.ctx, { id: "a", debit: 3 });
  const lines = csv(logRows(closedTrades(d.rows), [])).trim().split("\r\n"); assert.equal(lines.length, 2); assert.match(lines[0], /^\ufeff?Date,Opened/); assert.match(lines[1], /,-110\.16,-57\.9,/); assert.ok(lines[1].endsWith(`"'=HYPERLINK(""x""), now"`));
});
test("the page and its data need the password when one is set", async () => {
  const d = desk(open("a", 1)); recordClose(d.ctx, { id: "a", debit: 1 });
  const base: any = { cfg: config, state: () => d.st, save: () => {}, now: () => d.ctx.now, live: { lastMonitor: 0, lastSeek: 0, errors: [] }, journal: () => {}, history: () => record(d.rows), closed: () => closedTrades(d.rows) };
  const s = await listen(base, "127.0.0.1", 0), at = (p: string, srv = s) => fetch(`http://127.0.0.1:${(srv.address() as any).port}${p}`, { redirect: "manual" });
  const l = await listen({ ...base, password: "a-long-test-value" }, "127.0.0.1", 0);
  try {
    assert.match(await (await at("/log")).text(), /Trade log/); assert.equal((await (await at("/api/log")).json()).rows.length, 1);
    const c = await at("/api/log.csv"); assert.match(c.headers.get("content-type")!, /csv/); assert.match(c.headers.get("content-disposition")!, /zerodte-trades-/);
    for (const p of ["/api/log", "/api/log.csv"]) assert.equal((await at(p, l)).status, 401); const r = await at("/log", l); assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "/");
  } finally { s.close(); l.close(); }
});
