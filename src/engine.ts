import { clock, et, events, session } from "./calendar.ts";
import type { Config, SymbolCfg } from "./config.ts";
import { exitSignal, floorPrice, kept, lockPrice, stopPrice, styles, targetPrice } from "./exits.ts";
import { Chain } from "./pricing.ts";
import { completed, confirmed } from "./regime.ts";
import { entryBlock, lossBlock } from "./risk.ts";
import { kind, packagePrice, pick } from "./strategy.ts";
import { say, usd } from "./team.ts";
import { feePerLeg, profit } from "./trades.ts";
import type { Bar, Brain, DayState, Journal, Notify, Position, Proposal, Provider, Trade } from "./types.ts";

export const newDay = (date: string): DayState => ({ date, positions: [], lastBar: {}, lastSpot: {}, cooldownUntil: {}, greeted: false,
  trades: [], handoffs: [], skips: {}, lastRegime: {} });

export const legText = (p: Pick<Proposal, "legs">) => p.legs.map((l) => `${l.side.toUpperCase()} ${l.strike} ${l.type}${Number.isFinite(l.delta) ? ` (${Math.abs(l.delta).toFixed(2)}Δ)` : ""}`).join("\n");
const MIN = 60_000, share = (t: Trade, cost: number) => `${Math.round(kept(t, cost) * 100) || 0}%`;

export interface Deps { cfg: Config; provider: Provider; brain: Brain; notify: Notify; journal: Journal; history?: () => object }
type Result = { errors: string[] };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function loadChain(d: Deps, st: DayState, s: SymbolCfg, date: string, now: number, minutesLeft: number, strikes: number[] = [], near?: number): Promise<Chain> {
  const quotes = (await d.provider.chain(s.symbol, date, now, strikes, near)).filter((q) => q.root === s.root);
  if (!quotes.length) throw new Error("no same-day options returned");
  const chain = new Chain(quotes, minutesLeft), newest = chain.newestQuote();
  if (newest !== null && now - newest > d.cfg.data.maxQuoteAgeMin * MIN) throw new Error("option quotes are stale or delayed");
  st.lastSpot[s.symbol] = chain.spot;
  return chain;
}

/** For watching: a few strikes around the last price seen, so checking often stays light. Goes back to the full load if the price has moved out of them. */
async function watchChain(d: Deps, st: DayState, s: SymbolCfg, date: string, now: number, minutesLeft: number, strikes: number[]): Promise<Chain> {
  const near = st.lastSpot[s.symbol];
  if (near) {
    let chain: Chain | null = null;
    try { chain = await loadChain(d, st, s, date, now, minutesLeft, strikes, near); }
    catch (e) { if (!/too thin/.test(message(e))) throw e; }
    if (chain) {
      const { spot } = chain, paired = chain.strikes.filter((k) => chain!.get("call", k) && chain!.get("put", k) && Math.abs(k / near - 1) < 0.01);
      if (paired.filter((k) => k < spot).length >= 2 && paired.filter((k) => k > spot).length >= 2) return chain;
    }
  }
  return loadChain(d, st, s, date, now, minutesLeft, strikes);
}

const net = (d: Deps, p: Position, cost: number) => (p.credit - cost) * 100 * p.contracts - p.legs.length * 2 * feePerLeg(d.cfg, p.symbol) * p.contracts;
const testing = (p: Position) => Object.values(p.tests ?? {}).some((t) => !t.reason);
function closeTest(d: Deps, p: Position, style: string, cost: number, reason: string, now: number) {
  const t = p.tests![style]; t.reason = reason; t.pnl = net(d, p, cost);
  d.journal("style", { id: p.id, style, strategy: p.strategy, early: !!p.early, pnl: t.pnl, reason }, now);
}
function closePaper(d: Deps, p: Position, cost: number, reason: string, now: number) {
  p.status = "closed"; p.closedAt = now; p.exitReason = reason; p.mark = cost;
  p.pnl = net(d, p, cost);
  if (p.ticket?.state === "live") p.ticket.state = "expired";
  d.journal("exit", p, now);
}

// ---- Position Monitor: runs often, never waits for a model ----

