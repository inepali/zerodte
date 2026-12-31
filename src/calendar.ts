// Sources: nyse.com/markets/hours-calendars, federalreserve.gov FOMC calendar, bls.gov release schedules (checked 2026-12-24).
// Coverage ends 2027-12-31; the bot refuses to trade past that until this file is extended.
const CLOSED = new Set(["2026-12-25", "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
  "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24"]);
const HALF = new Set(["2026-12-24", "2027-11-26"]);
const LAST = "2027-12-31";

export interface MarketEvent { name: string; minute: number }
const FOMC = ["2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-10-27", "2027-11-17"];
const CPI = ["2027-01-13", "2027-02-11", "2027-03-10", "2027-04-13", "2027-05-12", "2027-06-10", "2027-07-14",
  "2027-08-11", "2027-09-14", "2027-10-14", "2027-11-10", "2027-12-10"];
const JOBS = ["2027-01-08", "2027-02-05", "2027-03-05", "2027-04-02", "2027-05-07", "2027-06-04", "2027-07-02",
  "2027-08-06", "2027-09-03", "2027-10-08", "2027-11-05", "2027-12-03"];

const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" });

export function et(ms: number): { date: string; minute: number; weekday: string } {
  const p = Object.fromEntries(fmt.formatToParts(ms).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute), weekday: p.weekday };
}
/** "2026-12-31T10:42" in New York, as a time. NaN when it isn't one. */
export function fromEt(s: string): number {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(s)) return NaN;
  for (const zone of ["-05:00", "-04:00"]) { const ms = Date.parse(`${s}:00${zone}`), t = et(ms || 0); if (ms && t.date === s.slice(0, 10) && t.minute === Number(s.slice(11, 13)) * 60 + Number(s.slice(14))) return ms; }
  return NaN;
}
export function clock(minute: number): string {
  return `${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, "0")}`;
}
/** Regular session in ET minutes, or null when the market is closed that day. */
export function session(date: string): { open: number; close: number } | null {
  if (date > LAST) throw new Error(`Market calendar ends ${LAST}; extend src/calendar.ts`);
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (day === 0 || day === 6 || CLOSED.has(date)) return null;
  return { open: 570, close: HALF.has(date) ? 780 : 960 };
}
export function events(date: string): MarketEvent[] {
  const out: MarketEvent[] = [];
  if (CPI.includes(date)) out.push({ name: "CPI", minute: 510 });
  if (JOBS.includes(date)) out.push({ name: "Jobs report", minute: 510 });
  if (FOMC.includes(date)) out.push({ name: "Fed decision", minute: 840 });
  return out;
}
