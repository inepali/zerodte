// What you tell the bot about trades you placed by hand. It records what happened, so it warns about broken limits but never refuses a real fill.
import { et, fromEt } from "./calendar.ts";
import type { Config } from "./config.ts";
import { say, usd } from "./team.ts";
import type { DayState, Journal, Leg, OptType, Trade } from "./types.ts";

export class InputError extends Error {}
const need = (ok: unknown, msg: string) => { if (!ok) throw new InputError(msg); };
const find = (st: DayState, id: unknown): Trade => { const t = st.trades.find((x) => x.id === id); if (!t) throw new InputError("That trade isn't on file."); return t; };
const idle = (t: Trade) => need(!t.closing || !["sending", "working", "unknown"].includes(t.closing.state), "A close order may still be working. Cancel it, or check Robinhood first.");
export interface Ctx { cfg: Config; st: DayState; now: number; journal: Journal }

/** An unlisted symbol gets the highest fee, so profit is never overstated. */
export const feePerLeg = (cfg: Config, symbol: string) => cfg.fills.feePerLeg[symbol] ?? Math.max(...Object.values(cfg.fills.feePerLeg));
/** Net profit in dollars. A trade that expires worthless has no closing fees. */
export function profit(cfg: Config, t: Pick<Trade, "symbol" | "credit" | "contracts" | "legs">, debit: number, closing = true): number {
  return ((t.credit - debit) * 100 - t.legs.length * (closing ? 2 : 1) * feePerLeg(cfg, t.symbol)) * t.contracts;
}

function width(legs: Leg[]): number {
  const wing = (t: OptType) => {
    const s = legs.find((l) => l.type === t && l.side === "sell"), b = legs.find((l) => l.type === t && l.side === "buy");
    if (!s || !b) return 0;
    const w = t === "put" ? s.strike - b.strike : b.strike - s.strike;
    need(w > 0, `The ${t} you bought must be further from the price than the ${t} you sold.`);
    return w;
  };
  const w = Math.max(wing("put"), wing("call"));
  const sp = legs.find((l) => l.side === "sell" && l.type === "put"), sc = legs.find((l) => l.side === "sell" && l.type === "call");
  if (sp && sc) need(sp.strike <= sc.strike, "The put you sold must not be above the call you sold.");
  return w;
}

export const sameSpread = (a: Leg[], b: Leg[]) => a.length === b.length && a.every((x) => b.some((y) => x.side === y.side && x.type === y.type && x.strike === y.strike));
/** What Robinhood's records add to a fill. found is set when no ticket led to it. */
export interface Link { rh: string; agentic: boolean; at: number; found?: Pick<Trade, "symbol" | "strategy" | "legs" | "credit"> }
/** Records your opening fill, or corrects one still open. */
export function recordFill({ cfg, st, now, journal }: Ctx, b: any, link?: Link): { trade: Trade; warnings: string[] } {
  const idea = st.positions.find((p) => p.id === b?.id), old = st.trades.find((t) => t.id === b?.id), base: (NonNullable<Link["found"]> & { id: string; early?: boolean }) | undefined = old ?? idea ?? (link?.found && { ...link.found, id: String(b.id) });
  if (!base) throw new InputError("That ticket isn't on file.");
  need(old?.status !== "closed", "That trade is already closed. Reopen it first.");
  if (old) idle(old);
  const credit = Number(b.credit), contracts = Number(b.contracts);
  need(Number.isInteger(contracts) && contracts >= 1 && contracts <= 100, "Contracts must be a whole number from 1 to 100.");
  const strikes: unknown[] = Array.isArray(b.strikes) ? b.strikes : base.legs.map((l) => l.strike);
  need(strikes.length === base.legs.length && strikes.every((k) => Number.isFinite(Number(k)) && Number(k) > 0), "Every leg needs a strike.");
  const legs = base.legs.map((l, i) => ({ ...l, strike: Number(strikes[i]), delta: Number(strikes[i]) === l.strike ? l.delta : NaN }));
  const w = width(legs);
  need(Number.isFinite(credit) && credit > 0 && credit < w, `Enter the credit per share, like 1.85. It must be above 0 and below the ${w}-point width.`);

  const planned = old?.plannedCredit ?? base.credit, maxLossPerContract = (w - credit) * 100;
  const trade: Trade = { id: base.id, date: old?.date ?? st.date, symbol: base.symbol, strategy: base.strategy, legs, credit, plannedCredit: planned, width: w,
    maxLossPerContract, contracts, enteredAt: link?.at ?? old?.enteredAt ?? now, status: "open", ...(link ? { rh: link.rh, agentic: link.agentic } : old?.rh ? { rh: old.rh, agentic: old.agentic } : {}), ...(base.early ? { early: true } : {}) };
  st.trades = [...st.trades.filter((t) => t.id !== trade.id), trade];
  if (idea?.ticket) idea.ticket.state = "taken";

  const warnings: string[] = [], risk = maxLossPerContract * contracts;
  if (risk > cfg.risk.maxLossPerTrade) warnings.push(`This can lose ${usd(risk)}, over your ${usd(cfg.risk.maxLossPerTrade)} limit per trade.`);
  if (contracts > cfg.risk.maxContracts) warnings.push(`${contracts} contracts is over your limit of ${cfg.risk.maxContracts}.`);
  if (credit < planned * cfg.ticket.minCreditPct) warnings.push(`You got ${credit.toFixed(2)} against ${planned.toFixed(2)} planned, below the ticket's minimum.`);
  if (credit > planned * 1.5) warnings.push(`${credit.toFixed(2)} is far above the ${planned.toFixed(2)} planned. Check it's right.`);
  journal(old ? "trade_fix" : "trade_open", trade, now);
  say(st, now, "desk", "monitor", `${old ? "Corrected" : "Filled"}: ${trade.symbol} ${trade.strategy}, ${contracts} at ${credit.toFixed(2)}. Watch it.`);
  for (const text of warnings) say(st, now, "risk", "you", text);
  return { trade, warnings };
}

