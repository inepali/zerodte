import type { OptQuote, OptType } from "./types.ts";

export function normCdf(x: number): number {
  // Zelen & Severo 26.2.17, error < 7.5e-8
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}
const d1 = (f: number, k: number, t: number, v: number) => (Math.log(f / k) + (v * v * t) / 2) / (v * Math.sqrt(t));

/** Black-76 on the forward with zero rates: exact enough for same-day expiry. t in years. */
export function price(type: OptType, f: number, k: number, t: number, v: number): number {
  if (t <= 0 || v <= 0) return Math.max(0, type === "call" ? f - k : k - f);
  const a = d1(f, k, t, v), b = a - v * Math.sqrt(t);
  return type === "call" ? f * normCdf(a) - k * normCdf(b) : k * normCdf(-b) - f * normCdf(-a);
}
export function delta(type: OptType, f: number, k: number, t: number, v: number): number {
  const c = normCdf(d1(f, k, t, v));
  return type === "call" ? c : c - 1;
}
export function impliedVol(type: OptType, px: number, f: number, k: number, t: number): number | null {
  const intrinsic = Math.max(0, type === "call" ? f - k : k - f);
  if (t <= 0 || px <= intrinsic + 1e-6) return null;
  let lo = 0.001, hi = 10;
  if (price(type, f, k, t, hi) < px) return null;
  for (let i = 0; i < 60; i++) {
    const m = (lo + hi) / 2;
    if (price(type, f, k, t, m) < px) lo = m; else hi = m;
  }
  return (lo + hi) / 2;
}

export const mid = (q: OptQuote) => (q.bid + q.ask) / 2;
export const YEAR_MIN = 365 * 24 * 60;

export class Chain {
  spot: number; expectedMove: number; t: number; strikes: number[];
  private map = new Map<string, OptQuote>();

  constructor(quotes: OptQuote[], minutesLeft: number) {
    this.t = Math.max(1, minutesLeft) / YEAR_MIN;
    for (const q of quotes) if (q.ask > 0 && q.bid >= 0 && q.ask >= q.bid) this.map.set(q.type + q.strike, q);
    this.strikes = [...new Set(quotes.map((q) => q.strike))].sort((a, b) => a - b);
    // Live spot from put-call parity: index feeds can lag 15 minutes, option quotes do not.
    const pairs = this.strikes.flatMap((k) => {
      const c = this.get("call", k), p = this.get("put", k);
      return c && p && c.bid > 0 && p.bid > 0 ? [{ k, f: k + mid(c) - mid(p), gap: Math.abs(mid(c) - mid(p)), straddle: mid(c) + mid(p) }] : [];
    }).sort((a, b) => a.gap - b.gap);
    if (pairs.length < 3) throw new Error("option chain too thin to price");
    const near = pairs.slice(0, 5).map((x) => x.f).sort((a, b) => a - b);
    this.spot = near[Math.floor(near.length / 2)];
    this.expectedMove = pairs[0].straddle;
  }
  get(type: OptType, strike: number): OptQuote | undefined { return this.map.get(type + strike); }
  /** Delta using the out-of-the-money side's IV, which has the tighter market. */
  delta(type: OptType, strike: number): number | null {
    const side: OptType = strike >= this.spot ? "call" : "put";
    const q = this.get(side, strike);
    if (!q || q.bid <= 0) return null;
    const v = impliedVol(side, mid(q), this.spot, strike, this.t);
    return v === null ? null : delta(type, this.spot, strike, this.t, v);
  }
  newestQuote(): number | null {
    const ts = [...this.map.values()].flatMap((q) => (q.quoteTime ? [q.quoteTime] : []));
    return ts.length ? Math.max(...ts) : null;
  }
}
