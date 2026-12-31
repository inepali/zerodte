import type { MarketEvent } from "./calendar.ts";
import type { Config } from "./config.ts";
import type { Proposal } from "./types.ts";

type Held = Pick<Proposal, "credit" | "width" | "legs" | "strategy">;
export interface Style { takeProfitPct: number; lock: { on: boolean; floorPct: number; maxPct: number } }
/** Tried on paper on every idea, with the same stop and time exit, so only the profit taking differs. */
export const styles: Record<string, Style> = {
  "Take 25%": { takeProfitPct: 0.25, lock: { on: false, floorPct: 0, maxPct: 0 } },
  "Take 50%": { takeProfitPct: 0.5, lock: { on: false, floorPct: 0, maxPct: 0 } },
  "Lock 50%, let it run": { takeProfitPct: 0.5, lock: { on: true, floorPct: 0.35, maxPct: 0.8 } },
};
/** Share of the credit you'd keep by closing at this cost. */
export const kept = (p: Pick<Held, "credit">, cost: number) => (p.credit - cost) / p.credit;
const at = (p: Held, pct: number) => p.credit * (1 - pct);
export const lockPrice = (cfg: Config, p: Held) => (cfg.exit.lock.on ? at(p, cfg.exit.takeProfitPct) : null);
export const floorPrice = (cfg: Config, p: Held) => at(p, cfg.exit.lock.floorPct);
export const targetPrice = (cfg: Config, p: Held) => at(p, cfg.exit.lock.on ? cfg.exit.lock.maxPct : cfg.exit.takeProfitPct);
/** 2x credit alone is out of reach once the credit passes half the width (most butterflies), so a share of the max loss caps it. */
export const stopPrice = (cfg: Config, p: Held) => Math.min(p.credit * cfg.exit.stopMultiple, p.credit + (p.width - p.credit) * cfg.exit.maxLossPct);

const EPS = 1e-9;
/** Why this should be closed now, or null. A higher rank is more urgent. peak is the best share kept so far, this look included. */
export function exitSignal(cfg: Config, p: Held, cost: number, spot: number, minute: number, close: number, evs: MarketEvent[], peak = kept(p, cost), style: Style = cfg.exit): { reason: string; rank: number } | null {
  const now = kept(p, cost) + EPS;
  if (now >= (style.lock.on ? style.lock.maxPct : style.takeProfitPct)) return { reason: "profit target hit", rank: 1 };
  if (cost >= stopPrice(cfg, p)) return { reason: "stop loss hit", rank: 4 };
  if (p.strategy !== "iron butterfly" && p.legs.some((l) => l.side === "sell" && (l.type === "call" ? spot >= l.strike : spot <= l.strike)))
    return { reason: "short strike touched", rank: 3 };
  if (style.lock.on && peak + EPS >= style.takeProfitPct && now - 2 * EPS <= style.lock.floorPct) return { reason: "locked profit is slipping", rank: 3 };
  const event = evs.find((e) => e.minute > 570 && minute >= e.minute - 15 && minute < e.minute + 45);
  if (event) return { reason: `${event.name} coming up`, rank: 2 };
  return minute >= close - cfg.exit.minutesBeforeClose ? { reason: "time exit", rank: 2 } : null;
}