export async function manage(d: Deps, st: DayState, now: number): Promise<Result> {
  const { cfg } = d, { date, minute } = et(now), ses = session(date), errors: string[] = [];
  if (!ses || date !== st.date || minute < ses.open) return { errors };
  if (minute >= ses.close) { await afterClose(d, st, now); return { errors }; }
  const evs = events(date);

  for (const s of cfg.symbols) {
    const idea = st.positions.find((p) => p.symbol === s.symbol && p.status === "open");
    const held = () => st.trades.filter((t) => t.date === date && t.symbol === s.symbol && t.status === "open");
    const tests = st.positions.filter((p) => p.symbol === s.symbol && testing(p));
    if (!idea && !held().length && !tests.length) continue;
    const strikes = [...held(), ...(idea ? [idea] : []), ...tests].flatMap((p) => p.legs.map((l) => l.strike));
    let chain: Chain;
    try { chain = await watchChain(d, st, s, date, now, ses.close - minute, strikes); }
    catch (e) {
      errors.push(`${s.symbol}: ${message(e)}`);
      for (const t of held()) await blind(d, st, t, message(e), now);
      continue;
    }
    // Your real trades come first.
    for (const t of held()) {
      const cost = packagePrice(chain, t.legs, "close", cfg.fills.slippage);
      if (cost === null) { errors.push(`${s.symbol}: cannot price your trade`); await blind(d, st, t, "a leg has no usable quote", now); continue; }
      const wasBlind = !!t.blindAlertAt;
      delete t.blindSince; delete t.blindAlertAt;
      t.mark = cost; t.markedAt = now; t.pnl = profit(cfg, t, cost);
      if (wasBlind) await d.notify(`${t.symbol} prices are back`, `Watching your ${t.strategy} again. Now ${cost.toFixed(2)} to close.`, 4);
      t.peak = Math.max(t.peak ?? -99, kept(t, cost));
      const sig = exitSignal(cfg, t, cost, chain.spot, minute, ses.close, evs, t.peak);
      if (!sig && !t.exit && cfg.exit.lock.on && !t.lockedAt && t.peak >= cfg.exit.takeProfitPct) {
        t.lockedAt = now;
        d.journal("lock", { id: t.id, cost }, now);
        say(st, now, "monitor", "you", `${t.symbol} ${t.strategy} reached ${Math.round(cfg.exit.takeProfitPct * 100)}% of its credit. Letting it run, with a floor at ${floorPrice(cfg, t).toFixed(2)}.`);
        await d.notify(`PROFIT LOCK: ${t.symbol} ${t.strategy}`, `About ${usd(t.pnl)} (${share(t, cost)}) now. Close at ${cost.toFixed(2)} to take it, or let it run.\nIf you wait, you'll get a close call when the price climbs back to ${floorPrice(cfg, t).toFixed(2)}, falls to ${targetPrice(cfg, t).toFixed(2)}, or it's time to be out. A fast move can still skip past the floor.`, 4);
      }
      if (sig && (!t.exit || sig.rank > t.exit.rank)) {
        t.exit = { ...sig, at: now, alertedAt: now };
        d.journal("exit_call", { id: t.id, ...sig, cost }, now);
        say(st, now, "monitor", "you", `Close ${t.symbol} ${t.strategy}: ${sig.reason}. About ${cost.toFixed(2)} now.`);
        await exitAlert(d, t, cost, false);
      } else if (t.exit && !t.exit.held && now - t.exit.alertedAt >= cfg.alerts.remindMin * MIN) {
        t.exit.alertedAt = now;
        await exitAlert(d, t, cost, true, !sig);
      }
    }
    for (const p of tests) {
      const c = packagePrice(chain, p.legs, "close", cfg.fills.slippage);
      if (c !== null) for (const [name, t] of Object.entries(p.tests!)) if (!t.reason) {
        t.peak = Math.max(t.peak, kept(p, c));
        const x = exitSignal(cfg, p, c, chain.spot, minute, ses.close, evs, t.peak, styles[name]);
        if (x) closeTest(d, p, name, c, x.reason, now);
      }
    }
    if (idea?.status !== "open") continue;
    const cost = packagePrice(chain, idea.legs, "close", cfg.fills.slippage);
    if (cost === null) { errors.push(`${s.symbol}: cannot price the open idea`); continue; }
    idea.mark = cost;
    idea.peak = Math.max(idea.peak ?? -99, kept(idea, cost));
    const sig = exitSignal(cfg, idea, cost, chain.spot, minute, ses.close, evs, idea.peak);
    if (sig) {
      closePaper(d, idea, cost, sig.reason, now);
      if (cfg.mode === "paper") await d.notify(`CLOSE ${s.symbol} ${idea.strategy}: ${sig.reason}`,
        `Buy back near ${cost.toFixed(2)} (opened at ${idea.credit.toFixed(2)}).\nPaper result: ${usd(idea.pnl!)} on ${idea.contracts} contract(s), fees included.`, 5);
    } else if (idea.ticket?.state === "live") {
      idea.ticket.nowCredit = packagePrice(chain, idea.legs, "open", cfg.fills.slippage) ?? undefined;
      if (now >= idea.ticket.until) { idea.ticket.state = "expired"; say(st, now, "monitor", "desk", `The ${idea.symbol} ticket expired. Don't chase it.`); }
    }
  }
  return { errors };
}

