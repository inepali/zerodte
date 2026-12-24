import { gunzipSync, gzipSync } from "node:zlib";
import { mid } from "../pricing.ts";
import type { OptQuote, OptType } from "../types.ts";

export const DIR = "data/history/SPXW", OPEN = 570, CLOSE = 960;
const N = CLOSE - OPEN + 1;
export type Row = [minute: number, type: OptType, strike: number, bid: number, ask: number];

/** One expiration day of 1-minute option quotes, plus the SPX path implied by put-call parity. */
export class Day {
  date: string; strikes: number[]; spot: Float64Array;
  private idx: Map<number, number>; private bid: Float64Array; private ask: Float64Array;
  constructor(date: string, rows: Row[]) {
    this.date = date;
    this.strikes = [...new Set(rows.map((r) => r[2]))].sort((a, b) => a - b);
    this.idx = new Map(this.strikes.map((k, i) => [k, i]));
    this.bid = new Float64Array(N * this.strikes.length * 2); this.ask = new Float64Array(this.bid.length);
    for (const [m, type, k, b, a] of rows) {
      if (m < OPEN || m > CLOSE || !(a > 0) || !(b >= 0) || a < b) continue;
      const i = this.at(m, type, k); this.bid[i] = b; this.ask[i] = a;
    }
    this.spot = new Float64Array(N).fill(NaN);
    let last = NaN;
    for (let m = OPEN; m <= CLOSE; m++) { const s = this.implied(m, last); if (Number.isFinite(s)) last = s; this.spot[m - OPEN] = s; }
  }
  private at(m: number, type: OptType, k: number) { return ((m - OPEN) * this.strikes.length + this.idx.get(k)!) * 2 + (type === "call" ? 0 : 1); }
  quote(m: number, type: OptType, strike: number): OptQuote | undefined {
    if (m < OPEN || m > CLOSE || !this.idx.has(strike)) return;
    const i = this.at(m, type, strike);
    return this.ask[i] > 0 ? { root: "SPXW", type, strike, bid: this.bid[i], ask: this.ask[i] } : undefined;
  }
  chain(m: number): OptQuote[] { return this.strikes.flatMap((k) => (["call", "put"] as const).flatMap((t) => this.quote(m, t, k) ?? [])); }
  spotAt(m: number): number { return this.spot[m - OPEN] ?? NaN; }
  /** Last known spot at or before m, up to 5 minutes old. */
  recentSpot(m: number): number { for (let i = m; i > m - 5; i--) if (Number.isFinite(this.spotAt(i))) return this.spotAt(i); return NaN; }
  private implied(m: number, last: number): number {
    const near = Number.isFinite(last) ? [...this.strikes].sort((a, b) => Math.abs(a - last) - Math.abs(b - last)).slice(0, 40) : this.strikes;
    const xs: { f: number; gap: number }[] = [];
    for (const k of near) {
      const c = this.quote(m, "call", k), p = this.quote(m, "put", k);
      // Zero bids are normal near the close and still pin the price; only one-sided junk is refused.
      if (c && p && (c.bid > 0 || p.bid > 0)) xs.push({ f: k + mid(c) - mid(p), gap: Math.abs(mid(c) - mid(p)) });
    }
    if (xs.length < 3) return NaN;
    const f = xs.sort((a, b) => a.gap - b.gap).slice(0, 5).map((x) => x.f).sort((a, b) => a - b);
    return f[f.length >> 1];
  }
}

/** Reads ThetaData CSV by header name, so column order does not matter. Timestamps are New York time. */
export function parseTheta(csv: string): Row[] {
  const lines = csv.trim().split(/\r?\n/), head = lines[0].split(",").map((x) => x.replace(/"/g, "").trim().toLowerCase());
  const col = Object.fromEntries(["timestamp", "right", "strike", "bid", "ask"].map((n) => {
    const i = head.indexOf(n); if (i < 0) throw new Error(`ThetaData response has no "${n}" column (got: ${head.join(", ").slice(0, 200)})`); return [n, i]; }));
  return lines.slice(1).map((l): Row => {
    const c = l.replace(/"/g, "").split(","), t = c[col.timestamp]?.match(/[T ](\d\d):(\d\d)/), r = (c[col.right] ?? "").toLowerCase();
    const nums = [c[col.strike], c[col.bid], c[col.ask]].map(Number);
    if (!t || !/^[cp]/.test(r) || !nums.every(Number.isFinite)) throw new Error(`unreadable ThetaData row: ${l.slice(0, 150)}`);
    return [Number(t[1]) * 60 + Number(t[2]), r[0] === "c" ? "call" : "put", nums[0], nums[1], nums[2]];
  });
}
export const pack = (rows: Row[]) => gzipSync(rows.map((r) => [r[0], r[1][0], r[2], r[3], r[4]].join(",")).join("\n"));
export const unpack = (date: string, buf: Uint8Array) => new Day(date, gunzipSync(buf).toString().split("\n").map((l): Row => {
  const c = l.split(","); return [+c[0], c[1] === "c" ? "call" : "put", +c[2], +c[3], +c[4]]; }));
