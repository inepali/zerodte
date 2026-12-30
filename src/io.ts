import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { newDay } from "./engine.ts";
import { record, type Record_ } from "./history.ts";
import type { DayState, Journal, Notify } from "./types.ts";

export const JOURNAL = "data/journal.jsonl";
const STATE = "data/state.json";
export const fileJournal: Journal = (event, data, now) => {
  mkdirSync("data", { recursive: true });
  appendFileSync(JOURNAL, JSON.stringify({ event, at: new Date(now).toISOString(), ...data }) + "\n");
};
/** Every journal row. A line cut short by a crash is skipped, not fatal. */
export function readJournal(): any[] {
  if (!existsSync(JOURNAL)) return [];
  return readFileSync(JOURNAL, "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
}
let cache: { size: number; rec: Record_ } | null = null;
export function history(): Record_ {
  const size = existsSync(JOURNAL) ? statSync(JOURNAL).size : 0;
  if (cache?.size !== size) cache = { size, rec: record(readJournal()) };
  return cache!.rec;
}
/** Same-day state survives restarts, so open ideas keep being managed. A trade with no result carries over until you record one. */
export function loadState(date: string): DayState {
  const fresh = newDay(date);
  if (!existsSync(STATE)) return fresh;
  const s = JSON.parse(readFileSync(STATE, "utf8")) as DayState;
  return s.date === date ? { ...fresh, ...s } : { ...fresh, trades: (s.trades ?? []).filter((t) => t.status === "open") };
}
export function saveState(s: DayState) {
  mkdirSync("data", { recursive: true });
  writeFileSync(STATE + ".tmp", JSON.stringify(s, null, 1)); renameSync(STATE + ".tmp", STATE);
}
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
