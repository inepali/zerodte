import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { newDay } from "./engine.ts";
import type { DayState, Journal, Notify } from "./types.ts";

export const JOURNAL = "data/journal.jsonl";
const STATE = "data/state.json";
export const fileJournal: Journal = (event, data, now) => {
  mkdirSync("data", { recursive: true });
  appendFileSync(JOURNAL, JSON.stringify({ event, at: new Date(now).toISOString(), ...data }) + "\n");
};
/** Same-day state survives restarts, so open ideas keep being managed. */
export function loadState(date: string): DayState {
  if (existsSync(STATE)) { const s = JSON.parse(readFileSync(STATE, "utf8")) as DayState; if (s.date === date) return s; }
  return newDay(date);
}
export function saveState(s: DayState) {
  mkdirSync("data", { recursive: true });
  writeFileSync(STATE + ".tmp", JSON.stringify(s, null, 1)); renameSync(STATE + ".tmp", STATE);
}
export function ntfy(topic: string | undefined): Notify {
  return async (title, message, priority = 3) => {
    console.log(`\n[${new Date().toISOString()}] ${title}\n${message}`);
    if (!topic) return;
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch("https://ntfy.sh/", { method: "POST", body: JSON.stringify({ topic, title, message, priority }), signal: AbortSignal.timeout(8_000) });
        if (r.ok) return;
        console.error(`ntfy returned ${r.status}`);
      } catch (e) { console.error(`ntfy: ${e}`); }
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  };
}
