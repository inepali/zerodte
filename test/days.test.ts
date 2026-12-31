import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Refused } from "../src/broker.ts";
import { missing, readDay, saveDays, savedDays } from "../src/days.ts";

const at = (d: string, hhmm: string) => Date.parse(`${d}T${hhmm}:00-05:00`), dir = () => mkdtempSync(join(tmpdir(), "days-"));
/** Real minutes from `since` on, filler before it, like Robinhood's answers. */
function market(since: string, o: { most?: number; restricted?: boolean; listed?: string } = {}) {
  const asked: { tool: string; a: any }[] = [], base: any = { SPX: 7300, SPY: 730, QQQ: 660 };
  const bars = (date: string, x: number, word = "price") => Array.from({ length: 392 }, (_, k) => ({ begins_at: new Date(at(date, "09:29") + k * 60_000).toISOString(), ...Object.fromEntries(["open", "high", "low", "close"].map((n) => [`${n}_${word}`, x.toFixed(2)])), interpolated: date < since }));
  const read = async (tool: string, a: any): Promise<any> => {
    asked.push({ tool, a }); const date = a.start_time?.slice(0, 10);
    if (tool === "get_indexes") return { indexes: [{ id: "spx", symbol: "SPX" }] };
    if (tool === "get_index_historicals") return o.restricted ? { results: [], restricted: [{ symbol: "SPX" }] } : { results: [{ bars: bars(date, 7300, "value").map((b) => ({ ...b, interpolated: false })) }] };
    if (tool === "get_equity_historicals") return { results: [{ bars: bars(date, base[a.symbols[0]]).map((b) => ({ ...b, interpolated: false })) }] };
    if (tool === "get_option_chains") return { chains: a.underlying_symbol === "SPX" ? [{ id: "monthly", symbol: "SPX", settle_on_open: true }, { id: "SPX", symbol: "SPXW", settle_on_open: false }] : [{ id: a.underlying_symbol, symbol: a.underlying_symbol }] };
    if (tool === "get_option_instruments") { assert.notEqual(a.chain_id, "monthly"); if (a.state !== (o.listed ?? "expired")) return { instruments: [] };
      const step = a.chain_id === "SPX" ? 5 : 1, mid = base[a.chain_id], all = Array.from({ length: 81 }, (_, k) => mid + (k - 40) * step * (step === 5 ? 2 : 1)).map((k) => ({ id: `${a.chain_id}|${a.type}|${k}`, type: a.type, expiration_date: a.expiration_dates, strike_price: k.toFixed(4) })), from = Number(a.cursor ?? 0);
      return { instruments: all.slice(from, from + 50), next: from + 50 < all.length ? String(from + 50) : "" }; }
    if (tool === "get_option_historicals") { if (a.instrument_ids.length > (o.most ?? 10)) throw new Refused("too many bars"); return { results: a.instrument_ids.map((id: string) => ({ instrument_id: id, bars: bars(date, 2.5) })) }; }
    throw new Error(tool);
  };
  return { read, asked };
}
test("finished days are listed newest first, without weekends, holidays or a day still trading", () => {
  const d = dir();
  assert.deepEqual(missing(at("2026-12-31", "13:17"), d), ["2026-12-30", "2026-12-29", "2026-12-28"]); assert.equal(missing(at("2026-12-31", "16:25"), d)[0], "2026-12-31");
});
test("days with real prices are saved once; a day of filler is marked gone and not asked for again", async () => {
  const d = dir(), m = market("2026-12-29"), now = at("2026-12-31", "13:17"), out = await saveDays(m.read, now, d);
  assert.deepEqual(savedDays(d), ["2026-12-29", "2026-12-30"]); assert.match(out[2], /2026-12-28: Robinhood no longer has it/); assert.deepEqual(missing(now, d), []);
  const day = readDay("2026-12-30", d); assert.equal(day.close, 960); assert.deepEqual(day.prices.SPX[0], [570, 7300, 7300, 7300, 7300]); assert.equal(day.prices.SPX.length, 390);
  assert.deepEqual([...new Set(day.options.map((o) => o.symbol))], ["SPX", "SPY", "QQQ"]); assert.ok(day.options.every((o) => o.bars.length === 390)); assert.ok(day.options.filter((o) => o.symbol === "SPX").every((o) => Math.abs(o.strike / 7300 - 1) <= 0.0201));
  const n = m.asked.length; assert.deepEqual(await saveDays(m.read, now, d), []); assert.equal(m.asked.length, n);
});
test("today is retried when it isn't ready; too-large requests are split; restricted SPX falls back to SPY", async () => {
  const d = dir(), now = at("2026-12-28", "16:25"); assert.ok((await saveDays(market("2026-12-29").read, now, d)).includes("2026-12-28: not ready yet")); assert.equal(missing(now, d)[0], "2026-12-28");
  await saveDays(market("2026-12-28", { most: 3, restricted: true, listed: "active" }).read, now, d); assert.deepEqual(savedDays(d), ["2026-12-28"]); assert.equal(readDay("2026-12-28", d).prices.SPX.length, 0); assert.ok(readDay("2026-12-28", d).options.length > 100);
});
