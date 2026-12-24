import { et } from "./calendar.ts";
import type { Bar, OptQuote, Provider } from "./types.ts";

const arr = <T>(x: T | T[] | null | undefined): T[] => (x == null ? [] : Array.isArray(x) ? x : [x]);

export function parseChain(j: any): OptQuote[] {
  return arr<any>(j?.options?.option).flatMap((o) => {
    if (o.bid == null || o.ask == null || (o.option_type !== "call" && o.option_type !== "put")) return [];
    const t = Math.max(Number(o.bid_date) || 0, Number(o.ask_date) || 0);
    return [{ root: String(o.root_symbol), type: o.option_type, strike: Number(o.strike), bid: Number(o.bid), ask: Number(o.ask), quoteTime: t || undefined }];
  });
}
export function parseBars(j: any): Bar[] {
  return arr<any>(j?.series?.data).map((b) => ({ t: Number(b.timestamp) * 1000, o: +b.open, h: +b.high, l: +b.low, c: +b.close, v: +b.volume }))
    .filter((b) => Object.values(b).every(Number.isFinite)).sort((a, b) => a.t - b.t);
}

export function tradier(token: string): Provider {
  const cache = new Map<string, { at: number; bars: Bar[] }>();
  async function get(path: string, q: Record<string, string>): Promise<any> {
    const res = await fetch(`https://api.tradier.com/v1/markets/${path}?${new URLSearchParams(q)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Tradier ${path} returned ${res.status}`);
    return res.json();
  }
  const stamp = (ms: number) => { const e = et(ms); return `${e.date} ${String(Math.floor(e.minute / 60)).padStart(2, "0")}:${String(e.minute % 60).padStart(2, "0")}`; };
  return {
    async bars(symbol, now) {
      const hit = cache.get(symbol);
      if (hit && now - hit.at < 20_000) return hit.bars; // SPX and SPY share SPY bars
      const bars = parseBars(await get("timesales", { symbol, interval: "5min", start: stamp(now - 6 * 86_400_000), end: stamp(now), session_filter: "open" }));
      cache.set(symbol, { at: now, bars });
      return bars;
    },
    async chain(symbol, date) { return parseChain(await get("options/chains", { symbol, expiration: date })); },
    async vix() {
      const q = arr<any>((await get("quotes", { symbols: "VIX" }))?.quotes?.quote)[0];
      return Number(q?.last) || null;
    },
  };
}
