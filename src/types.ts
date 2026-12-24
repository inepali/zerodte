export type OptType = "call" | "put";
export interface Bar { t: number; o: number; h: number; l: number; c: number; v: number }
export interface OptQuote { root: string; type: OptType; strike: number; bid: number; ask: number; quoteTime?: number }
export type Regime = "up" | "down" | "range" | "unclear";
export type StrategyName = "put credit spread" | "call credit spread" | "iron condor" | "iron butterfly";
export interface Leg { side: "sell" | "buy"; type: OptType; strike: number; delta: number }
export interface Proposal {
  symbol: string; strategy: StrategyName; legs: Leg[];
  credit: number;        // per share, after assumed slippage
  width: number;         // widest wing, in points
  maxLossPerContract: number; // dollars, before fees
  contracts: number;
  spot: number; expectedMove: number;
}
export interface Position extends Proposal {
  id: string; openedAt: number; status: "open" | "closed";
  mark?: number; pnl?: number; closedAt?: number; exitReason?: string;
}
export interface DayState {
  date: string; positions: Position[];
  lastBar: Record<string, number>; lastSpot: Record<string, number>; cooldownUntil: Record<string, number>;
  greeted: boolean;
}
export interface Provider {
  bars(symbol: string, now: number): Promise<Bar[]>;
  chain(symbol: string, date: string, now: number): Promise<OptQuote[]>;
  vix(now: number): Promise<number | null>;
}
export interface NewsView { status: "ok" | "off" | "failed"; risk: "low" | "elevated" | "high"; bias: "bullish" | "bearish" | "mixed"; summary: string }
export interface Review { status: "ok" | "off" | "failed"; verdict: "approve" | "caution" | "veto"; reason: string }
export interface Brain {
  news(now: number): Promise<NewsView>;
  review(facts: object): Promise<Review>;
}
export type Notify = (title: string, message: string, priority?: number) => Promise<void>;
export type Journal = (event: string, data: object, now: number) => void;
