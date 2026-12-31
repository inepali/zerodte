// The full log: one row for every trade you placed, open or closed, newest first.
import { et } from "./calendar.ts";
import type { Trade } from "./types.ts";

export interface LogRow {
  id: string; date: string; symbol: string; strategy: string; strikes: string; contracts: number; status: "open" | "closed";
  opened: string; closed: string | null; heldMin: number | null; // times are ET. null when it expired or is still open
  entry: number; exit: number | null; expired: boolean;
  fees: number | null; pnl: number | null;
  pct: number | null;    // share of the credit kept, before fees: what the dashboard and exit rules use
  onRisk: number | null; // after fees, against the most it could lose
  call: string | null;   // why the bot told you to close, if it did
  legs: { side: string; type: string; strike: number }[]; note: string; edited: boolean;
}
const stamp = (ms: number) => { const { date, minute } = et(ms); return `${date} ${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`; };
const round = (x: number, n = 2) => { const v = Number(x.toFixed(n)); return v === 0 ? 0 : v; };

export function logRow(t: Trade): LogRow {
  const done = t.status === "closed" && t.debit != null && t.pnl != null, expired = done && t.debit === 0, gross = done ? (t.credit - t.debit!) * 100 * t.contracts : 0, timed = done && !expired && t.closedAt;
  return {
    id: t.id, date: t.date, symbol: t.symbol, strategy: t.strategy, contracts: t.contracts, status: done ? "closed" : "open",
    strikes: (["put", "call"] as const).flatMap((k) => { const s = t.legs.find((l) => l.type === k && l.side === "sell"), b = t.legs.find((l) => l.type === k && l.side === "buy"); return s && b ? [`${s.strike}/${b.strike} ${k}`] : []; }).join(", "),
    opened: stamp(t.enteredAt), closed: timed ? stamp(t.closedAt!) : null, heldMin: timed ? Math.max(0, Math.round((t.closedAt! - t.enteredAt) / 60_000)) : null,
    entry: t.credit, exit: done ? t.debit! : null, expired,
    fees: done ? round(gross - t.pnl!) : null, pnl: done ? round(t.pnl!) : null, pct: done ? round(((t.credit - t.debit!) / t.credit) * 100, 1) : null,
    onRisk: done ? round((t.pnl! / (t.maxLossPerContract * t.contracts)) * 100, 1) : null, call: t.exit?.reason ?? null,
    legs: t.legs.map(({ side, type, strike }) => ({ side, type, strike })), note: t.memo ?? "", edited: !!t.edited,
  };
}
export const logRows = (closed: Trade[], today: Trade[]): LogRow[] => [...closed.filter((t) => !today.some((o) => o.status === "open" && o.id === t.id)), ...today.filter((t) => t.status === "open")]
  .sort((a, b) => b.enteredAt - a.enteredAt).map(logRow);

const HEAD: [string, (r: LogRow) => unknown][] = [["Date", (r) => r.date], ["Opened (ET)", (r) => r.opened], ["Closed (ET)", (r) => r.closed ?? (r.expired ? "expired" : "")], ["Minutes held", (r) => r.heldMin], ["Symbol", (r) => r.symbol], ["Strategy", (r) => r.strategy], ["Strikes (sold/bought)", (r) => r.strikes], ["Contracts", (r) => r.contracts],
  ["Entry price", (r) => r.entry], ["Exit price", (r) => r.exit], ["Fees (estimated) $", (r) => r.fees], ["Profit/loss $", (r) => r.pnl], ["Profit/loss % of credit", (r) => r.pct], ["Return on risk %", (r) => r.onRisk], ["Status", (r) => r.status], ["Bot's close call", (r) => r.call], ["Note", (r) => r.note], ["Edited by hand", (r) => (r.edited ? "yes" : "")]];
/** Text that a spreadsheet could read as a formula is quoted out. Numbers are left as numbers. */
const cell = (x: unknown) => { if (x == null) return ""; if (typeof x === "number") return String(x); const s = String(x).replace(/^[=+\-@\t\r]/, "'$&"); return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
export const csv = (rows: LogRow[]) => "\ufeff" + [HEAD.map(([h]) => cell(h)), ...rows.map((r) => HEAD.map(([, f]) => cell(f(r))))].map((c) => c.join(",")).join("\r\n") + "\r\n";