/** at: when it really closed, if that is known better than "now". */
export function recordClose({ cfg, st, now, journal }: Ctx, b: any, at = now): Trade {
  const t = find(st, b?.id), debit = b.debit === "" || b.debit == null ? NaN : Number(b.debit);
  need(t.status === "open", "That trade is already closed.");
  if (t.closing?.state !== "unknown") idle(t); // after an unanswered send, what you saw in Robinhood settles it
  need(Number.isFinite(debit) && debit >= 0 && debit <= t.width * 1.2, "Enter the price per share you paid to close, like 0.90. Use 0 if it expired worthless.");
  t.status = "closed"; t.closedAt = at; t.debit = debit; t.mark = debit; t.pnl = profit(cfg, t, debit, debit > 0);
  journal("trade_close", t, now);
  say(st, now, "desk", "coach", `Closed ${t.symbol} ${t.strategy} at ${debit.toFixed(2)}: ${usd(t.pnl)} after estimated fees.`);
  return t;
}
export function reopen({ st, now, journal }: Ctx, b: any): Trade {
  const t = find(st, b?.id);
  need(t.status === "closed", "That trade is still open.");
  t.status = "open"; delete t.closedAt; delete t.debit; delete t.pnl; delete t.exit; delete t.mark; delete t.peak; delete t.lockedAt; delete t.closing;
  journal("trade_reopen", { id: t.id }, now);
  say(st, now, "desk", "monitor", `${t.symbol} ${t.strategy} was marked closed by mistake. Watch it again.`);
  return t;
}
/** For a fill entered by mistake: you never held this. */
export function removeTrade({ st, now, journal }: Ctx, b: any) {
  const t = find(st, b?.id);
  need(t.status === "open", "Reopen it first.");
  idle(t);
  st.trades = st.trades.filter((x) => x !== t);
  const idea = st.positions.find((p) => p.id === t.id);
  if (idea?.ticket) idea.ticket.state = "expired";
  journal("trade_remove", { id: t.id }, now);
  say(st, now, "desk", "monitor", `${t.symbol} ${t.strategy} was never placed. Stop watching it.`);
}
export function pass({ st, now, journal }: Ctx, b: any) {
  const p = st.positions.find((x) => x.id === b?.id);
  need(p?.ticket?.state === "live", "That ticket is no longer waiting.");
  p!.ticket!.state = "passed";
  journal("ticket_pass", { id: p!.id }, now);
  say(st, now, "desk", "monitor", `Passed on ${p!.symbol} ${p!.strategy}. Track it on paper only.`);
}
/** Stops reminders for the current reason. A more urgent one still alerts. */
export function hold({ st, now, journal }: Ctx, b: any) {
  const t = find(st, b?.id);
  need(t.status === "open" && t.exit, "There is no exit call to hold through.");
  t.exit!.held = true;
  journal("trade_hold", { id: t.id, reason: t.exit!.reason }, now);
  say(st, now, "desk", "monitor", `Holding ${t.symbol} through "${t.exit!.reason}".`);
}

