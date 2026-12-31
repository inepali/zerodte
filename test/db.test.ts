import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
const dir = () => mkdtempSync(join(tmpdir(), "zdb-"));
const t = { id: "a", date: "2027-01-05", symbol: "SPX", strategy: "iron condor", contracts: 1, credit: 2 };
test("journal and days survive a reopen; two processes can share the file", () => {
  const d = dir(), a = openDb(d); a.append("trade_open", t, "t1"); a.saveDay("2027-01-05", { date: "2027-01-05", trades: [t] }); a.saveDay("2027-01-05", { date: "2027-01-05", trades: [] });
  const b = openDb(d); b.append("skip", { why: "x" }, "t2"); assert.equal(a.size(), 2); assert.deepEqual(a.rows()[1], { why: "x", event: "skip", at: "t2" }); a.close();
  assert.deepEqual(b.lastDay("2027-01-06").trades, []); assert.equal(b.lastDay("2027-01-04"), null); b.close();
});
test("the trades view follows corrections, closing, reopening and removal", () => {
  const db = openDb(dir()), one = () => db.trades()[0] as any; db.append("trade_open", t, "1"); db.append("trade_fix", { ...t, credit: 2.1 }, "2"); assert.equal(one().credit, 2.1); assert.equal(one().status, "open");
  db.append("trade_close", { ...t, credit: 2.1, debit: 1, pnl: 102.004 }, "3"); assert.equal(one().status, "closed"); assert.equal(one().pnl, 102);
  db.append("trade_reopen", { id: "a" }, "4"); assert.equal(one().status, "open"); assert.equal(one().pnl, null); assert.equal(one().symbol, "SPX"); db.append("trade_remove", { id: "a" }, "5"); assert.equal(db.trades().length, 0); db.close();
});
test("earlier files are brought over once, a cut-off line skipped", () => {
  const d = dir(); writeFileSync(join(d, "journal.jsonl"), `${JSON.stringify({ event: "trade_open", at: "1", ...t })}\n${JSON.stringify({ event: "skip", at: "2", why: "z" })}\n{"event":"ex`); writeFileSync(join(d, "state.json"), JSON.stringify({ date: "2027-01-05", trades: [t] }));
  let db = openDb(d); assert.equal(db.size(), 2); assert.equal(db.lastDay("2027-01-05").trades[0].id, "a"); assert.ok(existsSync(join(d, "journal.jsonl.imported")) && !existsSync(join(d, "state.json"))); db.close();
  db = openDb(d); assert.equal(db.size(), 2); db.close();
});
test("backups are complete, daily, and pruned", () => {
  const d = dir(), db = openDb(d); db.append("skip", { why: "x" }, "1"); for (let i = 1; i <= 5; i++) assert.ok(db.backup(`2027-01-0${i}`, 3)); assert.equal(db.backup("2027-01-05", 3), false);
  assert.deepEqual(readdirSync(join(d, "backups")).sort(), ["zerodte-2027-01-03.db", "zerodte-2027-01-04.db", "zerodte-2027-01-05.db"]); db.close();
});
