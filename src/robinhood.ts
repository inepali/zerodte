// Live prices from Robinhood's Trading MCP. The bot reads with the tools listed here. The only orders it can send are closes, through src/broker.ts.
import { assertCloseOnly, Refused, robinhoodBroker, type Broker, type Contract } from "./broker.ts";
import { candles, type Frame } from "./candles.ts";
import { config } from "./config.ts";
import { fileStore, MCP_URL, SignInNeeded, tokenSource, type Store } from "./robinhood-auth.ts";
import type { Bar, OptQuote, OptType, Provider } from "./types.ts";

export const READ_TOOLS = ["get_equity_historicals", "get_indexes", "get_index_quotes", "get_index_historicals", "get_option_historicals", "get_option_chains", "get_option_instruments", "get_option_quotes",
  "get_accounts", "get_option_positions", "get_option_orders", "get_trade_approval_setting", "review_option_order" /* a dry run */] as const;
type Tool = (typeof READ_TOOLS)[number];
const PROTOCOL = "2025-06-18", PER_QUOTE_CALL = 20, MAX_PAGES = 30, BAND = 0.03, NEAR = 9 /* strikes, when only watching */;
const M1 = 60_000, M5 = 300_000, DAY = 86_400_000;

/** The answer with this id, from plain JSON or an event stream. */
export function parseRpc(type: string, text: string, id: number): any {
  const msgs = type.includes("text/event-stream")
    ? text.split(/\r?\n\r?\n/).map((ev) => ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n")).filter(Boolean).map((s) => JSON.parse(s))
    : [JSON.parse(text)];
  const m = msgs.flat().find((x) => x?.id === id);
  if (!m) throw new Error("Robinhood's answer had no result");
  return m;
}
class RateLimited extends Error {}
export function toolData(tool: string, m: any): any {
  const said = String(m.error?.message ?? (m.result?.isError ? m.result.content?.[0]?.text ?? "unknown error" : "")).slice(0, 200);
  if (said) { if (/RATE_?LIMIT|too many requests/i.test(said)) throw new RateLimited(`Robinhood is limiting requests (${tool})`); if (/API error 5\d\d|time.?out|unavailable/i.test(said)) throw new Error(`Robinhood ${tool}: ${said}`); throw new Refused(`Robinhood ${tool}: ${said}`); }
  let p = m.result?.structuredContent;
  if (!p) { try { p = JSON.parse(m.result?.content?.[0]?.text ?? ""); } catch { /* handled below */ } }
  if (!p?.data) throw new Error(`Robinhood ${tool}: no data`);
  return p.data;
}

export interface Options { store?: Store; fetch?: typeof fetch; perSecond?: number; log?: (m: string) => void; warn?: (m: string) => void; sleep?: (ms: number) => Promise<void> }
/** One connection. Calls are spaced out, because Robinhood publishes no limit; 6 a second has been measured as safe. */
export function connect(o: Options = {}) {
  const f = o.fetch ?? fetch, gap = 1000 / (o.perSecond ?? 6), sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const tokens = tokenSource(o.store ?? fileStore(), f, o.warn ?? o.log);
  let session: Promise<string> | null = null, nextId = 1, slot = 0;
  async function post(body: object, sid: string, token: string) {
    return f(MCP_URL, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), body: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, "content-type": "application/json",
      accept: "application/json, text/event-stream", "mcp-protocol-version": PROTOCOL, ...(sid ? { "mcp-session-id": sid } : {}) } });
  }
  async function open(token: string): Promise<string> {
    const id = nextId++, res = await post({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "zerodte", version: "0.3.0" } } }, "", token);
    if (res.status === 401) throw Object.assign(new Error("401"), { status: 401 });
    if (!res.ok) throw new Error(`Robinhood returned ${res.status}`);
    const m = parseRpc(res.headers.get("content-type") ?? "", await res.text(), id);
    if (m.error) throw new Error(`Robinhood: ${String(m.error.message).slice(0, 200)}`);
    const sid = res.headers.get("mcp-session-id") ?? "";
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sid, token).then((r) => r.text()).catch(() => {});
    return sid;
  }
  return {
    expiresAt: tokens.expiresAt,
    async call(tool: Tool, args: object): Promise<any> {
      if (!READ_TOOLS.includes(tool)) throw new Error(`${tool} is not a read-only tool this bot may use`);
      return run(tool, args, false);
    },
    /** Orders skip the queue. Only a closing order, or cancelling one, gets through. */
    async order(tool: "place_option_order" | "cancel_option_order", args: object): Promise<any> {
      if (tool === "place_option_order") assertCloseOnly(args); else if (tool !== "cancel_option_order") throw new Error(`${tool} is not an order this bot may send`);
      return run(tool, args, true);
    },
  };
  async function run(tool: string, args: object, urgent: boolean): Promise<any> {
      let token = await tokens.get(), renewed = false, reopened = false, waited = false;
      for (;;) {
        const wait = urgent && !waited ? 0 : Math.max(0, slot - Date.now()); slot = Math.max(Date.now(), slot) + gap;
        if (wait) await sleep(wait);
        let res: Response, id = 0;
        try {
          session ??= open(token);
          const sid = await session;
          id = nextId++;
          res = await post({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } }, sid, token);
          if (res.status === 401) throw Object.assign(new Error("401"), { status: 401 });
        } catch (e: any) {
          if (e?.status !== 401) { session = null; throw e; }
          session = null;
          if (renewed) throw new SignInNeeded("Robinhood ended the sign-in");
          renewed = true; token = await tokens.get(token); continue;
        }
        if ((res.status === 404 || res.status === 400) && !reopened) { reopened = true; session = null; continue; } // it forgot the session
        try {
          if (res.status === 429) throw new RateLimited(`Robinhood is limiting requests (${tool})`);
          if (!res.ok) throw new Error(`Robinhood ${tool} returned ${res.status}`);
          return toolData(tool, parseRpc(res.headers.get("content-type") ?? "", await res.text(), id));
        } catch (e) {
          if (!(e instanceof RateLimited) || waited) throw e;
          waited = true; slot = Math.max(slot, Date.now() + (urgent ? 1000 : 5000));
        }
      }
  }
}

