import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { newDay } from "../src/engine.ts";
import { closedTrades, record } from "../src/history.ts";
import { csv, logRows } from "../src/log.ts";
import { listen } from "../src/server.ts";
import { SIM_DATE, SIM_OPEN } from "../src/sim.ts";
import { deleteTrade, editTrade, profit, recordClose, reopen, restoreTrade } from "../src/trades.ts";
import { et, fromEt } from "../src/calendar.ts";
import { apply, rounds } from "../src/fills.ts";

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
  const lines = csv(logRows(closedTrades(d.rows), [])).trim().split("\r\n"); assert.equal(lines.length, 2); assert.match(lines[0], /^\ufeff?Date,Opened/); assert.match(lines[1], /,-110\.16,-57\.9,/); assert.ok(lines[1].endsWith(`"'=HYPERLINK(""x""), now",,`));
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

const form = (o: object = {}) => ({ id: "a", entry: "1.9", exit: "1.02", contracts: "1", fees: "0.16", opened: `${SIM_DATE}T09:42`, closed: `${SIM_DATE}T11:00`, strikes: ["720", "715"], note: "", ...o });
const closedDesk = () => { const d = desk(open("a", 12)); recordClose(d.ctx, { id: "a", debit: 1.02 }, SIM_OPEN + 90 * 60_000 + 7000); return d; };
test("New York times are read right in winter and summer, and nonsense is refused", () => {
  for (const s of ["2026-12-31T10:42", "2026-07-01T09:30"]) { const t = et(fromEt(s)); assert.equal(`${t.date} ${t.minute}`, `${s.slice(0, 10)} ${s.startsWith("2026-12") ? 642 : 570}`); }
  for (const s of ["", "2026-13-01T10:00", "2027-03-14T02:30", "x"]) assert.ok(Number.isNaN(fromEt(s)), s);
});
test("an edit changes the log, the totals and today's result, and keeps untouched seconds", () => {
  const d = closedDesk(), was = d.st.trades[0].closedAt; editTrade(d.ctx, form({ entry: "2", contracts: "2", fees: "8", note: " chased it " }), []);
  const t = d.st.trades[0]; assert.equal(t.pnl!.toFixed(2), "188.00"); assert.equal(t.closedAt, was); assert.equal(t.maxLossPerContract, 300); assert.equal(record(d.rows).real[0].total, 188);
  const [r] = logRows(closedTrades(d.rows), d.st.trades); assert.deepEqual([r.fees, r.note, r.edited, r.pct], [8, "chased it", true, 49]);
  const other = desk(); editTrade(other.ctx, form({ exit: "3" }), closedTrades(d.rows)); assert.equal(other.st.trades.length, 0); assert.equal(closedTrades(other.rows)[0].pnl!.toFixed(2), "-110.16"); assert.ok(!("event" in JSON.parse(JSON.stringify({ ...other.rows[0], event: undefined }))));
});
test("an edit that can't be right is refused and changes nothing", () => {
  const d = closedDesk(), n = d.rows.length;
  for (const bad of [{ entry: "" }, { entry: "5" }, { exit: "" }, { exit: "9" }, { contracts: "1.5" }, { fees: "-1" }, { fees: "" }, { opened: "" }, { closed: "" }, { closed: `${SIM_DATE}T09:00` }, { opened: "2099-01-01T10:00" }, { strikes: ["720"] }, { strikes: ["715", "720"] }, { id: "zz" }, { note: "x".repeat(501) }]) assert.throws(() => editTrade(d.ctx, form(bad), []), JSON.stringify(bad));
  assert.equal(d.rows.length, n); assert.equal(d.st.trades[0].pnl!.toFixed(2), "87.84"); editTrade(d.ctx, form({ exit: "0", closed: "" }), []); assert.equal(d.st.trades[0].pnl!.toFixed(2), "189.84");
  assert.throws(() => editTrade(desk(open("a", 1)).ctx, form(), []), /still open/);
});
test("a deleted trade leaves the totals, can be put back, and Robinhood's records respect both edits and deletions", () => {
  const leg = (e: string, side: string, k: number, p: number, min: number) => ({ side, position_effect: e, option_type: "put", strike_price: String(k), expiration_date: SIM_DATE, ratio_quantity: 1, executions: [{ price: String(p), quantity: "1", timestamp: new Date(SIM_OPEN + min * 60_000).toISOString() }] });
  const found = rounds([{ order: { id: "o", chain_symbol: "SPY", legs: [leg("open", "sell", 720, 3, 10), leg("open", "buy", 715, 1.1, 10)] }, agentic: true }, { order: { id: "c", chain_symbol: "SPY", legs: [leg("close", "buy", 720, 1.5, 60), leg("close", "sell", 715, 0.48, 60)] }, agentic: true }], SIM_DATE, { SPY: "SPY" });
  const d = desk(); apply(d.ctx, found); const id = d.st.trades[0].id; assert.equal(d.st.trades[0].closedAt, SIM_OPEN + 3_600_000); assert.equal(closedTrades(d.rows)[0].closedAt, SIM_OPEN + 3_600_000);
  editTrade(d.ctx, form({ id, exit: "1.1", closed: `${SIM_DATE}T10:30`, opened: `${SIM_DATE}T09:40` }), []); apply(d.ctx, found); assert.equal(d.st.trades[0].debit, 1.1);
  const was = deleteTrade(d.ctx, { id }, []); apply(d.ctx, found); assert.equal(d.st.trades.length, 0); assert.equal(closedTrades(d.rows).length, 0);
  restoreTrade(d.ctx, was); apply(d.ctx, found); assert.equal(d.st.trades.length, 1); assert.equal(closedTrades(d.rows)[0].debit, 1.1);
});