async function exitAlert(d: Deps, t: Trade, cost: number, again: boolean, passed = false) {
  await d.notify(`${again ? "STILL OPEN" : "CLOSE NOW"}: ${t.symbol} ${t.strategy}, ${t.exit!.reason}`, [
    `Buy back ${t.contracts} at about ${cost.toFixed(2)} (you opened at ${t.credit.toFixed(2)}). Result about ${usd(t.pnl!)} (${share(t, cost)} of the credit), after fees.`,
    passed ? "The price has moved back since the call, so check before you act." : "",
    "Cancel any resting close order first, then record your fill in the dashboard.",
  ].filter(Boolean).join("\n"), 5);
}

async function blind(d: Deps, st: DayState, t: Trade, why: string, now: number) {
  t.blindSince ??= now;
  if (now - t.blindSince < d.cfg.alerts.blindMin * MIN || now - (t.blindAlertAt ?? 0) < d.cfg.alerts.blindRemindMin * MIN) return;
  t.blindAlertAt = now;
  say(st, now, "monitor", "you", `Can't see prices for your ${t.symbol} trade: ${why}.`);
  await d.notify(`Can't see your ${t.symbol} trade`, `${why}. No exit calls until this clears, so watch it in Robinhood yourself. Your stop is ${stopPrice(d.cfg, t).toFixed(2)}.`, 5);
}

async function afterClose(d: Deps, st: DayState, now: number) {
  for (const p of st.positions.filter((x) => x.status === "open" || testing(x))) {
    const spot = st.lastSpot[p.symbol] ?? p.spot;
    const value = p.legs.reduce((s, l) => s + (l.side === "sell" ? 1 : -1) * Math.max(0, l.type === "call" ? spot - l.strike : l.strike - spot), 0);
    for (const [name, t] of Object.entries(p.tests ?? {})) if (!t.reason) closeTest(d, p, name, value, "expired", now);
    if (p.status !== "open") continue;
    closePaper(d, p, value, "expired (estimated from last seen price)", now);
    if (d.cfg.mode === "paper") await d.notify(`${p.symbol} idea expired`, `Estimated ${usd(p.pnl!)}. The bot had no quote for a timed exit, so check your broker.`, 4);
  }
  for (const t of st.trades.filter((x) => x.status === "open" && !x.askedForResult)) {
    t.askedForResult = true;
    say(st, now, "monitor", "you", `The market is closed and your ${t.symbol} trade has no result yet.`);
    await d.notify(`Record your ${t.symbol} result`, `The market is closed and your ${t.strategy} is still marked open. Check Robinhood${t.symbol === "SPX" ? "" : ", including whether you were assigned shares"}, then enter what you paid to close, or 0 if it expired worthless.`, 5);
  }
}

// ---- The rest of the team: plan, find, check, debrief. May wait on Claude ----

