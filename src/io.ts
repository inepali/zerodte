import { et } from "./calendar.ts";
import { openDb } from "./db.ts";
import { newDay } from "./engine.ts";
import { closedTrades, record, type Record_ } from "./history.ts";
import type { DayState, Journal, Notify, Trade } from "./types.ts";

let opened: ReturnType<typeof openDb> | null = null;
export const db = () => (opened ??= openDb());
export const journal: Journal = (event, data, now) => db().append(event, data, new Date(now).toISOString());
let cache: { size: number; rec: Record_; closed: Trade[] } | null = null;
function past() {
  const size = db().size();
  if (cache?.size !== size) { const rows = db().rows(); cache = { size, rec: record(rows), closed: closedTrades(rows) }; }
  return cache!;
}
export const history = (): Record_ => past().rec;
/** Every trade you closed, as last recorded. */
export const closed = (): Trade[] => past().closed;
/** Same-day state survives restarts, so open ideas keep being managed. A trade with no result carries over until you record one. */
export function loadState(date: string): DayState {
  const fresh = newDay(date), s = db().lastDay(date) as DayState | null;
  if (!s) return fresh;
  return s.date === date ? { ...fresh, ...s } : { ...fresh, trades: (s.trades ?? []).filter((t) => t.status === "open") };
}
export const saveState = (s: DayState) => db().saveDay(s.date, s);
/** Once a day, after the close. */
export function nightly(now: number) { const { date, minute } = et(now); if (minute >= 17 * 60 && db().backup(date)) console.log(`Backed up the database (${date}).`); }
export function ntfy(topic: string | undefined, click?: string): Notify {
  return async (title, message, priority = 3) => {
    console.log(`\n[${new Date().toISOString()}] ${title}\n${message}`);
    if (!topic) return;
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch("https://ntfy.sh/", { method: "POST", body: JSON.stringify({ topic, title, message, priority, ...(click ? { click } : {}) }), signal: AbortSignal.timeout(8_000) });
        if (r.ok) return;
        console.error(`ntfy returned ${r.status}`);
      } catch (e) { console.error(`ntfy: ${e}`); }
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  };
}
