import { et } from "./calendar.ts";
import { openDb } from "./db.ts";
import { newDay } from "./engine.ts";
import { record, type Record_ } from "./history.ts";
import type { DayState, Journal, Notify } from "./types.ts";

let opened: ReturnType<typeof openDb> | null = null;
export const db = () => (opened ??= openDb());
export const journal: Journal = (event, data, now) => db().append(event, data, new Date(now).toISOString());
let cache: { size: number; rec: Record_ } | null = null;
export function history(): Record_ {
  const size = db().size();
  if (cache?.size !== size) cache = { size, rec: record(db().rows()) };
  return cache!.rec;
}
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