export async function seek(d: Deps, st: DayState, now: number): Promise<Result> {
  const { cfg } = d, { date, minute } = et(now), ses = session(date), errors: string[] = [];
  if (!ses || date !== st.date || minute < ses.open) return { errors };
  const evs = events(date);
  if (minute >= ses.close) { await debrief(d, st, now, minute - ses.close); return { errors }; }
  if (!st.greeted) {
    st.greeted = true;
    const ev = evs.length ? evs.map((e) => `${e.name} ${clock(e.minute)}`).join(", ") : "none on the calendar";
    await d.notify("zerodte is watching", `${cfg.symbols.map((s) => s.symbol).join(", ")} until ${clock(ses.close)} ET. Big events: ${ev}.`, 2);
    try { await d.provider.ready?.(); }
    catch (e) { errors.push(message(e)); await d.notify("No live prices today yet", `${message(e)}\nUntil this is fixed there are no tickets and no exit calls.`, 5); }
  }

  const latest = Math.min(cfg.entry.latest, ses.close - cfg.entry.minMinutesBeforeClose);
  if (minute < cfg.plan.at || minute > latest) return { errors };
  const vix = await d.provider.vix(now).catch(() => null);
  st.vix = vix;
  if (!(await planDay(d, st, now, evs, errors))) return { errors };
  const plan = st.plan!;

  for (const s of cfg.symbols) {
    try {
      if (entryBlock(cfg, st, s.symbol, minute, ses.close, evs, now)) continue;
      const bars = completed(await d.provider.bars(s.signal, now), now), lastBar = bars.at(-1)?.t ?? 0;
      if (!lastBar || now - (lastBar + 300_000) > cfg.data.maxBarAgeMin * MIN) throw new Error("price bars are stale");
      if (st.lastBar[s.symbol] === lastBar) continue; // already judged this bar
      const chain = await loadChain(d, st, s, date, now, ses.close - minute);

      const r = confirmed(bars, date, cfg.entry.early.on);
      st.lastBar[s.symbol] = lastBar;
      const regime = r?.regime ?? "unclear";
      if (r && st.lastRegime[s.symbol] !== regime) {
        st.lastRegime[s.symbol] = regime;
        say(st, now, "analyst", "strategist", `${s.symbol}: ${regime === "unclear" ? "no clear read" : regime === "range" ? "range day" : `trend ${regime}`} (${r.reasons.join(", ")}).`);
      }
      if (!r || regime === "unclear") continue;
      const skip = (why: string, from: "strategist" | "risk" | "news" = "risk") => {
        const key = `${s.symbol}: ${why.replace(/[\d.,]+/g, "#").slice(0, 60)}`;
        if (!st.skips[key]) say(st, now, from, "desk", `No ${s.symbol} trade: ${why.replace(/\.$/, "")}.`);
        st.skips[key] = (st.skips[key] ?? 0) + 1;
        d.journal("skip", { symbol: s.symbol, regime, why }, now);
      };
      if (vix !== null && vix > cfg.entry.maxVix) { skip(`VIX ${vix} over limit`); continue; }
      const res = pick(cfg, s, r, chain, minute);
      if ("no" in res) { skip(res.no); continue; }
      const p = res.ok;
      if (!plan.allowed[kind[p.strategy]]) { skip(`today's plan rules out the ${p.strategy}`, "strategist"); continue; }
      const loss = lossBlock(cfg, st, p);
      if (loss) { skip(loss); continue; }

      const news = await d.brain.news(now);
      st.news = news;
      if (news.status === "failed") { skip("news check failed", "news"); continue; }
      if (news.status === "ok" && news.risk === "high") { skip(`high news risk: ${news.summary}`, "news"); st.cooldownUntil[s.symbol] = now + cfg.entry.vetoCooldownMin * MIN; continue; }
      const review = await d.brain.review({ time: clock(minute), date, vix, events: evs, plan, news, signal: s.signal, read: r, proposal: p });
      if (review.status === "failed") { skip("AI review failed"); continue; }
      if (review.verdict === "veto") { skip(`AI veto: ${review.reason}`); st.cooldownUntil[s.symbol] = now + cfg.entry.vetoCooldownMin * MIN; continue; }
      // You may have recorded a fill while Claude was thinking.
      const late = entryBlock(cfg, st, s.symbol, minute, ses.close, evs, now) ?? lossBlock(cfg, st, p);
      if (late) { skip(late); continue; }

      const pos: Position = { ...p, id: `${date}-${s.symbol}-${minute}`, openedAt: now, status: "open", ...(r.early ? { early: true } : {}), tests: Object.fromEntries(Object.keys(styles).map((k) => [k, { peak: -99 }])) };
      const manual = cfg.mode === "manual", until = now + cfg.ticket.goodForMin * MIN;
      if (manual) pos.ticket = { state: "live", until, minCredit: Math.max(p.credit * cfg.ticket.minCreditPct, p.width * cfg.entry.minCreditPct), nowCredit: p.credit };
      st.positions.push(pos);
      d.journal("entry", { ...pos, read: r, news, review }, now);
      say(st, now, "risk", "desk", `${s.symbol} ${p.strategy} is cleared, max loss ${usd(p.maxLossPerContract * p.contracts)}.${review.status === "ok" ? ` ${review.reason}` : ""}`);
      await d.notify(`${s.symbol} ${r.early ? "EARLY " : ""}setup: ${p.strategy}${review.verdict === "caution" ? " (caution)" : ""}`, [
        manual ? `Place it yourself by ${clock(et(until).minute)} ET, ${p.contracts} contract(s), expiring today:` : "",
        legText(p),
        `Credit ~${p.credit.toFixed(2)}${manual ? `, skip it below ${pos.ticket!.minCredit.toFixed(2)}` : ""} | max loss ${usd(p.maxLossPerContract * p.contracts)} | max gain ${usd(p.credit * 100 * p.contracts)}, before fees`,
        `Spot ${p.spot.toFixed(2)}, expected move ±${p.expectedMove.toFixed(2)}${vix ? `, VIX ${vix.toFixed(1)}` : ""}`,
        `Why (${s.signal} ${regime === "range" ? "range" : `trend ${regime}`}): ${r.reasons.join(", ")}`,
        r.early ? "Early entry: the opening range isn't finished, so there is less to go on." : "",
        `Exit: ${cfg.exit.lock.on ? `lock profit at ${lockPrice(cfg, p)!.toFixed(2)}, let it run to ${targetPrice(cfg, p).toFixed(2)}` : `take profit at ${targetPrice(cfg, p).toFixed(2)}`}, stop at ${stopPrice(cfg, p).toFixed(2)}, out by ${clock(ses.close - cfg.exit.minutesBeforeClose)} ET`,
        news.status === "ok" ? `News (${news.risk} risk): ${news.summary}` : "News: not checked (AI is off)",
        review.status === "ok" ? `AI review: ${review.reason}` : "AI review: off",
        manual ? "Then record your fill in the dashboard, or nothing will watch it." : "",
      ].filter(Boolean).join("\n"), 4);
    } catch (e) { errors.push(`${s.symbol}: ${message(e)}`); }
  }
  return { errors };
}

