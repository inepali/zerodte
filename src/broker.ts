// The one place that can send an order, and only one kind: buying back a spread you already hold.
// Every order is checked against your real positions first, and refused if it could open anything.
import type { Placed } from "./fills.ts";
import type { Leg, OptType, Trade } from "./types.ts";

export class Refused extends Error {}
export interface Quote { price: number; mid: number; alerts: string[]; legs: { option_id: string; side: "buy" | "sell" }[]; account: string }
export type Status = { id: string; state: "working" | "filled" | "ended"; said: string; debit?: number; filled?: number };
export interface Broker {
  /** Checks everything and prices the close. Sends nothing. */
  quote(t: Trade): Promise<Quote>;
  /** ref makes a repeat of the same order harmless. */
  place(t: Trade, q: Quote, ref: string): Promise<string>;
  status(t: Trade, id: string): Promise<Status>;
  /** Looks for an order whose sending was never confirmed. */
  find(t: Trade, since: number): Promise<string | null>;
  cancel(t: Trade, id: string): Promise<void>;
  /** Every option order lately placed in your accounts that can trade spreads. Reads only. */
  placed?(date: string): Promise<Placed[]>;
}
const num = (x: unknown) => (x === null || x === undefined || x === "" ? NaN : Number(x));
const DONE = ["filled", "cancelled", "canceled", "rejected", "failed", "voided", "expired"];

/** Refuses any order that isn't purely a closing one. Runs right before the send, whatever built the order. */
export function assertCloseOnly(a: any) {
  const legs = a?.legs;
  if (!Array.isArray(legs) || ![2, 4].includes(legs.length) || !legs.every((l) => l.position_effect === "close" && ["buy", "sell"].includes(l.side) && l.ratio_quantity === 1 && l.option_id)) throw new Error("Only an order that closes a whole spread may be sent");
  if (new Set(legs.map((l) => l.option_id)).size !== legs.length) throw new Error("Only an order that closes a whole spread may be sent");
  if (a.direction !== "debit" || a.type !== "limit" || a.time_in_force !== "gfd" || a.market_hours !== "regular_hours" || !(Number(a.price) > 0) || !/^[1-9]\d*$/.test(a.quantity) || !a.ref_id || !a.account_number) throw new Error("Only a same-day limit order may be sent");
}
/** Rounds up to a price the exchange accepts. */
export function tickUp(x: number, t: any, root: string): number {
  const below = num(t?.below_tick), above = num(t?.above_tick), cut = num(t?.cutoff_price), usual = root.startsWith("SPX") ? 0.05 : 0.01;
  const tick = below > 0 ? (cut >= 0 && x >= cut && above > 0 ? above : below) : usual;
  return Math.max(tick, Math.round(Math.ceil(x / tick - 1e-6) * tick * 100) / 100);
}
export interface Contract { id: string; root: string; type: OptType; strike: number; ticks?: any }
export interface Wire {
  read(tool: string, args: object): Promise<any>;
  order(tool: "place_option_order" | "cancel_option_order", args: object): Promise<any>;
  contracts(symbol: string, date: string): Promise<Contract[]>;
  quotes(ids: string[]): Promise<Map<string, { bid: number; ask: number; at: number }>>;
  now(): number;
}
const opposite = (l: Leg) => (l.side === "sell" ? "buy" : "sell") as "buy" | "sell";
const list = (tool: string, d: any, key: string): any[] => { if (!Array.isArray(d?.[key])) throw new Error(`Robinhood ${tool}: no ${key}`); return d[key]; };