type mcpCall = ReturnType<typeof connect>["call"];
const rows = (tool: string, d: any, key: string): any[] => { if (!Array.isArray(d?.[key])) throw new Error(`Robinhood ${tool}: no ${key}`); return d[key]; };
const num = (x: unknown) => (x === null || x === undefined || x === "" ? NaN : Number(x));

export function parseMinutes(d: any, symbol: string): Bar[] {
  const s = rows("get_equity_historicals", d, "results").find((r) => r.symbol === symbol);
  if (!s) throw new Error(`Robinhood has no price bars for ${symbol}`);
  // An interpolated bar is a filler for a minute without trades, not a price.
  return (s.bars ?? []).filter((b: any) => !b.interpolated).map((b: any) => ({ t: Date.parse(b.begins_at), o: num(b.open_price), h: num(b.high_price), l: num(b.low_price), c: num(b.close_price), v: num(b.volume) }))
    .filter((b: Bar) => Object.values(b).every(Number.isFinite));
}
/** 5m bars built from minutes, because Robinhood's own 5m bars have been seen to miss trades. The newest one waits for its last minute. */
export function to5(minutes: Bar[]): Bar[] {
  const g = new Map<number, Bar[]>();
  for (const b of [...minutes].sort((a, b) => a.t - b.t)) { const k = Math.floor(b.t / M5) * M5; g.set(k, [...(g.get(k) ?? []), b]); }
  const out = [...g].map(([t, x]) => ({ t, o: x[0].o, h: Math.max(...x.map((b) => b.h)), l: Math.min(...x.map((b) => b.l)), c: x.at(-1)!.c, v: x.reduce((s, b) => s + b.v, 0) }));
  const last = out.at(-1);
  if (last && g.get(last.t)!.at(-1)!.t < last.t + 4 * M1) out.pop();
  return out;
}
export function parseQuotes(d: any): Map<string, { bid: number; ask: number; at: number }> {
  return new Map(rows("get_option_quotes", d, "results").flatMap(({ quote: q }: any) => {
    const bid = num(q?.bid_price), ask = num(q?.ask_price), at = Date.parse(q?.updated_at);
    // No timestamp means no way to tell a stale price, so it is not used.
    return q?.instrument_id && [bid, ask, at].every(Number.isFinite) ? [[q.instrument_id, { bid, ask, at }] as const] : [];
  }));
}