/** Once a morning. Without a plan there are no new ideas; a failed one is tried again. */
async function planDay(d: Deps, st: DayState, now: number, evs: object[], errors: string[]): Promise<boolean> {
  if (st.plan) return true;
  if ((st.planRetryAt ?? 0) > now) return false;
  const news = await d.brain.news(now);
  st.news = news;
  if (news.status === "ok") say(st, now, "news", "strategist", `${news.risk} risk, ${news.bias}. ${news.summary}`);
  const research = d.brain.brief ? await d.brain.brief(now) : undefined, found = research?.status === "ok" ? research : null;
  if (found) say(st, now, "researcher", "strategist", `${found.summary}${found.events.length ? ` Still to come: ${found.events.join("; ")}.` : ""} Watch: ${found.watch} (${found.sources.join(", ")})`);
  const open: Record<string, object> = {};
  for (const sym of new Set(d.cfg.symbols.map((s) => s.signal))) {
    const sum = opening(completed(await d.provider.bars(sym, now).catch(() => []), now), st.date);
    if (sum) open[sym] = sum;
  }
  const plan = await d.brain.plan({ date: st.date, time: clock(et(now).minute), vix: st.vix, events: evs, news, research: found ?? undefined, opening: open, record: d.history?.() });
  if (plan.status === "failed") { st.planRetryAt = now + d.cfg.plan.retryMin * MIN; errors.push("Strategist: no morning plan yet, so no new ideas"); return false; }
  st.plan = plan;
  d.journal("plan", { ...plan, ...(found ? { research: found } : {}) }, now);
  const a = plan.allowed, on = [a.creditSpreads && "credit spreads", a.condors && "condors", a.butterflies && "butterflies"].filter(Boolean);
  const text = plan.status === "off" ? "Claude is off, so every setup is allowed and only the rules decide." : `${plan.summary} Allowed today: ${on.join(", ") || "nothing"}. Watch: ${plan.watch}`;
  say(st, now, "strategist", "risk", text);
  if (plan.status === "ok" || found) await d.notify("Today's plan", [text, found ? `Research: ${found.summary}` : ""].filter(Boolean).join("\n"), 3);
  return true;
}
function opening(bars: Bar[], date: string): object | null {
  const today = bars.filter((b) => et(b.t).date === date && et(b.t).minute >= 570), before = bars.filter((b) => et(b.t).date < date);
  if (!today.length || !before.length) return null;
  const lastDate = et(before.at(-1)!.t).date, prior = before.filter((b) => et(b.t).date === lastDate);
  const pct = (a: number, b: number) => `${((a / b - 1) * 100).toFixed(2)}%`;
  const range = (xs: Bar[]) => pct(Math.max(...xs.map((b) => b.h)), Math.min(...xs.map((b) => b.l)));
  return { gapFromPriorClose: pct(today[0].o, prior.at(-1)!.c), moveSinceOpen: pct(today.at(-1)!.c, today[0].o), rangeSoFar: range(today), priorDayMove: pct(prior.at(-1)!.c, prior[0].o), priorDayRange: range(prior) };
}

