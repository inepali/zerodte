# zerodte

An alert-only partner for 0DTE credit trades on SPX, SPY and QQQ. It never places orders. Not financial advice.

Every minute: price data → rules classify the day → strikes are chosen → risk gates → Claude reads the news and can veto → phone alert. It then paper-tracks each idea and alerts you when to exit.

## Run it

Needs Node 22.18+ and no packages.

    npm run demo      # simulated days, no keys needed
    cp .env.example .env
    npm run check     # tests each connection; best during market hours
    npm start         # leave running on an always-on machine
    npm run report    # paper results so far

Keys (in `.env`): `TRADIER_TOKEN` (production token from a Tradier Brokerage account), `ANTHROPIC_API_KEY` (optional), `NTFY_TOPIC` (any long random name; subscribe to it in the ntfy app).

Always-on hosting: use the Dockerfile on a small VM or container host with a volume at `/app/data`. Vercel functions are the wrong fit because this is a continuous loop.

## Rules

| Read | Condition (SPY bars drive SPX) | Idea |
|---|---|---|
| Trend | 4 of 5 votes agree, 15m confirms, move is clean, two bars in a row | Put or call credit spread, short strike 20 pts away (SPX) or 2 (SPY, QQQ) |
| Range | Mixed votes, choppy, inside the opening range | Iron condor, sell 0.25Δ, buy 0.10Δ |
| Pinned | Range after 12:00 and sitting on VWAP | Iron butterfly, wings at the expected move |
| Anything else | | No trade |

Votes: price vs VWAP, 5m EMA 9/21, 15m EMA 5/13, opening range break, VWAP slope.

Entries 10:00-13:30 ET, at least 90 minutes before the close, none around a Fed decision. Exits: 50% of credit, stop at 2x credit, short strike touched (not butterflies), 15 minutes before a Fed decision, or 30 minutes before the close.

All limits live in `src/config.ts`. Defaults: 1 contract, $1,000 max loss per idea, $2,000 worst case per day, 2 open, 3 per day. Most SPX condors exceed $1,000 and are skipped until you raise it. The thresholds are starting points, not backtested values.

## Backtest

Compares three ideas on real SPXW bid/ask quotes, plus a control, before anything changes in the live bot.

| Strategy | Rules |
|---|---|
| Opening range spread | First 5m close outside the 9:30-10:30 range, before noon. Sell a 15-wide spread at the far side of the range, hold to expiration |
| Condor, rich days only | 10:30, 0.25/0.10 delta, only if the straddle is 10%+ above the average 10:30-to-close move of the last 20 days. Half credit target, 2x stop, out by 15:00 |
| Condor, every day | The control: same condor, no filter |
| Trend buyer | Same breakout. Buy an at-the-money debit spread one expected move wide. Out if price returns to mid-range, or at 15:30 |

    npm run backtest -- --demo                    # synthetic data, no subscription
    npm run download -- 2022-05-16 2026-12-23     # needs ThetaData options plan ($40 tier) with Theta Terminal v3 running
    npm run backtest

SPX's path is rebuilt from the options themselves, so no index data is needed. Fills use the minute after each signal, at mid, halfway, and full bid/ask. To pass, a strategy needs 100+ trades, a profit in both the earlier 60% and later 40% of days, and a result unlikely to be luck after adjusting for the number of strategies tried.

Limits: ranges and stops see one price per minute; expiration uses the implied 16:00 price, not the official settlement; Fed days and half days are skipped.

## Design notes

- Claude cannot pick strikes, size, or create a trade. It can only add caution or block. If a Claude call fails, new ideas are blocked.
- SPX spot comes from put-call parity on live options, because index feeds can be 15 minutes late.
- Deltas are computed here from live quotes; vendor Greeks update too slowly for 0DTE.
- Stale bars or quotes block entries. Five failing passes in a row send an alert.
- Paper fills assume half the distance from mid to the worst price, plus $1 per leg each way. Real fills, especially at stops, can be worse.
- `src/calendar.ts` holds holidays, CPI, jobs and Fed dates through 2027. Other releases (PCE, PPI, earnings) are not in it.
