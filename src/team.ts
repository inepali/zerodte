// Who is on the team, and the notes they pass each other. Code does the work marked "Code"; Claude only advises or blocks.
import type { Agent, DayState, Handoff } from "./types.ts";

export const TEAM: { id: Agent; name: string; does: string; by: string }[] = [
  { id: "analyst", name: "Market Analyst", does: "Reads trend, range and VWAP on 5m and 15m bars", by: "Code" },
  { id: "news", name: "News Scout", does: "Rates headline risk", by: "Claude" },
  { id: "strategist", name: "Strategist", does: "Decides each morning which setups are allowed", by: "Claude" },
  { id: "risk", name: "Risk Officer", does: "Checks limits, then a last look that can veto", by: "Code + Claude" },
  { id: "desk", name: "Trade Desk", does: "Places and closes the trades", by: "You" },
  { id: "monitor", name: "Position Monitor", does: "Watches your fills and calls the exits", by: "Code" },
  { id: "coach", name: "Coach", does: "Debriefs the day and suggests changes", by: "Claude" },
];
export const usd = (x: number) => `${x < 0 ? "-" : ""}$${Math.abs(x).toFixed(0)}`;

export function say(st: DayState, at: number, from: Agent, to: Handoff["to"], text: string) {
  st.handoffs.push({ at, from, to, text });
  if (st.handoffs.length > 300) st.handoffs.splice(0, st.handoffs.length - 300);
}
