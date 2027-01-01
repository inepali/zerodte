export interface SymbolCfg {
  symbol: string;
  signal: string;  // symbol whose 5m bars drive the trend read
  root: string;    // option root; SPXW keeps out AM-settled SPX monthlies
  offset: number;  // credit spreads: short strike distance from spot, points
  width: number;   // credit spreads: wing width, points
}

export const config = {
  // manual: you place and close every trade yourself; the bot prepares tickets and watches your real fills.
  // paper: ideas are only tracked on paper, with an alert each way.
  mode: "manual" as "manual" | "paper",

  symbols: [
    { symbol: "SPX", signal: "SPY", root: "SPXW", offset: 20, width: 10 },
    { symbol: "SPY", signal: "SPY", root: "SPY", offset: 2, width: 2 },
    { symbol: "QQQ", signal: "QQQ", root: "QQQ", offset: 2, width: 2 },
  ] as SymbolCfg[],

  condor: { shortDelta: 0.25, longDelta: 0.10 },
  butterfly: { enabled: true, earliest: 12 * 60 }, // minutes after midnight ET

  entry: {
    earliest: 10 * 60,           // 10:00 ET, once the opening range is complete
    // Before the 30-minute range is done: trend trades only, and all five signals must agree.
    early: { on: true, from: 9 * 60 + 50 },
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
  // lock: at takeProfitPct the profit is locked instead of taken. Close if it falls back to floorPct of the credit, or reaches maxPct.
  exit: { takeProfitPct: 0.5, lock: { on: true, floorPct: 0.35, maxPct: 0.8 }, stopMultiple: 2, maxLossPct: 0.5, minutesBeforeClose: 30 }, // stop: 2x credit or half the max loss, whichever comes first
  // slippage: 0 = mid, 1 = full bid/ask cross. feePerLeg: dollars per contract, each way, from Robinhood's fee page.
  // SPX: $0.50 contract fee ($0.35 with Gold) + $0.50 to $0.59 exchange + $0.04 regulatory. SPY and QQQ: $0.04 regulatory only.
  fills: { slippage: 0.5, feePerLeg: { SPX: 1.1, SPY: 0.04, QQQ: 0.04 } as Record<string, number> },
  autoRecord: true, // reads your Robinhood orders every fillSeconds and records opens and closes of SPX, SPY and QQQ credit spreads
  saveDays: true, // after the close, keeps the day's 1-minute option prices in data/days for backtests. Robinhood only has them for about a day
  closeButton: true, // Close now on the dashboard sends a real order to buy the spread back. Nothing can open a trade.
  ticket: { goodForMin: 10, minCreditPct: 0.9, maxPerDay: 6 }, // leave it after this long, or below this share of the quoted credit. maxPerDay counts skipped ones too
  alerts: { remindMin: 3, blindMin: 2, blindRemindMin: 10 }, // for trades you really hold
  plan: { at: 9 * 60 + 40, retryMin: 3 },
  debrief: { minAfterClose: 15, latestAfterClose: 90, retryMin: 10, maxTries: 3 },
  data: { maxBarAgeMin: 12, maxQuoteAgeMin: 3 },

  ai: {
    newsModel: "claude-haiku-5-5",
    reviewModel: "claude-opus-5-6",
    newsEveryMin: 10,
    // Used when PERPLEXITY_API_KEY is set. It searches only these sites.
    perplexity: { model: "perplexity/sonar", maxSteps: 3, sites: ["reuters.com", "apnews.com", "cnbc.com", "bloomberg.com", "wsj.com", "marketwatch.com", "finance.yahoo.com", "investing.com", "barrons.com", "ft.com", "federalreserve.gov", "bls.gov", "bea.gov", "treasury.gov"] },
    feeds: [
      "https://feeds.content.dowjones.io/public/rss/mw_topstories",
      "https://www.federalreserve.gov/feeds/press_all.xml",
    ],
  },
  loopSeconds: 60,        // looking for new ideas
  fillSeconds: 15,
  monitorSeconds: 5,      // watching what is open. Uses no Claude; slows to 15 while Robinhood limits requests
};
export type Config = typeof config;
