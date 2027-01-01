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
  ticket?: Ticket; // manual mode only
  peak?: number;   // best share of the credit it could have kept so far
  early?: boolean; // entered before the 30-minute range was done
  tests?: Record<string, { peak: number; pnl?: number; reason?: string }>; // the same idea under each exit style
}
/** What you are asked to place by hand. A ticket can go stale while the idea keeps being tracked on paper. */
export interface Ticket { state: "live" | "taken" | "passed" | "expired"; until: number; minCredit: number; nowCredit?: number }
/** A trade you really placed, at your real fill. Shares its id with the idea it came from. */
export interface Trade {
  id: string; date: string; symbol: string; strategy: StrategyName; legs: Leg[];
  credit: number; plannedCredit: number; width: number; maxLossPerContract: number; contracts: number;
  enteredAt: number; status: "open" | "closed"; early?: boolean; peak?: number; lockedAt?: number;
  mark?: number; markedAt?: number; pnl?: number; // open: if closed now. closed: final
  exit?: { reason: string; rank: number; at: number; alertedAt: number; held?: boolean };
  /** From Robinhood's own records: the opening order, whether this bot may trade in that account, and contracts already bought back. */
  rh?: string; agentic?: boolean; boughtBack?: number;
  blindSince?: number; blindAlertAt?: number; askedForResult?: boolean;
  closedAt?: number; debit?: number;
  /** Changed by hand in the log, so Robinhood's records no longer overwrite it. */
  edited?: boolean; memo?: string;
  /** A close order sent from here. unknown: no answer, so it may or may not be in. */
  closing?: { state: "sending" | "working" | "unknown" | "filled" | "ended"; price: number; at: number; ref: string; orderId?: string; cancelling?: boolean; filledAt?: number; note?: string };
}
export type Agent = "analyst" | "researcher" | "news" | "strategist" | "risk" | "desk" | "monitor" | "coach";
export interface Handoff { at: number; from: Agent; to: Agent | "you"; text: string }
export interface Allowed { creditSpreads: boolean; condors: boolean; butterflies: boolean }
export interface Plan { status: "ok" | "off" | "failed"; allowed: Allowed; summary: string; watch: string }
export interface Debrief { status: "ok" | "off" | "failed"; summary: string; lessons: string[]; suggestions: { setting: string; change: string; why: string }[] }
export interface DayState {
  date: string; positions: Position[];
  lastBar: Record<string, number>; lastSpot: Record<string, number>; cooldownUntil: Record<string, number>;
  greeted: boolean;
  /** Robinhood orders whose trade you deleted from the log, so they aren't recorded again. */
  ignored?: string[];
  trades: Trade[]; handoffs: Handoff[]; skips: Record<string, number>; lastRegime: Record<string, string>;
  vix?: number | null; news?: NewsView; plan?: Plan; planRetryAt?: number;
  debrief?: Debrief; debriefTries?: number; debriefRetryAt?: number;
}
export interface Provider {
  bars(symbol: string, now: number): Promise<Bar[]>;
  /** strikes: ones that must be included, because you hold them. */
  /** near: a recent price. Only a few strikes around it, plus the ones named, are needed. A source may return more. */
  chain(symbol: string, date: string, now: number, strikes?: number[], near?: number): Promise<OptQuote[]>;
  /** For the chart page only. The rules never use it. */
  candles?(symbol: string, tf: string, now: number): Promise<Bar[]>;
  vix(now: number): Promise<number | null>;
  /** Fails if prices can't be read, so a lost sign-in shows up at the open and not mid-trade. */
  ready?(): Promise<void>;
  /** When the sign-in runs out, or null when there is none. Absent if the source needs none. */
  expiresAt?(): number | null;
}
export interface NewsView { status: "ok" | "off" | "failed"; risk: "low" | "elevated" | "high"; bias: "bullish" | "bearish" | "mixed"; summary: string; sources?: string[] }
/** The Researcher's morning read. It informs the plan and never blocks anything by itself. */
export interface Brief { status: "ok" | "failed"; summary: string; events: string[]; watch: string; sources: string[] }
export interface Review { status: "ok" | "off" | "failed"; verdict: "approve" | "caution" | "veto"; reason: string }
export interface Brain {
  news(now: number): Promise<NewsView>;
  brief?(now: number): Promise<Brief>;
  review(facts: object): Promise<Review>;
  plan(facts: object): Promise<Plan>;
  debrief(facts: object): Promise<Debrief>;
}
export type Notify = (title: string, message: string, priority?: number) => Promise<void>;
export type Journal = (event: string, data: object, now: number) => void;
