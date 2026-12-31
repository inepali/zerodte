import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { noBrain } from "../src/brain.ts";
import { config, type Config } from "../src/config.ts";
import { manage, newDay, tick } from "../src/engine.ts";
import { Chain } from "../src/pricing.ts";
import { packagePrice } from "../src/strategy.ts";
import { connect, parseQuotes, parseRpc, READ_TOOLS, robinhood, to5, toolData } from "../src/robinhood.ts";
import { fileStore, signIn, tokenSource, webSignIn, type Store, type Tokens } from "../src/robinhood-auth.ts";
import { sim, SIM_DATE, SIM_OPEN, type Scenario } from "../src/sim.ts";
import { source } from "../src/source.ts";
import type { Provider } from "../src/types.ts";

const DAY = 86_400_000, quiet = () => {};
const memory = (t: Partial<Tokens> | null = {}): Store & { now: () => Tokens | null } => { let x: Tokens | null = t && { clientId: "c", access: "a1", refresh: "r1", expiresAt: Date.now() + 5 * DAY, ...t }; return { load: () => x, save: (n) => { x = n; }, now: () => x }; };
const answer = (id: number, data: any, sse = true) => { const m = JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { data } } }); return new Response(sse ? `event: message\ndata: ${m}\n\n` : m, { headers: { "content-type": sse ? "text/event-stream" : "application/json" } }); };

/** A stand-in for Robinhood's server, shaped like recorded answers. Each hook may take over a request. */
function fake(tools: (name: string, args: any) => any, o: { mcp?: (b: any, h: any) => Response | undefined; token?: (f: URLSearchParams) => Response } = {}) {
  const seen: { name: string; args: any }[] = [], grants: URLSearchParams[] = [];
  const f = (async (u: any, init: any) => {
    const url = String(u); assert.equal(init.redirect, "error");
    if (url.includes("/oauth2/token/")) { grants.push(init.body); return o.token?.(init.body) ?? Response.json({ access_token: `a${grants.length + 1}`, refresh_token: `r${grants.length + 1}`, expires_in: 500_000 }); }
    if (url.includes("/register")) return Response.json({ client_id: "new-client" });
    const b = JSON.parse(init.body), r = o.mcp?.(b, init.headers);
    if (r) return r;
    if (b.method === "initialize") return answer(b.id, {});
    if (b.method !== "tools/call") return new Response("", { status: 202 });
    seen.push({ name: b.params.name, args: b.params.arguments });
    return answer(b.id, await tools(b.params.name, b.params.arguments));
  }) as typeof fetch;
  return { f, seen, grants };
}
const fast = { perSecond: 1e9, sleep: async () => {}, log: quiet };

