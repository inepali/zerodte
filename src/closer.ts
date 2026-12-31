// Close now, in two taps: the first prices it, the second sends exactly what was shown. Then it follows the order until it ends.
import { randomUUID } from "node:crypto";
import { et, session } from "./calendar.ts";
import { Refused, type Broker, type Quote } from "./broker.ts";
import { profit, recordClose, InputError, type Ctx } from "./trades.ts";
import { say } from "./team.ts";
import type { Notify, Trade } from "./types.ts";

const GOOD_MS = 20_000;
export interface Preview { nonce: string; price: number; mid: number; worst: number; alerts: string[]; goodForMs: number }
export interface Closer { preview(id: unknown): Promise<Preview>; send(id: unknown, nonce: unknown): Promise<void>; cancel(id: unknown): Promise<void>; follow(): Promise<void>; busy(): boolean }
export const working = (t: Trade) => !!t.closing && ["sending", "working", "unknown"].includes(t.closing.state);
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function closer(broker: Broker, ctx: () => Ctx, save: () => void, notify: Notify, clock: () => number = Date.now): Closer {
  const offers = new Map<string, { t: string; q: Quote; at: number; credit: number; contracts: number }>(), going = new Set<string>();
  const get = (id: unknown) => {
    const { st, now } = ctx(), t = st.trades.find((x) => x.id === id), { date, minute } = et(now), ses = session(date);
    if (!t || t.status !== "open") throw new InputError("That trade isn't open.");
    if (t.date !== date || !ses || minute < ses.open || minute >= ses.close) throw new InputError("The market is closed, so nothing can be sent.");
    return t;
  };
  const wrap = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { if (e instanceof Refused) throw new InputError(e.message); throw e; } };
  const mark = (t: Trade, c: Partial<NonNullable<Trade["closing"]>>) => { t.closing = { ...t.closing!, ...c }; save(); };

  async function follow(t: Trade) {
    const c = t.closing!;
    if (going.has(t.id)) return;
    going.add(t.id);
    try {
      if (!c.orderId) { const id = await broker.find(t, c.at); if (!id) {
        if (clock() - c.at > 60_000) mark(t, { state: "ended", note: "Robinhood shows no close order from here. Check there, then try again." });
        return;
      } mark(t, { orderId: id, state: "working" }); }
      const s = await broker.status(t, t.closing!.orderId!), { st, now, journal, cfg } = ctx();
      if (t.status !== "open") return;
      if (s.state === "filled") {
        // The fill price can lag the "filled" word by a moment.
        if (s.debit === undefined) { if (!c.filledAt) { mark(t, { filledAt: clock() }); return; } if (clock() - c.filledAt < 15_000) return; }
        const debit = s.debit ?? c.price;
        t.closing = { ...t.closing!, state: "filled" };
        recordClose({ cfg, st, now, journal }, { id: t.id, debit }); save();
        await notify(`CLOSED: ${t.symbol} ${t.strategy}`, `Bought back at ${debit.toFixed(2)}${s.debit === undefined ? " or better (exact fill not shown yet, so check Robinhood)" : ""}. Result about $${t.pnl!.toFixed(0)} after estimated fees.`, 4);
      } else if (s.state === "ended") {
        const part = (s.filled ?? 0) > 0;
        mark(t, { state: "ended", note: part ? `Only ${s.filled} of ${t.contracts} closed. Check Robinhood and finish it there.` : `The order was ${s.said === "canceled" ? "cancelled" : s.said}. You still hold this trade.` });
        journal("close_ended", { id: t.id, said: s.said, filled: s.filled }, now);
        say(st, now, "desk", "monitor", `${t.symbol} close order ${s.said}. ${part ? "Partly filled." : "Still open."}`);
        await notify(`STILL OPEN: ${t.symbol} ${t.strategy}`, t.closing!.note!, 5);
      }
    } finally { going.delete(t.id); }
  }
  return {
    busy: () => ctx().st.trades.some((t) => t.status === "open" && working(t)),
    preview: (id) => wrap(async () => {
      const t = get(id);
      if (working(t)) throw new InputError("A close order is already on its way.");
      const q = await broker.quote(t), nonce = randomUUID();
      for (const [k, o] of offers) if (o.t === t.id || clock() - o.at > GOOD_MS) offers.delete(k);
      offers.set(nonce, { t: t.id, q, at: clock(), credit: t.credit, contracts: t.contracts });
      return { nonce, price: q.price, mid: q.mid, worst: profit(ctx().cfg, t, q.price), alerts: q.alerts, goodForMs: GOOD_MS };
    }),
    send: (id, nonce) => wrap(async () => {
      const t = get(id), o = offers.get(String(nonce));
      if (working(t)) throw new InputError("A close order is already on its way.");
      offers.delete(String(nonce));
      if (!o || o.t !== t.id || clock() - o.at > GOOD_MS || o.contracts !== t.contracts || o.credit !== t.credit) throw new InputError("That price is out of date. Tap Close now again.");
      const { st, now, journal } = ctx();
      // Saved before sending: after a crash the bot must know an order may be out there.
      t.closing = { state: "sending", price: o.q.price, at: clock(), ref: String(nonce) }; save();
      journal("close_send", { id: t.id, price: o.q.price, ref: nonce }, now);
      say(st, now, "desk", "monitor", `Sending a close for ${t.symbol} ${t.strategy}, paying up to ${o.q.price.toFixed(2)}.`);
      for (let attempt = 0; ; attempt++) {
        try { const orderId = await broker.place(t, o.q, String(nonce)); mark(t, { orderId, state: "working" }); break; }
        catch (e) {
          if (e instanceof Refused) { mark(t, { state: "ended", note: `${e.message} You still hold this trade.` }); throw e; }
          // No answer doesn't mean no order. The same ref can be sent again without doubling it.
          if (attempt === 0) continue;
          mark(t, { state: "unknown", note: `No answer from Robinhood (${text(e).slice(0, 120)}). The order may or may not be in. Check Robinhood before doing anything else.` });
          await notify(`CHECK ROBINHOOD: ${t.symbol}`, t.closing!.note!, 5);
          return;
        }
      }
      await follow(t).catch((e) => console.error(`close: ${text(e)}`));
    }),
    cancel: (id) => wrap(async () => {
      const t = ctx().st.trades.find((x) => x.id === id);
      if (!t || !working(t)) throw new InputError("There's no order to cancel.");
      if (!t.closing!.orderId) throw new InputError("Robinhood hasn't confirmed that order. Check it in Robinhood.");
      await broker.cancel(t, t.closing!.orderId); mark(t, { cancelling: true });
      await follow(t).catch(() => {});
    }),
    async follow() { for (const t of ctx().st.trades) if (t.status === "open" && working(t)) await follow(t).catch((e) => console.error(`close: ${text(e)}`)); },
  };
}
