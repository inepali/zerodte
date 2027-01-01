// The dashboard. It reads the bot's state, records what you did by hand, and can pass on one kind of order: closing a trade you hold.
import { savedDays } from "./days.ts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { clock, et, events, session } from "./calendar.ts";
import type { Closer } from "./closer.ts";
import type { Config } from "./config.ts";
import { floorPrice, lockPrice, stopPrice, targetPrice } from "./exits.ts";
import type { Record_ } from "./history.ts";
import { csv, logRows } from "./log.ts";
import { exposure } from "./risk.ts";
import type { Scan } from "./scan.ts";
import { team } from "./team.ts";
import { deleteTrade, editTrade, hold, InputError, pass, recordClose, recordFill, removeTrade, reopen, restoreTrade, type Ctx } from "./trades.ts";
import { isFrame, symbolOf } from "./candles.ts";
import type { Bar, DayState, Journal, Trade } from "./types.ts";

export interface Live { lastMonitor: number; lastSeek: number; errors: string[]; simulated?: boolean }
export interface ServerDeps { cfg: Config; state: () => DayState; save: () => void; now: () => number; live: Live; journal: Journal; history: () => Record_; closed?: () => Trade[]; scan?: () => Promise<Scan>; closer?: Closer; autoRecord?: boolean; perplexity?: boolean; candles?: (symbol: string, tf: string, now: number) => Promise<Bar[]>; signIn?: { start(): Promise<string>; finish(address: unknown): Promise<void> }; signedIn?: () => boolean; trustProxy?: boolean; password?: string }

const actions: Record<string, (c: Ctx, b: any) => unknown> = {
  "/api/fill": (c, b) => ({ warnings: recordFill(c, b).warnings }), "/api/close": recordClose, "/api/reopen": reopen,
  "/api/remove": removeTrade, "/api/pass": pass, "/api/hold": hold,
};

export function snapshot(d: ServerDeps) {
  const { cfg } = d, st = d.state(), now = d.now(), { date, minute } = et(now), ses = session(date);
  const prices = (p: any) => ({ ...p, target: targetPrice(cfg, p), stop: stopPrice(cfg, p), lockAt: lockPrice(cfg, p), floor: floorPrice(cfg, p), spot: st.lastSpot[p.symbol] ?? null });
  const today = st.trades.filter((t) => t.date === st.date), x = exposure(st);
  return {
    now, date, clock: clock(minute), simulated: !!d.live.simulated, canClose: !!d.closer, autoRecord: !!d.autoRecord, signedIn: d.signedIn?.() ?? true, mode: cfg.mode,
    market: !ses ? "closed today" : minute < ses.open ? "opens 9:30" : minute < ses.close ? "open" : "closed",
    outBy: ses ? clock(ses.close - cfg.exit.minutesBeforeClose) : null,
    // A frozen loop must be visible: nothing else would tell you the exits have stopped.
    monitorAgeSec: d.live.lastMonitor ? Math.round((now - d.live.lastMonitor) / 1000) : null, errors: d.live.errors,
    events: events(date).map((e) => `${e.name} ${clock(e.minute)}`), vix: st.vix ?? null, news: st.news ?? null, plan: st.plan ?? null, debrief: st.debrief ?? null,
    limits: { perTrade: cfg.risk.maxLossPerTrade, daily: cfg.risk.maxDailyLoss, trades: cfg.risk.maxTradesPerDay, used: Math.max(0, -x.realized) + x.atRisk, count: x.count },
    pnl: { closed: today.reduce((s, t) => s + (t.status === "closed" ? t.pnl! : 0), 0), open: today.reduce((s, t) => s + (t.status === "open" ? t.pnl ?? 0 : 0), 0) },
    trades: st.trades.map(prices), ideas: st.positions.map(prices), team: team(!!d.perplexity), handoffs: st.handoffs,
  };
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
async function body(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const c of req) { s += c; if (s.length > 10_000) throw new InputError("Too much data."); }
  return s;
}