export function robinhood(o: Options = {}): Provider & { read: mcpCall; calls: () => number; expiresAt: () => number | null; broker: Broker } {
  const mcp = connect(o), log = o.log ?? console.error;
  let calls = 0;
  const call: typeof mcp.call = (t, a) => { calls++; return mcp.call(t, a); };
  const minutes = new Map<string, { at: number; m: Map<number, Bar> }>(), contracts = new Map<string, Promise<Contract[]>>(), ids = new Map<string, string>();
  let vixWarned = false;

  async function index(symbol: string): Promise<number> {
    if (!ids.has(symbol)) {
      const d = await call("get_indexes", { symbols: symbol }), no = d.restricted?.find?.((r: any) => r.symbol === symbol), hit = rows("get_indexes", d, "indexes").find((r) => String(r.symbol).replace(/^\$/, "") === symbol);
      if (!hit?.id) throw new Error(no ? `Robinhood restricts ${symbol}: ${String(no.message).slice(0, 150)}` : `Robinhood lists no index ${symbol}`);
      ids.set(symbol, hit.id);
    }
    const q = rows("get_index_quotes", await call("get_index_quotes", { instrument_ids: [ids.get(symbol)] }), "quotes")[0], v = num(q?.value);
    if (!(v > 0)) throw new Error(`Robinhood has no value for ${symbol}`);
    return v;
  }
  async function bars(symbol: string, now: number): Promise<Bar[]> {
    const c = minutes.get(symbol) ?? { at: 0, m: new Map<number, Bar>() };
    if (now - c.at >= 20_000) { // SPX and SPY share SPY bars
      const newest = Math.max(0, ...c.m.keys()), from = Math.max(now - 6 * DAY, newest - 10 * M1); // the last few minutes can still be revised
      for (const b of parseMinutes(await call("get_equity_historicals", { symbols: [symbol], start_time: new Date(from).toISOString(), interval: "minute", bounds: "regular" }), symbol)) c.m.set(b.t, b);
      for (const t of c.m.keys()) if (t < now - 7 * DAY) c.m.delete(t);
      c.at = now; minutes.set(symbol, c);
    }
    return to5([...c.m.values()].filter((b) => b.t <= now));
  }
  async function listing(symbol: string, date: string): Promise<Contract[]> {
    const out: Contract[] = [];
    for (const ch of rows("get_option_chains", await call("get_option_chains", { underlying_symbol: symbol }), "chains")) {
      if (ch.settle_on_open === true || !ch.expiration_dates?.includes(date)) continue; // morning-settled SPX monthlies stopped trading yesterday
      if (num(ch.trade_value_multiplier) !== 100) continue; // adjusted contracts
      for (const type of ["call", "put"] as const) {
        const seen = new Set<string>(); let cursor: string | undefined;
        for (let page = 0; ; page++) {
          if (page === MAX_PAGES) throw new Error(`Robinhood's ${symbol} contract list never ended`);
          const d = await call("get_option_instruments", { chain_id: ch.id, expiration_dates: date, type, state: "active", ...(cursor ? { cursor } : {}) });
          for (const r of rows("get_option_instruments", d, "instruments")) if (r.expiration_date === date && r.type === type && r.tradability !== "untradable" && num(r.strike_price) > 0) out.push({ id: r.id, root: ch.symbol, type, strike: num(r.strike_price), ticks: ch.min_ticks_multileg });
          cursor = d.next || undefined;
          if (!cursor) break;
          if (seen.has(cursor)) throw new Error(`Robinhood's ${symbol} contract list repeats itself`);
          seen.add(cursor);
        }
      }
    }
    if (!out.length) throw new Error(`Robinhood lists no ${symbol} options expiring ${date}`);
    return out;
  }
  function contractsFor(symbol: string, date: string): Promise<Contract[]> {
    const key = `${symbol} ${date}`;
    if (!contracts.has(key)) {
      for (const k of contracts.keys()) if (!k.endsWith(date)) contracts.delete(k);
      const p = listing(symbol, date); contracts.set(key, p); p.catch(() => contracts.delete(key));
    }
    return contracts.get(key)!;
  }
  const broker = robinhoodBroker({ read: (t, a) => call(t as Tool, a), order: mcp.order, contracts: contractsFor, now: Date.now,
    quotes: async (list) => parseQuotes(await call("get_option_quotes", { instrument_ids: list })) }, Object.fromEntries(config.symbols.map((s) => [s.symbol, s.root])));
  const chart = candles(call);
  return {
    candles: (symbol, tf, now) => chart(symbol, tf as Frame, now),
    broker, bars, read: call, calls: () => calls, expiresAt: mcp.expiresAt,
    async ready() { await index("SPX"); },
    async vix() {
      try { return await index("VIX"); }
      catch (e) { if (e instanceof SignInNeeded) throw e; if (!vixWarned) { vixWarned = true; log(`VIX: ${e instanceof Error ? e.message : e}. The VIX limit is not being checked.`); } return null; }
    },
    async chain(symbol, date, now, strikes = [], near) {
      const list = await contractsFor(symbol, date);
      const spot = near ? near : symbol === "SPX" ? await index("SPX") : (await bars(symbol, now)).at(-1)?.c;
      if (!spot) throw new Error(`Robinhood has no price for ${symbol}`);
      // Strikes near the price are all the rules use. Legs you hold are always included, however far the price has run.
      const around = near ? new Set([...new Set(list.map((c) => c.strike))].sort((a, b) => Math.abs(a - near) - Math.abs(b - near)).slice(0, NEAR)) : null;
      const want = list.filter((c) => (around ? around.has(c.strike) : Math.abs(c.strike / spot - 1) <= BAND) || strikes.includes(c.strike)), chunks: Contract[][] = [];
      for (let i = 0; i < want.length; i += PER_QUOTE_CALL) chunks.push(want.slice(i, i + PER_QUOTE_CALL));
      const quotes = (await Promise.all(chunks.map(async (c) => parseQuotes(await call("get_option_quotes", { instrument_ids: c.map((x) => x.id) }))))).flatMap((m) => [...m]);
      const by = new Map(quotes);
      return want.flatMap((c): OptQuote[] => { const q = by.get(c.id); return q ? [{ root: c.root, type: c.type, strike: c.strike, bid: q.bid, ask: q.ask, quoteTime: q.at }] : []; });
    },
  };
}
