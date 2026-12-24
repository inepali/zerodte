export interface SymbolCfg {
  symbol: string;
  signal: string;  // symbol whose 5m bars drive the trend read
  root: string;    // option root; SPXW keeps out AM-settled SPX monthlies
  offset: number;  // credit spreads: short strike distance from spot, points
  width: number;   // credit spreads: wing width, points
}

export const config = {
  symbols: [
    { symbol: "SPX", signal: "SPY", root: "SPXW", offset: 20, width: 10 },
    { symbol: "SPY", signal: "SPY", root: "SPY", offset: 2, width: 2 },
    { symbol: "QQQ", signal: "QQQ", root: "QQQ", offset: 2, width: 2 },
  ] as SymbolCfg[],

  condor: { shortDelta: 0.25, longDelta: 0.10 },
  butterfly: { enabled: true, earliest: 12 * 60 }, // minutes after midnight ET

  entry: {
    earliest: 10 * 60,           // 10:00 ET, once the opening range is complete
    latest: 13 * 60 + 30,        // 13:30 ET
    minMinutesBeforeClose: 90,   // also protects 1pm half days
    maxVix: 35,
    minCreditPct: 0.10,          // credit / width; below this the payoff is too lopsided
    vetoCooldownMin: 30,
  },
  risk: {
    maxLossPerTrade: 1000,       // dollars at expiration, before fees
    maxDailyLoss: 2000,          // realized losses + max loss of everything open + the new trade
    maxOpen: 2,
    maxTradesPerDay: 3,
    maxContracts: 1,
  },
  exit: { takeProfitPct: 0.5, stopMultiple: 2, minutesBeforeClose: 30 },
  fills: { slippage: 0.5, feePerLeg: 1.0 }, // slippage: 0 = mid, 1 = full bid/ask cross
  data: { maxBarAgeMin: 12, maxQuoteAgeMin: 3 },

  ai: {
    newsModel: "claude-haiku-5-5",
    reviewModel: "claude-opus-5-6",
    newsEveryMin: 10,
    feeds: [
      "https://feeds.content.dowjones.io/public/rss/mw_topstories",
      "https://www.federalreserve.gov/feeds/press_all.xml",
    ],
  },
  loopSeconds: 60,
};
export type Config = typeof config;
