import { closer } from "./closer.ts";
import { claudeBrain, noBrain } from "./brain.ts";
import { withPerplexity } from "./perplexity.ts";
import type { Broker } from "./broker.ts";
import { et, session } from "./calendar.ts";
import { config } from "./config.ts";
import { manage, seek } from "./engine.ts";
import { fromBars } from "./candles.ts";
import { saveDays, type Read } from "./days.ts";
import { apply, rounds } from "./fills.ts";
import { closed, db, history, journal, loadState, nightly, ntfy, saveState } from "./io.ts";
import { listen, type Live } from "./server.ts";
import { scan, scanner } from "./scan.ts";
import { fileStore, webSignIn } from "./robinhood-auth.ts";
import { source } from "./source.ts";
import type { Provider } from "./types.ts";

const { ANTHROPIC_API_KEY, PERPLEXITY_API_KEY, NTFY_TOPIC, HOST, PORT, DASHBOARD_PASSWORD, DASHBOARD_URL, HEARTBEAT_URL, TRUST_PROXY } = process.env;
if (!NTFY_TOPIC) console.warn("NTFY_TOPIC is not set: alerts will only print here, so you could miss an exit.");
if (!ANTHROPIC_API_KEY) console.warn(PERPLEXITY_API_KEY ? "ANTHROPIC_API_KEY is not set: Perplexity checks the news, but there is no plan, trade review or debrief." : "ANTHROPIC_API_KEY is not set: running rules only, no news check, plan or debrief.");
const claude = ANTHROPIC_API_KEY ? claudeBrain(config, ANTHROPIC_API_KEY) : noBrain;

const notify = ntfy(NTFY_TOPIC, DASHBOARD_URL || undefined);
let warnedAt = 0, provider: Provider;
// A sign-in that can't renew itself still works for up to a day, so there is time to fix it.
const warn = (m: string) => { if (Date.now() - warnedAt > 12 * 3_600_000) { warnedAt = Date.now(); void notify("Sign in to Robinhood again soon", `${m}\nUse the button on the dashboard, or run: npm run login. The bot keeps running.`, 4); } };
try { provider = source(process.env, warn); }
catch (e) { console.error(`${e instanceof Error ? e.message : e}\nOr run \`npm run try\` for a simulated day.`); process.exit(1); }
const live: Live = { lastMonitor: 0, lastSeek: 0, errors: [] };
const signedIn = () => !provider.expiresAt || ((provider.expiresAt() ?? 0) > Date.now() && !live.errors.some((e) => e.includes("npm run login")));
if (!signedIn()) console.warn("Not signed in to Robinhood yet. Open the dashboard and use Connect Robinhood.");
const deps = { cfg: config, provider, brain: PERPLEXITY_API_KEY ? withPerplexity(claude, config, PERPLEXITY_API_KEY) : claude, notify, journal, history };
let state = loadState(et(Date.now()).date);
const errs: Record<string, string[]> = {};