/** Changes a closed trade from any day. The journal is only ever added to, so what it said before stays on file. */
export function editTrade({ st, now, journal }: Ctx, b: any, closed: Trade[]): Trade {
  const from = st.trades.find((x) => x.id === b?.id) ?? closed.find((x) => x.id === b?.id);
  if (!from) throw new InputError("That trade isn't in the log.");
  need(from.status === "closed", "That trade is still open. Change it on the dashboard with Fix my fill.");
  const { event: _e, at: _a, ...t } = structuredClone(from) as Trade & { event?: string; at?: string }, number = (x: unknown) => (x === "" || x == null ? NaN : Number(x));
  const credit = number(b.entry), debit = number(b.exit), contracts = number(b.contracts), fees = number(b.fees), strikes: unknown[] = Array.isArray(b.strikes) ? b.strikes : [];
  need(Number.isInteger(contracts) && contracts >= 1 && contracts <= 100, "Contracts must be a whole number from 1 to 100.");
  need(strikes.length === t.legs.length && strikes.every((k) => number(k) > 0), "Every leg needs a strike.");
  t.legs = t.legs.map((l, i) => ({ ...l, strike: Number(strikes[i]) }));
  const w = width(t.legs);
  need(credit > 0 && credit < w, `Entry must be above 0 and below the ${w}-point width.`);
  need(debit >= 0 && debit <= w * 1.2, "Exit must be the price per share you paid to close. Use 0 if it expired worthless.");
  need(fees >= 0 && fees <= 50 * contracts * t.legs.length, "Fees must be the total in dollars, like 0.16.");
  // The form shows minutes, so a time left alone keeps its seconds.
  const time = (s: unknown, was: number | undefined, what: string) => { const ms = fromEt(String(s ?? "")); need(Number.isFinite(ms), `Enter the date and time you ${what}.`); return was && Math.floor(was / 60_000) === Math.floor(ms / 60_000) ? was : ms; };
  const enteredAt = time(b.opened, t.enteredAt, "got in"), closedAt = debit === 0 && !b.closed ? t.closedAt : time(b.closed, t.closedAt, "got out");
  need(enteredAt <= now && (closedAt ?? 0) <= now, "That time is in the future.");
  need(closedAt == null || closedAt >= enteredAt, "You can't get out before you got in.");
  if (et(enteredAt).date !== et(t.enteredAt).date) t.date = et(enteredAt).date;
  const memo = String(b.note ?? "").trim(); need(memo.length <= 500, "Keep the note under 500 characters.");
  Object.assign(t, { credit, debit, mark: debit, contracts, width: w, maxLossPerContract: (w - credit) * 100, enteredAt, closedAt, pnl: (credit - debit) * 100 * contracts - fees, memo, edited: true });
  journal("trade_close", t, now);
  st.trades = st.trades.map((x) => (x.id === t.id ? t : x));
  return t;
}
/** Takes a closed trade out of the log and the totals. Returns it, so it can be put back. */
export function deleteTrade({ st, now, journal }: Ctx, b: any, closed: Trade[]): { trade: Trade; today: boolean } {
  const here = st.trades.find((x) => x.id === b?.id), trade = here ?? closed.find((x) => x.id === b?.id);
  if (!trade) throw new InputError("That trade isn't in the log.");
  need(trade.status === "closed", "That trade is still open. Close it first.");
  journal("trade_remove", { id: trade.id }, now);
  st.trades = st.trades.filter((x) => x.id !== trade.id);
  if (trade.rh) st.ignored = [...(st.ignored ?? []), trade.rh];
  return { trade, today: !!here };
}
export function restoreTrade({ st, now, journal }: Ctx, was: { trade: Trade; today: boolean }) {
  const { event: _e, at: _a, ...t } = structuredClone(was.trade) as Trade & { event?: string; at?: string };
  journal("trade_close", t, now);
  if (was.today) st.trades = [...st.trades.filter((x) => x.id !== t.id), t];
  if (t.rh) st.ignored = (st.ignored ?? []).filter((x) => x !== t.rh);
}
