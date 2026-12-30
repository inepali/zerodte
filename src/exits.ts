import type { MarketEvent } from "./calendar.ts";
import type { Config } from "./config.ts";
import type { Proposal } from "./types.ts";

type Held = Pick<Proposal, "credit" | "width" | "legs" | "strategy">;
export const targetPrice = (cfg: Config, p: Held) => p.credit * (1 - cfg.exit.takeProfitPct);
/** 2x credit alone is out of reach once the credit passes half the width (most butterflies), so a share of the max loss caps it. */
export const stopPrice = (cfg: Config, p: Held) => Math.min(p.credit * cfg.exit.stopMultiple, p.credit + (p.width - p.credit) * cfg.exit.maxLossPct);

/** Why this should be closed now, or null. A higher rank is more urgent. */
export function exitSignal(cfg: Config, p: Held, cost: number, spot: number, minute: number, close: number, evs: MarketEvent[]): { reason: string; rank: number } | null {
  if (cost <= targetPrice(cfg, p)) return { reason: "profit target hit", rank: 1 };
  if (cost >= stopPrice(cfg, p)) return { reason: "stop loss hit", rank: 4 };
  if (p.strategy !== "iron butterfly" && p.legs.some((l) => l.side === "sell" && (l.type === "call" ? spot >= l.strike : spot <= l.strike)))
    return { reason: "short strike touched", rank: 3 };
  const event = evs.find((e) => e.minute > 570 && minute >= e.minute - 15 && minute < e.minute + 45);
  if (event) return { reason: `${event.name} coming up`, rank: 2 };
  return minute >= close - cfg.exit.minutesBeforeClose ? { reason: "time exit", rank: 2 } : null;
}
