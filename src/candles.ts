// Price bars for the chart page: any stock, ETF or index Robinhood knows, in seven timeframes. Only reads.
import { Refused } from "./broker.ts";
import { et } from "./calendar.ts";
import { InputError } from "./trades.ts";
import type { Bar } from "./types.ts";

const MIN = 60_000, DAY = 86_400_000, OPEN = 570;
/** ask: the size Robinhood is asked for. size: minutes per bar after joining, when that differs. days: how far back. */
export const FRAMES = {
  "1m": { ask: "minute", days: 6, keep: 800 }, "5m": { ask: "minute", size: 5, days: 6, keep: 800 }, "15m": { ask: "5minute", size: 15, days: 30, keep: 800 }, "30m": { ask: "30minute", days: 60, keep: 800 },
  "1h": { ask: "30minute", size: 60, days: 60, keep: 800 }, "1D": { ask: "day", days: 730, keep: 600 }, "1W": { ask: "week", days: 1825, keep: 300 },
} as const;
export type Frame = keyof typeof FRAMES;
export const isFrame = (x: unknown): x is Frame => typeof x === "string" && Object.hasOwn(FRAMES, x);
const INDEXES = new Set(["SPX", "NDX", "VIX", "RUT", "DJI", "DJX", "XSP", "XND", "MRUT", "VIX1D", "VIX9D", "OEX"]);
export function symbolOf(x: unknown): string {
  const s = String(x ?? "").trim().toUpperCase().replace(/^[$^]/, "");
  if (!/^[A-Z][A-Z0-9.]{0,7}$/.test(s)) throw new InputError("Type a symbol like SPX, SPY or AAPL.");
  return s;
}

/** Joins bars into longer ones that start at the 9:30 open, as most charts do. */
export function join(bars: Bar[], size: number): Bar[] {
  const g = new Map<string, Bar>();
  for (const b of bars) {
    const { date, minute } = et(b.t), slot = Math.floor((minute - OPEN) / size), key = `${date} ${slot}`, x = g.get(key);
    if (!x) g.set(key, { ...b, t: b.t - (minute - OPEN - slot * size) * MIN - (b.t % MIN) });
    else { x.h = Math.max(x.h, b.h); x.l = Math.min(x.l, b.l); x.c = b.c; x.v += b.v; }
  }
  return [...g.values()];
}

type Read = (tool: any, args: object) => Promise<any>;
export function candles(read: Read) {
  const ids = new Map<string, string>(), cache = new Map<string, { at: number; from: number; m: Map<number, Bar> }>(), busy = new Map<string, Promise<Bar[]>>();
  async function fetchBars(symbol: string, ask: string, from: number): Promise<Bar[]> {
    const index = INDEXES.has(symbol), start_time = new Date(from).toISOString(), word = index ? "value" : "price"; let hit: any;
    if (index) {
      if (!ids.has(symbol)) { const id = (await read("get_indexes", { symbols: symbol }))?.indexes?.[0]?.id; if (!id) throw new InputError(`Robinhood doesn't offer ${symbol}.`); ids.set(symbol, id); }
      const d = await read("get_index_historicals", { instrument_ids: [ids.get(symbol)], start_time, interval: ask }); hit = d?.results?.[0];
      if (!hit && d?.restricted?.length) throw new InputError(`Robinhood restricts ${symbol} history for your account.`);
    } else hit = (await read("get_equity_historicals", { symbols: [symbol], start_time, interval: ask, bounds: "regular" }))?.results?.find((r: any) => r.symbol === symbol);
    const n = (x: unknown) => (x == null || x === "" ? NaN : Number(x));
    return (hit?.bars ?? []).filter((b: any) => !b.interpolated).map((b: any): Bar => ({ t: Date.parse(b.begins_at), o: n(b[`open_${word}`]), h: n(b[`high_${word}`]), l: n(b[`low_${word}`]), c: n(b[`close_${word}`]), v: index ? 0 : n(b.volume) || 0 }))
      .filter((b: Bar) => [b.t, b.o, b.h, b.l, b.c].every(Number.isFinite));
  }
  async function load(symbol: string, tf: Frame, now: number): Promise<Bar[]> {
    const f = FRAMES[tf], daily = f.ask === "day" || f.ask === "week", key = `${symbol} ${f.ask}`;
    let c = cache.get(key);
    if (!c || now - c.at >= (daily ? 60_000 : 8_000)) {
      // After the first load only the newest bars are asked for again, since they can still change.
      let days: number = f.days, got: Bar[] | null = null;
      if (c?.m.size) got = await fetchBars(symbol, f.ask, Math.max(...c.m.keys()) - (daily ? 8 * DAY : 30 * MIN));
      else for (;;) { try { got = await fetchBars(symbol, f.ask, now - days * DAY); break; } catch (e) { if (!(e instanceof Refused) || !/too many|narrow|range|limit|exceed/i.test(e.message) || days < 2) throw e; days /= 2; } } // more bars than one answer may hold
      c ??= { at: 0, from: 0, m: new Map() }; for (const b of got) c.m.set(b.t, b); c.at = now;
      cache.delete(key); cache.set(key, c); if (cache.size > 12) cache.delete(cache.keys().next().value!);
    }
    const bars = [...c.m.values()].sort((a, b) => a.t - b.t);
    if (!bars.length) { cache.delete(key); throw new InputError(`Robinhood has no ${tf} prices for ${symbol}. Check the symbol.`); }
    return ("size" in f ? join(bars, f.size) : bars).slice(-f.keep);
  }
  return async (symbol: string, tf: Frame, now: number): Promise<Bar[]> => {
    const key = `${symbol} ${FRAMES[tf].ask}`, before = busy.get(key); // two open pages ask once
    if (before) await before.catch(() => {});
    const p = load(symbol, tf, now).catch((e) => { throw e instanceof Refused ? new InputError(/not.?found|invalid|unknown|no such/i.test(e.message) ? `Robinhood doesn't know ${symbol}.` : `Robinhood said no to ${symbol}: ${e.message.slice(0, 140)}`) : e; });
    busy.set(key, p);
    try { return await p; } finally { if (busy.get(key) === p) busy.delete(key); }
  };
}
/** For sources that only have the bot's own 5-minute bars, like the practice day. */
export const fromBars = (bars: (s: string, now: number) => Promise<Bar[]>, known: string[]) => async (symbol: string, tf: Frame, now: number): Promise<Bar[]> => {
  const size = { "5m": 5, "15m": 15, "30m": 30, "1h": 60 }[tf as string];
  if (!size || !known.includes(symbol)) throw new InputError(`This price source only charts ${known.join(", ")} on 5m to 1h.`);
  return join(await bars(symbol, now), size);
};