/** Serves the simulated market through Robinhood's formats. */
function market(p: Provider, clock: () => number) {
  const iso = (t: number) => new Date(t).toISOString(), s6 = (x: number) => x.toFixed(6);
  let chainNow = new Map<string, any>();
  return async (name: string, a: any): Promise<any> => {
    if (name === "get_indexes") return { indexes: [{ id: `i-${a.symbols}`, symbol: a.symbols }] };
    if (name === "get_index_quotes") return { quotes: [{ instrument_id: a.instrument_ids[0], value: a.instrument_ids[0] === "i-VIX" ? "16.00" : "7000.00", venue_timestamp: iso(clock()) }] };
    if (name === "get_equity_historicals") {
      const bars = (await p.bars(a.symbols[0], clock())).flatMap((b) => [0, 1, 2, 3, 4].map((k) => ({ begins_at: iso(b.t + k * 60_000), open_price: s6(k ? b.c : b.o), high_price: s6(k === 1 ? b.h : Math.max(b.o, b.c)), low_price: s6(k === 2 ? b.l : Math.min(b.o, b.c)), close_price: s6(k === 0 ? b.o : b.c), volume: b.v / 5 })))
        .filter((b) => Date.parse(b.begins_at) >= Date.parse(a.start_time) && Date.parse(b.begins_at) <= clock());
      return { not_found: [], results: [{ symbol: a.symbols[0], bars }] };
    }
    if (name === "get_option_chains") return { chains: [{ id: `ch-${a.underlying_symbol}`, symbol: a.underlying_symbol === "SPX" ? "SPXW" : a.underlying_symbol, settle_on_open: false, trade_value_multiplier: "100.0000", expiration_dates: [SIM_DATE] },
      { id: "monthly", symbol: "SPX", settle_on_open: true, trade_value_multiplier: "100.0000", expiration_dates: [SIM_DATE] }] };
    if (name === "get_option_instruments") {
      assert.notEqual(a.chain_id, "monthly");
      const sym = a.chain_id.slice(3), all: any[] = [], base = sym === "SPX" ? 7000 : sym === "SPY" ? 700 : 620, step = sym === "SPX" ? 5 : 1;
      for (let k = Math.round((base * 0.9) / step) * step; k < base * 1.1; k += step) all.push({ id: `${sym}|${a.type}|${k}`, expiration_date: SIM_DATE, type: a.type, strike_price: k.toFixed(4), state: "active", tradability: "tradable" });
      const at = Number(a.cursor ?? 0); return { instruments: all.slice(at, at + 100), next: at + 100 < all.length ? String(at + 100) : null };
    }
    if (name === "get_option_quotes") {
      assert.ok(a.instrument_ids.length <= 20);
      const sym = a.instrument_ids[0].split("|")[0], key = `${sym}${clock()}`;
      if (!chainNow.has(key)) chainNow = new Map([[key, new Map((await p.chain(sym, SIM_DATE, clock())).map((q) => [`${sym}|${q.type}|${q.strike}`, q]))]]);
      return { results: a.instrument_ids.flatMap((id: string) => { const q = chainNow.get(key).get(id); return q ? [{ quote: { instrument_id: id, bid_price: s6(q.bid), ask_price: s6(q.ask), updated_at: iso(q.quoteTime) } }] : []; }) };
    }
    throw new Error(name);
  };
}
test("a full day through Robinhood's formats finds the same trades as the simulator itself", async () => {
  const wide: Config = { ...config, mode: "paper", risk: { ...config.risk, maxLossPerTrade: 1e5, maxDailyLoss: 1e6, maxOpen: 9, maxTradesPerDay: 9 } };
  let trades = 0;
  for (const [kind, seed] of [["up", 4], ["range", 6]] as [Scenario, number][]) {
    let now = SIM_OPEN; const srv = fake(market(sim(kind, seed), () => now)), rh = robinhood({ ...fast, fetch: srv.f, store: memory() });
    const run = async (provider: Provider) => { const st = newDay(SIM_DATE), errors: string[] = []; for (let i = 0; i <= 391; i++) { now = SIM_OPEN + i * 60_000; errors.push(...(await tick({ cfg: wide, provider, brain: noBrain, journal: quiet, notify: async () => {} }, st, now)).errors); } return { ids: st.positions.map((p) => `${p.id} ${p.strategy} ${p.legs.map((l) => l.strike)} ${p.exitReason}`), errors }; };
    const direct = await run(sim(kind, seed)), via = await run(rh);
    assert.deepEqual(via.errors, []); assert.deepEqual(via.ids, direct.ids); trades += via.ids.length;
    assert.equal(srv.seen.filter((x) => x.name === "get_option_chains").length <= 3, true);
  }
  assert.ok(trades > 5);
});
test("only read tools can be called, whatever asks", async () => {
  assert.ok(READ_TOOLS.every((t) => t.startsWith("get_") || t === "review_option_order"));
  const srv = fake(() => ({})), c = connect({ ...fast, fetch: srv.f, store: memory() });
  for (const t of ["place_option_order", "cancel_option_order", "exercise_option", "get_portfolio"]) await assert.rejects(c.call(t as any, {}), /not a read-only/);
  assert.equal(srv.seen.length, 0);
});
test("legs you hold are priced even when the price has run far away", async () => {
  let now = SIM_OPEN + 60 * 60_000; const srv = fake(market(sim("up", 4), () => now)), rh = robinhood({ ...fast, fetch: srv.f, store: memory() });
  const asked = () => srv.seen.filter((x) => x.name === "get_option_quotes").flatMap((x) => x.args.instrument_ids);
  await rh.chain("SPX", SIM_DATE, now); assert.ok(!asked().includes("SPX|put|6500"));
  await rh.chain("SPX", SIM_DATE, now, [6500]); assert.ok(asked().includes("SPX|put|6500"));
});
test("watching asks for few quotes, and goes back to the full load when the price jumps away", async () => {
  const now = SIM_OPEN + 60 * 60_000, srv = fake(market(sim("up", 4), () => now)), rh = robinhood({ ...fast, fetch: srv.f, store: memory() });
  const asks = () => srv.seen.filter((x) => x.name === "get_option_quotes").length;
  const full = new Chain(await rh.chain("SPX", SIM_DATE, now), 300), wide = asks();
  const legs = [{ side: "sell", type: "put", strike: 6980 }, { side: "buy", type: "put", strike: 6970 }] as any;
  const watch = async (last: number) => { const st: any = newDay(SIM_DATE); st.lastSpot.SPX = last;
    st.trades = [{ id: "t", date: SIM_DATE, symbol: "SPX", strategy: "bull put spread", legs, credit: 3, width: 10, contracts: 1, status: "open" }];
    const before = asks(), r = await manage({ cfg: config, provider: rh, brain: noBrain, journal: quiet, notify: async () => {} }, st, now); assert.deepEqual(r.errors, []);
    return { calls: asks() - before, spot: st.lastSpot.SPX, mark: st.trades[0].mark }; };
  const mark = packagePrice(full, legs, "close", config.fills.slippage);
  const light = await watch(full.spot + 3), jumped = await watch(full.spot + 60);
  assert.ok(light.calls <= 2 && wide >= 8, `${light.calls} against ${wide}`); assert.ok(jumped.calls > wide);
  for (const x of [light, jumped]) { assert.equal(x.spot, full.spot); assert.equal(x.mark, mark); }
});
test("a refused token is renewed once, saved, and the session reopened; a second refusal asks you to sign in", async () => {
  const store = memory(), srv = fake(() => ({ ok: 1 }), { mcp: (_b, h) => (h.authorization === "Bearer a1" ? new Response("", { status: 401 }) : undefined) }), c = connect({ ...fast, fetch: srv.f, store });
  const got = await Promise.all([1, 2, 3].map(() => c.call("get_indexes", {}))); assert.equal(got.length, 3);
  assert.equal(srv.grants.length, 1); assert.equal(srv.grants[0].get("refresh_token"), "r1"); assert.equal(store.now()!.refresh, "r2");
  const dead = connect({ ...fast, store: memory(), fetch: fake(() => ({}), { mcp: () => new Response("", { status: 401 }) }).f }); await assert.rejects(dead.call("get_indexes", {}), /npm run login/);
  await assert.rejects(connect({ ...fast, store: memory(null), fetch: srv.f }).call("get_indexes", {}), /npm run login/);
});
test("a forgotten session is reopened, a rate limit waited out once", async () => {
  let inits = 0, calls = 0; const srv = fake(() => ({ ok: 1 }), { mcp: (b) => { if (b.method === "initialize") inits++; if (b.method === "tools/call") { calls++; if (calls === 1) return new Response("", { status: 404 }); if (calls === 2) return new Response("", { status: 429 }); } return undefined; } });
  let slept = 0; const c = connect({ ...fast, sleep: async (ms) => { slept += ms; }, fetch: srv.f, store: memory() });
  assert.deepEqual(await c.call("get_indexes", {}), { ok: 1 }); assert.equal(inits, 2); assert.ok(slept > 4000);
  const always = connect({ ...fast, fetch: fake(() => ({}), { mcp: (b) => (b.method === "tools/call" ? new Response("", { status: 429 }) : undefined) }).f, store: memory() }); await assert.rejects(always.call("get_indexes", {}), /limiting/);
});
test("a renewal that fails keeps a still-good token and warns; an expired one stops", async () => {
  const refuse = { token: () => new Response("", { status: 401 }) }, warned: string[] = [];
  const soon = tokenSource(memory({ expiresAt: Date.now() + 3_600_000 }), fake(() => ({}), refuse).f, (m) => warned.push(m)); assert.equal(await soon.get(), "a1"); assert.equal(await soon.get(), "a1"); assert.equal(warned.length, 1);
  await assert.rejects(tokenSource(memory({ expiresAt: Date.now() - 1 }), fake(() => ({}), refuse).f, quiet).get(), /npm run login/);
});
test("answers: event streams, errors, missing data, unusable quotes, unfinished bars", () => {
  assert.equal(parseRpc("text/event-stream", 'data: {"jsonrpc":"2.0","method":"ping"}\n\ndata: {"id":3,"result":1}\r\n\r\n', 3).result, 1); assert.throws(() => parseRpc("application/json", '{"id":4}', 3));
  assert.throws(() => toolData("t", { result: { isError: true, content: [{ text: "API error 404" }] } }), /404/); assert.throws(() => toolData("t", { result: {} }), /no data/);
  assert.deepEqual(toolData("t", { result: { content: [{ text: '{"data":{"a":1}}' }] } }), { a: 1 });
  const q = (o: object) => ({ quote: { instrument_id: "x", bid_price: "0.000000", ask_price: "0.05", updated_at: "2027-01-05T15:00:00Z", ...o } });
  assert.equal(parseQuotes({ results: [q({})] }).get("x")!.bid, 0); for (const o of [{ bid_price: null }, { ask_price: "" }, { updated_at: null }]) assert.equal(parseQuotes({ results: [q(o)] }).size, 0);
  const m = (i: number) => ({ t: i * 60_000, o: i, h: i + 1, l: i - 1, c: i, v: 1 }), bars = to5([0, 1, 2, 3, 4, 5, 6].map(m)); assert.equal(bars.length, 1); assert.deepEqual(bars[0], { t: 0, o: 0, h: 5, l: -1, c: 4, v: 5 });
});
test("sign-in: only the right answer is accepted, by redirect or by paste, and the file is private", async () => {
  for (const paste of [false, true]) {
    const path = join(mkdtempSync(join(tmpdir(), "zd-")), "t.json"), srv = fake(() => ({}));
    let give!: (s: string) => void, link!: URL, done!: Promise<void>;
    const pasted = new Promise<string>((r) => (give = r)), opened = new Promise<void>((r) => { done = signIn(fileStore(path), (u) => { link = new URL(u); r(); }, pasted, srv.f); });
    await opened; assert.equal(link.origin, "https://robinhood.com"); const back = new URL(link.searchParams.get("redirect_uri")!); assert.equal(back.hostname, "127.0.0.1");
    const wrong = await fetch(`${back}?code=evil&state=nope`); assert.equal(wrong.status, 400);
    const good = `${back}?code=ok&state=${link.searchParams.get("state")}`; if (paste) give(good); else assert.equal((await fetch(good)).status, 200);
    await done; assert.equal(srv.grants[0].get("code"), "ok"); assert.ok(srv.grants[0].get("code_verifier")); assert.equal(fileStore(path).load()!.clientId, "new-client"); assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});
test("the price source is Robinhood unless Tradier is asked for", () => {
  assert.ok(source({}).expiresAt); assert.throws(() => source({ DATA_SOURCE: "tradier" }), /TRADIER_TOKEN/); assert.throws(() => source({ DATA_SOURCE: "x" })); assert.equal(source({ DATA_SOURCE: "tradier", TRADIER_TOKEN: "t" }).expiresAt, undefined);
});
test("no prices at the open is said out loud", async () => {
  const notes: string[] = []; await tick({ cfg: config, brain: noBrain, journal: quiet, provider: { ...sim("up"), ready: async () => { throw new Error("Not signed in"); } }, notify: async (t) => { notes.push(t); } }, newDay(SIM_DATE), SIM_OPEN);
  assert.ok(notes.includes("No live prices today yet"));
});
test("dashboard sign-in: link out, address back; a wrong address or a late one fails", async () => {
  const store = memory(null), w = webSignIn(store, fake(() => ({})).f); await assert.rejects(w.finish("x"), /expired/);
  let u = new URL(await w.start()); assert.equal(u.origin, "https://robinhood.com"); await assert.rejects(w.finish("not an address"), /full address/); assert.equal(store.now(), null);
  u = new URL(await w.start()); await w.finish(`  ${u.searchParams.get("redirect_uri")}?code=ok&state=${u.searchParams.get("state")} `); assert.equal(store.now()!.clientId, "new-client"); await assert.rejects(w.finish("x"), /expired/);
});