const broker = (provider as { broker?: Broker }).broker;
const closing = config.closeButton && broker ? closer(broker, () => ({ cfg: config, st: state, now: Date.now(), journal }), () => saveState(state), notify) : undefined;
await listen({ candles: provider.candles ?? fromBars(provider.bars, config.symbols.map((s) => s.symbol)), perplexity: !!PERPLEXITY_API_KEY, closer: closing, autoRecord: config.autoRecord && !!broker?.placed, signedIn, signIn: provider.expiresAt ? webSignIn(fileStore()) : undefined, trustProxy: TRUST_PROXY === "1", cfg: config, state: () => state, save: () => saveState(state), now: Date.now, live, journal, history, closed, scan: scanner(() => scan(config, provider, state, Date.now())), password: DASHBOARD_PASSWORD || undefined }, HOST || undefined, Number(PORT) || undefined);
console.log(`Dashboard: ${DASHBOARD_URL || `http://localhost:${Number(PORT) || 8787}`}`);

/** Two loops, so waiting on Claude for a new idea never delays an exit call. */
async function loop(name: string, seconds: number, pass: (now: number) => Promise<{ errors: string[] }>, done: (now: number) => void) {
  let failures = 0, limited = false;
  const enough = Math.max(5, Math.ceil(75 / seconds)); // over a minute of failures, however often it runs
  for (;;) {
    const started = Date.now();
    try {
      const { date } = et(started);
      if (date !== state.date) state = loadState(date);
      session(date); // throws once the calendar runs out
      const { errors } = await pass(started);
      saveState(state);
      errs[name] = errors; errors.forEach((e) => console.error(e));
      limited = errors.some((e) => e.includes("limiting requests"));
      failures = errors.length ? failures + 1 : 0;
      done(Date.now());
    } catch (e) { console.error(e); errs[name] = [String(e)]; failures++; }
    live.errors = [...new Set(Object.values(errs).flat())];
    // Silence must never look like "no setups".
    if (failures === enough) await notify("zerodte is having trouble", "Every check for over a minute has had errors. Manage any open trade yourself until this clears.", 5);
    await new Promise((r) => setTimeout(r, Math.max(1000, (limited ? Math.max(15, seconds) : seconds) * 1000 - (Date.now() - started))));
  }
}
let beat = 0;
loop("monitor", config.monitorSeconds, (now) => manage(deps, state, now), (now) => {
  live.lastMonitor = now;
  try { nightly(now); } catch (e) { console.error(`backup: ${e}`); }
  // If this process dies it can't tell you. An outside service that expects this ping can.
  if (HEARTBEAT_URL && now - beat > 60_000) { beat = now; fetch(HEARTBEAT_URL, { signal: AbortSignal.timeout(8_000) }).catch((e) => console.error(`heartbeat: ${e}`)); }
});
loop("seek", config.loopSeconds, (now) => seek(deps, state, now), (now) => { live.lastSeek = now; });
// What you did in Robinhood, picked up from its own order records.
if (config.autoRecord && config.mode === "manual" && broker?.placed) void (async () => {
  const roots = Object.fromEntries(config.symbols.map((s) => [s.symbol, s.root])); let bad = 0;
  for (;;) {
    try {
      const { date, minute } = et(Date.now()), ses = session(date);
      if (ses && minute >= ses.open && minute < ses.close + 20 && signedIn()) {
        const found = rounds(await broker.placed!(date), date, roots), now = Date.now();
        if (state.date === date) { const news = apply({ cfg: config, st: state, now, journal }, found); saveState(state); if (news.length) await notify("Recorded from Robinhood", news.join("\n"), 3); }
      }
      bad = 0; errs.fills = [];
    } catch (e) { console.error(`fills: ${e instanceof Error ? e.message : e}`); if (++bad >= 4) errs.fills = ["Can't read your Robinhood orders, so record fills yourself for now"]; }
    await new Promise((r) => setTimeout(r, config.fillSeconds * 1000));
  }
})();
// Robinhood drops a day after about one more trading day, so a missed one is also fetched while the market is open, but never while you hold a trade.
const read = (provider as { read?: Read }).read;
if (config.saveDays && read) void (async () => {
  for (;;) {
    try { const { date, minute } = et(Date.now()), ses = session(date); if (signedIn() && (!ses || minute < ses.open || minute >= ses.close + 20 || !state.trades.some((t) => t.status === "open"))) (await saveDays(read, Date.now())).forEach((l) => console.log(`prices ${l}`)); }
    catch (e) { console.error(`saving prices: ${e instanceof Error ? e.message : e}. It will try again.`); }
    await new Promise((r) => setTimeout(r, 20 * 60_000));
  }
})();
// A sent close is followed closely, on its own, until Robinhood says how it ended.
if (closing) void (async () => { for (;;) { if (closing.busy()) await closing.follow(); await new Promise((r) => setTimeout(r, 2000)); } })();
// If the watching loop ever hangs, stop: Docker starts it again and the day's state is on disk.
const born = Date.now();
setInterval(() => { if (Date.now() - Math.max(live.lastMonitor, born) > 5 * 60_000) { console.error("The monitor has been stuck for 5 minutes. Restarting."); process.exit(1); } }, 30_000).unref();
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { try { saveState(state); db().close(); } finally { process.exit(0); } });