export function dashboard(d: ServerDeps): Server {
  const page = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8"), logPage = readFileSync(new URL("./log.html", import.meta.url), "utf8"), chartPage = readFileSync(new URL("./chart.html", import.meta.url), "utf8"), sessions = new Set<string>();
  // Counted per visitor, so someone guessing can't lock you out.
  const tries = new Map<string, { misses: number; until: number }>();
  const deleted = new Map<string, ReturnType<typeof deleteTrade>>(); // for Undo, until the bot restarts
  const visitor = (req: IncomingMessage) => (d.trustProxy && String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim()) || req.socket.remoteAddress || "";
  const send = (res: ServerResponse, code: number, type: string, text: string, extra: Record<string, string> = {}) => {
    res.writeHead(code, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", ...extra });
    res.end(text);
  };
  const json = (res: ServerResponse, code: number, x: object) => send(res, code, "application/json", JSON.stringify(x));

  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://x").pathname, host = req.headers.host ?? "";
      if (req.method === "GET" && path === "/healthz") { const age = d.now() - d.live.lastMonitor, ok = age < 120_000; return json(res, ok ? 200 : 503, { ok }); }
      // Without a password only this machine may ask. Checking the name stops other websites from reaching it through DNS tricks.
      if (!d.password && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return json(res, 403, { error: "Open this at localhost, or set DASHBOARD_PASSWORD." });
      if (req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== host) return json(res, 403, { error: "Wrong origin." });
      }
      if (d.password) {
        if (req.method === "POST" && path === "/login") {
          const who = visitor(req), t = tries.get(who) ?? { misses: 0, until: 0 };
          if (tries.size > 10_000) tries.clear();
          if (Date.now() < t.until) return json(res, 429, { error: "Too many tries. Wait a minute." });
          const given = String(JSON.parse(await body(req))?.password ?? "");
          if (!same(given, d.password)) { if (++t.misses >= 5) { t.misses = 0; t.until = Date.now() + 60_000; } tries.set(who, t); return json(res, 401, { error: "Wrong password." }); }
          tries.delete(who);
          const id = randomBytes(32).toString("hex"); sessions.add(id);
          const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
          return send(res, 200, "application/json", "{}", { "set-cookie": `zd=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}` });
        }
        const id = /(?:^|;\s*)zd=([0-9a-f]{64})/.exec(req.headers.cookie ?? "")?.[1];
        if ((!id || !sessions.has(id)) && (path === "/log" || path === "/chart")) return send(res, 302, "text/plain", "", { location: "/" });
        if ((!id || !sessions.has(id)) && path !== "/") return json(res, 401, { error: "Sign in first." });
      }
      if (req.method === "GET" && path === "/") return send(res, 200, "text/html", page);
      if (req.method === "GET" && path === "/log") return send(res, 200, "text/html", logPage);
      if (req.method === "GET" && (path === "/api/log" || path === "/api/log.csv")) {
        const rows = logRows(d.closed?.() ?? [], d.state().trades), today = et(d.now()).date;
        return path === "/api/log" ? json(res, 200, { today, rows, record: d.history(), savedDays: savedDays().length }) : send(res, 200, "text/csv", csv(rows), { "content-disposition": `attachment; filename="zerodte-trades-${today}.csv"` });
      }
      if (req.method === "GET" && path === "/chart") return send(res, 200, "text/html", chartPage);
      if (req.method === "GET" && path === "/api/bars") {
        const ask = new URL(req.url!, "http://x").searchParams, symbol = symbolOf(ask.get("s")), tf = ask.get("tf"), now = d.now(), { date, minute } = et(now), ses = session(date);
        if (!isFrame(tf)) throw new InputError("Pick one of the timeframes.");
        if (!d.candles) throw new InputError("This price source has no chart.");
        try {
          const bars = await d.candles(symbol, tf, now);
          const levels = d.state().trades.filter((t) => t.status === "open" && t.symbol === symbol).flatMap((t) => t.legs.map((l) => ({ price: l.strike, sold: l.side === "sell", label: `${l.side === "sell" ? "Sold" : "Bought"} ${l.strike} ${l.type}` })));
          return json(res, 200, { symbol, tf, open: !!ses && minute >= ses.open && minute < ses.close, levels, bars: bars.map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]) });
        } catch (e) { if (e instanceof InputError) throw e; console.error("chart:", e); return json(res, 502, { error: `Couldn't load prices: ${(e instanceof Error ? e.message : String(e)).slice(0, 150)}` }); }
      }
      if (req.method === "GET" && path === "/api/state") return json(res, 200, snapshot(d));
      if (req.method === "POST" && path === "/api/scan" && d.scan) {
        try { return json(res, 200, await d.scan()); }
        catch (e) { console.error("check now:", e); return json(res, 502, { error: `Couldn't check: ${e instanceof Error ? e.message : e}` }); }
      }
      if (req.method === "POST" && path.startsWith("/api/robinhood/") && d.signIn) {
        if (!String(req.headers["content-type"]).startsWith("application/json")) return json(res, 415, { error: "Send JSON." });
        const b = JSON.parse(await body(req));
        try {
          if (path === "/api/robinhood/start") return json(res, 200, { url: await d.signIn.start() });
          if (path === "/api/robinhood/finish") { await d.signIn.finish(b?.address); return json(res, 200, { ok: true }); }
        } catch (e) { return json(res, 502, { error: e instanceof Error ? e.message : "Sign-in failed." }); }
      }
      if (req.method === "POST" && path.startsWith("/api/order/") && d.closer) {
        if (!String(req.headers["content-type"]).startsWith("application/json")) return json(res, 415, { error: "Send JSON." });
        const b = JSON.parse(await body(req)), c = d.closer;
        try {
          if (path === "/api/order/preview") return json(res, 200, await c.preview(b?.id));
          if (path === "/api/order/send") { await c.send(b?.id, b?.nonce); return json(res, 200, { ok: true }); }
          if (path === "/api/order/cancel") { await c.cancel(b?.id); return json(res, 200, { ok: true }); }
        } catch (e) { if (e instanceof InputError) throw e; console.error("order:", e); return json(res, 502, { error: `Robinhood didn't answer properly (${(e instanceof Error ? e.message : String(e)).slice(0, 150)}). Close it in Robinhood if it's urgent.` }); }
      }
      if (req.method === "POST" && path.startsWith("/api/log/")) {
        if (!String(req.headers["content-type"]).startsWith("application/json")) return json(res, 415, { error: "Send JSON." });
        const b = JSON.parse(await body(req)), c: Ctx = { cfg: d.cfg, st: d.state(), now: d.now(), journal: d.journal }, closed = d.closed?.() ?? [];
        if (path === "/api/log/edit") editTrade(c, b, closed);
        else if (path === "/api/log/delete") { const was = deleteTrade(c, b, closed); deleted.set(was.trade.id, was); }
        else if (path === "/api/log/restore") { const was = deleted.get(b?.id); if (!was) throw new InputError("That can't be undone any more."); restoreTrade(c, was); deleted.delete(b.id); }
        else return json(res, 404, { error: "Not found." });
        d.save();
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && actions[path]) {
        if (!String(req.headers["content-type"]).startsWith("application/json")) return json(res, 415, { error: "Send JSON." });
        const b = JSON.parse(await body(req));
        const out = actions[path]({ cfg: d.cfg, st: d.state(), now: d.now(), journal: d.journal }, b);
        d.save();
        return json(res, 200, { ok: true, ...(out && typeof out === "object" && "warnings" in out ? out : {}) });
      }
      json(res, 404, { error: "Not found." });
    } catch (e) {
      if (e instanceof InputError || e instanceof SyntaxError) return json(res, 400, { error: e instanceof InputError ? e.message : "That wasn't readable." });
      console.error("dashboard:", e); if (!res.headersSent) json(res, 500, { error: "Something went wrong. Check the bot's log." });
    }
  });
}

/** Refuses to be reachable from other machines without a password. */
export function listen(d: ServerDeps, host = "127.0.0.1", port = 8787): Promise<Server> {
  const local = ["127.0.0.1", "localhost", "::1"].includes(host);
  if (!local && (d.password?.length ?? 0) < 12) throw new Error("Set DASHBOARD_PASSWORD (12+ characters) before opening the dashboard to other machines.");
  return new Promise((ok, no) => { const s = dashboard(d); s.once("error", no); s.listen(port, host, () => ok(s)); });
}
