import type { Config, SymbolCfg } from "./config.ts";
import { Chain, mid } from "./pricing.ts";
import type { Read } from "./regime.ts";
import type { Allowed, Leg, OptType, Proposal, StrategyName } from "./types.ts";

/** Which part of the morning plan each strategy falls under. */
export const kind: Record<StrategyName, keyof Allowed> = { "put credit spread": "creditSpreads", "call credit spread": "creditSpreads", "iron condor": "condors", "iron butterfly": "butterflies" };

type Result = { ok: Proposal } | { no: string };
const nearest = (xs: number[], x: number) => xs.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a));

/** Per-share value of the package. open: credit received; close: debit to buy back. */
export function packagePrice(chain: Chain, legs: Leg[], action: "open" | "close", slippage: number): number | null {
  let m = 0, half = 0;
  for (const l of legs) {
    const q = chain.get(l.type, l.strike);
    if (!q) return null;
    m += (l.side === "sell" ? 1 : -1) * mid(q);
    half += (q.ask - q.bid) / 2;
  }
  return action === "open" ? m - half * slippage : Math.max(0, m + half * slippage);
}

function byDelta(chain: Chain, type: OptType, target: number): number | null {
  const xs = chain.strikes.filter((k) => (type === "call" ? k > chain.spot : k < chain.spot))
    .flatMap((k) => { const d = chain.delta(type, k); return d === null ? [] : [{ k, e: Math.abs(Math.abs(d) - target) }]; });
  if (!xs.length) return null;
  const best = xs.reduce((a, b) => (b.e < a.e ? b : a));
  return best.e <= 0.05 ? best.k : null;
}

export function pick(cfg: Config, s: SymbolCfg, r: Read, chain: Chain, minute: number): Result {
  const { spot, strikes } = chain;
  let strategy: StrategyName, raw: [Leg["side"], OptType, number][];

  if (r.regime === "up" || r.regime === "down") {
    const put = r.regime === "up", dir = put ? -1 : 1, type: OptType = put ? "put" : "call";
    const pool = strikes.filter((k) => (put ? k <= spot - s.offset : k >= spot + s.offset));
    if (!pool.length) return { no: "no strike at the configured distance" };
    const short = put ? pool.at(-1)! : pool[0], long = short + dir * s.width;
    strategy = put ? "put credit spread" : "call credit spread";
    raw = [["sell", type, short], ["buy", type, long]];
  } else if (r.regime === "range") {
    const pinned = r.efficiency < 0.15 && Math.abs(r.close - r.vwap) / r.close < 0.0005;
    if (cfg.butterfly.enabled && minute >= cfg.butterfly.earliest && pinned) {
      const k = nearest(strikes, spot), w = chain.expectedMove;
      strategy = "iron butterfly";
      raw = [["sell", "put", k], ["buy", "put", nearest(strikes, k - w)], ["sell", "call", k], ["buy", "call", nearest(strikes, k + w)]];
    } else {
      const sp = byDelta(chain, "put", cfg.condor.shortDelta), lp = byDelta(chain, "put", cfg.condor.longDelta);
      const sc = byDelta(chain, "call", cfg.condor.shortDelta), lc = byDelta(chain, "call", cfg.condor.longDelta);
      if (sp === null || lp === null || sc === null || lc === null) return { no: "no strikes near the target deltas" };
      strategy = "iron condor";
      raw = [["sell", "put", sp], ["buy", "put", lp], ["sell", "call", sc], ["buy", "call", lc]];
    }
  } else return { no: "no clear setup" };

  const legs: Leg[] = raw.map(([side, type, strike]) => ({ side, type, strike, delta: chain.delta(type, strike) ?? NaN }));
  if (new Set(legs.map((l) => l.side + l.type + l.strike)).size !== legs.length) return { no: "strikes collapsed together" };
  const wing = (t: OptType) => {
    const a = legs.find((l) => l.type === t && l.side === "sell"), b = legs.find((l) => l.type === t && l.side === "buy");
    return a && b ? Math.abs(a.strike - b.strike) : 0;
  };
  const width = Math.max(wing("put"), wing("call"));
  if (width <= 0) return { no: "zero-width spread" };
  const credit = packagePrice(chain, legs, "open", cfg.fills.slippage);
  if (credit === null) return { no: "a leg has no usable quote" };
  if (credit <= 0 || credit / width < cfg.entry.minCreditPct) return { no: `credit ${credit.toFixed(2)} too small for ${width}-wide risk` };
  if (credit >= width) return { no: "credit exceeds width, quotes are bad" };
  const maxLossPerContract = (width - credit) * 100;
  const contracts = Math.min(cfg.risk.maxContracts, Math.floor(cfg.risk.maxLossPerTrade / maxLossPerContract));
  if (contracts < 1) return { no: `${strategy} risks $${maxLossPerContract.toFixed(0)}, over the $${cfg.risk.maxLossPerTrade} per-trade cap` };
  return { ok: { symbol: s.symbol, strategy, legs, credit, width, maxLossPerContract, contracts, spot, expectedMove: chain.expectedMove } };
}
