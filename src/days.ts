// Keeps each day's 1-minute prices. Robinhood drops them about a day after options expire, so they are saved while they exist. Only reads.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Refused } from "./broker.ts";
import { et, session } from "./calendar.ts";
import { DATA } from "./db.ts";
import type { OptType } from "./types.ts";

export type Read = (tool: any, args: object) => Promise<any>;
/** minute of the day in ET, then open, high, low, close */
export type Minute = [number, number, number, number, number];
export interface Saved { date: string; close: number; prices: Record<string, Minute[]>; options: { symbol: string; type: OptType; strike: number; bars: Minute[] }[] }
const DAY = 86_400_000, LOOK_BACK = 6, AT_ONCE = 10, WINGS = 0.02, ROOTS = { SPX: "SPXW", SPY: "SPY", QQQ: "QQQ" };
const list = (d: any, k: string): any[] => d?.[k] ?? [], folder = (dir: string) => join(dir, "days");
export const savedDays = (dir = DATA) => existsSync(folder(dir)) ? readdirSync(folder(dir)).filter((f) => f.endsWith(".json.gz")).map((f) => f.slice(0, 10)).sort() : [];
export const readDay = (date: string, dir = DATA): Saved => JSON.parse(gunzipSync(readFileSync(join(folder(dir), `${date}.json.gz`))).toString());

/** Finished days not saved yet, newest first. A day already found to be gone isn't asked for again. */
export function missing(now: number, dir = DATA): string[] {
  const have = new Set(savedDays(dir)), out: string[] = [], today = et(now);
  for (let k = 0; k <= LOOK_BACK; k++) {
    const date = et(now - k * DAY).date, ses = session(date);
    if (!ses || have.has(date) || out.includes(date) || existsSync(join(folder(dir), `${date}.gone`)) || (date === today.date && today.minute < ses.close + 20)) continue;
    out.push(date);
  }
  return out;
}

/** One day, or null when Robinhood no longer has its prices. */
export async function fetchDay(read: Read, date: string): Promise<Saved | null> {
  const ses = session(date)!, span = { start_time: `${date}T13:00:00Z`, end_time: `${date}T21:30:00Z`, interval: "minute" };
  const minutes = (bars: any[], word: "price" | "value"): Minute[] => bars.filter((b) => !b.interpolated).flatMap((b): Minute[] => {
    const t = et(Date.parse(b.begins_at)), v = ["open", "high", "low", "close"].map((k) => Number(b[`${k}_${word}`]));
    return t.date === date && t.minute >= ses.open && t.minute < ses.close && v.every((x) => Number.isFinite(x)) ? [[t.minute, v[0], v[1], v[2], v[3]]] : [];
  });
  const prices: Record<string, Minute[]> = {}, options: Saved["options"] = [], enough = (ses.close - ses.open) / 2;
  for (const s of ["SPY", "QQQ"]) prices[s] = minutes(list(list(await read("get_equity_historicals", { symbols: [s], bounds: "regular", ...span }), "results")[0], "bars"), "price");
  try { const id = list(await read("get_indexes", { symbols: "SPX" }), "indexes")[0]?.id; prices.SPX = id ? minutes(list(list(await read("get_index_historicals", { instrument_ids: [id], ...span }), "results")[0], "bars"), "value") : []; }
  catch (e) { if (!(e instanceof Refused)) throw e; prices.SPX = []; }
  for (const [symbol, root] of Object.entries(ROOTS)) {
    const own = prices[symbol].length ? prices[symbol] : symbol === "SPX" ? prices.SPY.map((m) => m.map((x, i) => (i ? x * 10 : x)) as Minute) : [];
    if (!own.length) throw new Error(`no ${symbol} price for ${date}`);
    const lo = Math.min(...own.map((m) => m[3])) * (1 - WINGS), hi = Math.max(...own.map((m) => m[2])) * (1 + WINGS), middle = own[own.length >> 1][4];
    const chain = list(await read("get_option_chains", { underlying_symbol: symbol }), "chains").find((c) => c.symbol === root && c.settle_on_open !== true)?.id;
    if (!chain) throw new Error(`Robinhood lists no ${root} chain`);
    const want: { id: string; type: OptType; strike: number }[] = [];
    for (const type of ["call", "put"] as const) for (const state of ["expired", "active"]) { // it can take a while after the close to be called expired
      const got = want.length; let cursor: string | undefined;
      for (let page = 0; page < 30; page++) {
        const d = await read("get_option_instruments", { chain_id: chain, expiration_dates: date, type, state, ...(cursor ? { cursor } : {}) });
        for (const c of list(d, "instruments")) { const strike = Number(c.strike_price); if (c.expiration_date === date && c.type === type && strike >= lo && strike <= hi) want.push({ id: c.id, type, strike }); }
        if (!(cursor = d.next || undefined)) break;
      }
      if (want.length > got) break;
    }
    want.sort((a, b) => Math.abs(a.strike - middle) - Math.abs(b.strike - middle));
    const get = async (xs: typeof want): Promise<void> => {
      let d: any;
      try { d = await read("get_option_historicals", { instrument_ids: xs.map((x) => x.id), bounds: "regular", ...span }); }
      catch (e) { if (!(e instanceof Refused) || xs.length === 1) throw e; const h = xs.length >> 1; await get(xs.slice(0, h)); return get(xs.slice(h)); } // too much for one answer
      for (const r of list(d, "results")) { const x = xs.find((y) => y.id === r.instrument_id), bars = minutes(list(r, "bars"), "price"); if (x && bars.length) options.push({ symbol, type: x.type, strike: x.strike, bars }); }
    };
    for (let i = 0; i < want.length; i += AT_ONCE) {
      await get(want.slice(i, i + AT_ONCE));
      // The strikes nearest the price come first. If even they are filler, the day is gone.
      if (i === 0 && Math.max(0, ...options.filter((o) => o.symbol === symbol).map((o) => o.bars.length)) < enough) { if (symbol === "SPX") return null; break; }
    }
  }
  return { date, close: ses.close, prices, options };
}

/** Saves what is missing. Returns one line per day looked at. */
export async function saveDays(read: Read, now: number, dir = DATA): Promise<string[]> {
  const out: string[] = [];
  for (const date of missing(now, dir)) {
    mkdirSync(folder(dir), { recursive: true });
    const file = join(folder(dir), `${date}.json.gz`), d = await fetchDay(read, date);
    if (d) { writeFileSync(`${file}.tmp`, gzipSync(JSON.stringify(d))); renameSync(`${file}.tmp`, file); out.push(`${date}: saved ${d.options.length} option contracts, ${d.options.reduce((s, o) => s + o.bars.length, 0).toLocaleString("en-US")} prices`); }
    else if (date !== et(now).date) { writeFileSync(join(folder(dir), `${date}.gone`), ""); out.push(`${date}: Robinhood no longer has it`); }
    else out.push(`${date}: not ready yet`);
  }
  return out;
}