export function robinhoodBroker(w: Wire, roots: Record<string, string>): Broker {
  let account: string | null = null;
  async function tradable(): Promise<string> {
    if (account) return account;
    const xs = list("get_accounts", await w.read("get_accounts", {}), "accounts").filter((a) => a.agentic_allowed === true);
    if (xs.length !== 1) throw new Refused(xs.length ? "Robinhood lists more than one account this bot may trade in, so it won't guess. Close it in Robinhood." : "Robinhood hasn't given this bot an account it may trade in. Close it in Robinhood.");
    return (account = String(xs[0].account_number));
  }
  async function pages(tool: string, args: object, key: string): Promise<any[]> {
    const out: any[] = []; let cursor: string | undefined;
    for (let i = 0; i < 10; i++) { const d = await w.read(tool, { ...args, ...(cursor ? { cursor } : {}) }); out.push(...list(tool, d, key)); cursor = d.next || undefined; if (!cursor) return out; }
    throw new Error(`Robinhood ${tool}: too many pages`);
  }
  const sameLeg = (r: any, l: Leg, t: Trade) => r.option_type === l.type && num(r.strike_price) === l.strike && r.expiration_date === t.date;
  const chain = (o: any, t: Trade) => o.chain_symbol === roots[t.symbol] || o.chain_symbol === t.symbol; // Robinhood names the chain by its root or by its underlying
  const touches = (o: any, t: Trade) => chain(o, t) && (o.legs ?? []).some((r: any) => t.legs.some((l) => sameLeg(r, l, t)));
  const closes = (o: any, t: Trade) => chain(o, t) && o.legs?.length === t.legs.length && t.legs.every((l) => o.legs.some((r: any) => sameLeg(r, l, t) && r.side === opposite(l)));
  const recent = async (t: Trade, since: number) => pages("get_option_orders", { account_number: await tradable(), created_at_gte: new Date(since).toISOString() }, "orders");

  const seen = new Map<string, Placed>(), skip = new Set<string>(); let seenFor = "", mine: { at: number; xs: any[] } | null = null;
  return {
    async placed(date) {
      if (seenFor !== date) { seen.clear(); skip.clear(); }
      if (!mine || w.now() - mine.at > 3_600_000) mine = { at: w.now(), xs: list("get_accounts", await w.read("get_accounts", {}), "accounts").filter((a) => !a.deactivated && (a.agentic_allowed === true || a.option_level === "option_level_3")) };
      // The first look goes back a few days, for a spread opened earlier that expires today.
      const from = Date.parse(`${date}T00:00:00Z`) - (seenFor === date ? 0 : 5 * 86_400_000);
      for (const a of mine.xs) {
        const n = String(a.account_number);
        if (skip.has(n)) continue;
        try { for (const o of await pages("get_option_orders", { account_number: n, created_at_gte: new Date(from).toISOString() }, "orders")) seen.set(o.id, { order: o, agentic: a.agentic_allowed === true }); }
        catch (e) { if (!(e instanceof Refused)) throw e; skip.add(n); console.error(`Orders in one account can't be read, so its fills need typing in: ${e.message}`); }
      }
      seenFor = date;
      return [...seen.values()];
    },
    async quote(t) {
      const acct = await tradable(), all = await w.contracts(t.symbol, t.date);
      const found = t.legs.map((l) => all.find((c) => c.root === roots[t.symbol] && c.type === l.type && c.strike === l.strike));
      if (found.some((c) => !c)) throw new Refused("Robinhood doesn't list one of these strikes. Check your fill.");
      const cs = found as Contract[], ids = cs.map((c) => c.id);
      const [held, orders, approval, quotes] = await Promise.all([
        pages("get_option_positions", { account_number: acct, nonzero: true, option_ids: ids.join(",") }, "positions"),
        recent(t, Date.parse(`${t.date}T00:00:00Z`)),
        w.read("get_trade_approval_setting", { account_number: acct }), w.quotes(ids)]);
      t.legs.forEach((l, i) => {
        const p = held.find((r) => r.option_id === ids[i] && r.type === (l.side === "sell" ? "short" : "long"));
        if (!p || Math.abs(num(p.quantity)) < t.contracts) throw new Refused(`This spread isn't in your Agentic account (no ${l.side === "sell" ? "short" : "long"} ${l.strike} ${l.type}), so it can't be closed from here. Close it in Robinhood.`);
      });
      if (orders.some((o) => touches(o, t) && !DONE.includes(o.state))) throw new Refused("Robinhood already has an order working on this spread. Cancel it there first.");
      if (approval?.setting?.human_must_approve_trades !== false) throw new Refused("Trade approvals are on in Robinhood, so this would wait for you in the app. Close it in Robinhood, or turn approvals off for your agent.");
      const now = w.now(); let mid = 0, natural = 0;
      t.legs.forEach((l, i) => {
        const q = quotes.get(ids[i]);
        if (!q || !(q.ask > 0) || now - q.at > 120_000) throw new Refused("There's no fresh price for this spread right now. Try again, or close it in Robinhood.");
        mid += ((q.bid + q.ask) / 2) * (l.side === "sell" ? 1 : -1); natural += l.side === "sell" ? q.ask : -q.bid;
      });
      const price = Math.min(tickUp(natural, cs[0].ticks, cs[0].root), t.width);
      const legs = t.legs.map((l, i) => ({ option_id: ids[i], side: opposite(l) }));
      const r = await w.read("review_option_order", { ...terms(acct, legs, t.contracts, price), chain_symbol: roots[t.symbol], underlying_type: t.symbol === "SPX" ? "index" : "equity" });
      const checks = r.order_checks, alerts = checks && Object.keys(checks).length ? words(checks) : [];
      return { price, mid: Math.max(0, mid), alerts, legs, account: acct };
    },
    async place(t, q, ref) {
      const args = { ...terms(q.account, q.legs, t.contracts, q.price), ref_id: ref };
      assertCloseOnly(args);
      const d = await w.order("place_option_order", args);
      if (!d.order?.id) throw new Refused("Robinhood didn't take the order. It may be waiting for your approval in the app.");
      return String(d.order.id);
    },
    async status(t, id) {
      const o = list("get_option_orders", await w.read("get_option_orders", { account_number: await tradable(), order_id: id }), "orders").find((x) => x.id === id);
      if (!o) throw new Error("Robinhood doesn't show that order yet");
      const legs = t.legs.map((l) => { const r = o.legs?.find((x: any) => sameLeg(x, l, t)), e: any[] = r?.executions ?? [], n = e.reduce((s, x) => s + num(x.quantity), 0); return { side: opposite(l), n, avg: n ? e.reduce((s, x) => s + num(x.price) * num(x.quantity), 0) / n : NaN }; });
      const filled = Math.min(...legs.map((l) => l.n)), debit = legs.reduce((s, l) => s + (l.side === "buy" ? l.avg : -l.avg), 0);
      return { id, said: String(o.state), state: o.state === "filled" ? "filled" : DONE.includes(o.state) ? "ended" : "working", filled, ...(filled >= t.contracts && Number.isFinite(debit) ? { debit: Math.max(0, Math.round(debit * 1e4) / 1e4) } : {}) };
    },
    async find(t, since) { return (await recent(t, since - 5000)).find((o) => closes(o, t))?.id ?? null; },
    async cancel(_t, id) { await w.order("cancel_option_order", { account_number: await tradable(), order_id: id }); },
  };
}
const terms = (account_number: string, legs: Quote["legs"], n: number, price: number) => ({ account_number, legs: legs.map((l) => ({ ...l, position_effect: "close", ratio_quantity: 1 })), direction: "debit", type: "limit", quantity: String(n), price: price.toFixed(2), time_in_force: "gfd", market_hours: "regular_hours" });
/** Every sentence in Robinhood's pre-trade alerts, wherever it sits. */
function words(x: any): string[] {
  const out: string[] = [], walk = (v: any) => { if (typeof v === "string") { if (/\s/.test(v)) out.push(v.slice(0, 300)); } else if (v && typeof v === "object") Object.values(v).forEach(walk); };
  walk(x); return out.length ? [...new Set(out)].slice(0, 5) : ["Robinhood raised an alert on this order. Check it in the app."];
}