async function debrief(d: Deps, st: DayState, now: number, after: number) {
  const { cfg } = d, tries = st.debriefTries ?? 0, trades = st.trades.filter((t) => t.date === st.date);
  if (st.debrief || after < cfg.debrief.minAfterClose || tries >= cfg.debrief.maxTries || (st.debriefRetryAt ?? 0) > now) return;
  if (!st.positions.length && !trades.length) return;
  // Give you time to record results; after that, debrief with what there is.
  if (trades.some((t) => t.status === "open") && after < cfg.debrief.latestAfterClose) return;
  const slim = (p: Position | Trade) => ({ symbol: p.symbol, strategy: p.strategy, credit: p.credit, width: p.width, contracts: p.contracts, pnl: p.status === "closed" ? Math.round(p.pnl!) : "not recorded" });
  const out = await d.brain.debrief({ date: st.date, plan: st.plan, skipped: st.skips, record: d.history?.(),
    ideas: st.positions.map((p) => ({ ...slim(p), exit: p.exitReason, ticket: p.ticket?.state })),
    trades: trades.map((t) => ({ ...slim(t), plannedCredit: t.plannedCredit, paidToClose: t.debit, exitCalled: t.exit?.reason, profitLocked: !!t.lockedAt,
      minutesFromCallToClose: t.exit && t.closedAt ? Math.round((t.closedAt - t.exit.at) / MIN) : null, heldThroughCall: !!t.exit?.held })) });
  if (out.status === "failed") { st.debriefTries = tries + 1; st.debriefRetryAt = now + cfg.debrief.retryMin * MIN; return; }
  st.debrief = out;
  if (out.status === "off") return;
  d.journal("debrief", out, now);
  say(st, now, "coach", "you", out.summary);
  await d.notify("Today's debrief", [out.summary, ...out.lessons.map((l) => `- ${l}`)].join("\n"), 3);
}

/** One full pass, for the simulator and tests. The live bot runs both halves on their own clocks. */
export async function tick(d: Deps, st: DayState, now: number): Promise<Result> {
  const a = await manage(d, st, now), b = await seek(d, st, now);
  return { errors: [...a.errors, ...b.errors] };
}
