# zerodte

A team of agents for 0DTE credit trades on SPX, SPY and QQQ. **You decide every trade.** The bot finds setups, writes the ticket, watches your real fill and tells you when to get out. You open trades in Robinhood. You can close them there, or with **Close now** on the dashboard. The bot never sends an order on its own. Not financial advice.

## The team

| Agent | Does | Runs on |
|---|---|---|
| Market Analyst | Reads trend, range and VWAP on 5m and 15m bars | Code |
| Researcher | Before the plan, briefs the team on what is moving the market | Perplexity, if its key is set |
| News Scout | Rates headline risk | Perplexity on the live web, else Claude on headline feeds |
| Strategist | At 9:40 ET, decides which setups are allowed today. Can only remove some | Claude |
| Risk Officer | Checks limits, then a last look that can veto | Code, then Claude |
| Trade Desk | Places and closes the trades in Robinhood | You |
| Position Monitor | Watches your fills every 5 seconds and calls the exits | Code |
| Coach | After the close, debriefs the day and suggests changes. Never applies them | Claude |

Every hand-off is kept and shown on the dashboard.

## A trade, start to finish

1. A ticket reaches your phone: strikes, credit, the lowest credit worth taking, and how long it's good for (10 minutes).
2. Place it in Robinhood as one multi-leg limit order. Then tap **I placed it** and enter your real credit. **A trade you don't record is not watched.**
3. The monitor works out target and stop from your credit. At 50% of the credit it tells you the profit is locked: take it, or let it run. It calls the close if the profit slips back to 35%, reaches 80%, or the stop or time exit hits. It repeats every 3 minutes until you record the close or choose to hold; a more urgent reason alerts again.
4. Tap **Close now**, check the price, tap **Send**. Or close it in Robinhood, tap **I closed it myself** and enter what you paid.

The dashboard opens in a simple view with one word at a time: ENTER, WAIT or CLOSE. **Details** shows everything, with the same word at the top and on each trade and ticket.

## Your fills

The bot reads your Robinhood orders every 15 seconds and records them: opens, closes, and adding to a spread, at your real prices. It covers SPX, SPY and QQQ credit spreads, condors and butterflies expiring today that were placed as one order, in any of your accounts with options level 3, with or without a ticket from the bot. It only reads.

Still by hand: spreads built or closed one leg at a time, and one that expires (enter 0 if it was worthless). `autoRecord: false` turns this off.

## Price history

Robinhood keeps real 1-minute prices for expired options for only about one trading day (checked 2026-12-31: complete for the day before, gone for the two before that). So after each close the bot saves the day's SPX, SPY and QQQ option prices, within 2% of the day's range, to `data/days`. If the bot was off then, it fetches the day when it next starts, so start it by the next trading day. `npm run save` does it now; `npm run past` shows how far back Robinhood goes. `saveDays: false` turns it off. The daily database backup doesn't include these files.

They are prices, not bids and asks, so a backtest on them has to assume the cost of each fill.

## Trade log

`/log` on the dashboard lists every trade you placed: date, times, strikes, entry, exit, fees, profit or loss in $ and %, and a running total. Download it all as a CSV for a spreadsheet. **Edit** changes a closed trade's prices, contracts, fees, times, strikes or note, and can delete it. An edited trade is no longer updated from Robinhood. Earlier versions stay in the database's `journal`. Paper results and the count of saved price days are at the bottom of the page. It reads the database, so it goes back to your first recorded trade.

## Chart

`/chart` on the dashboard draws any stock or ETF, and indexes such as SPX and VIX, from 1 minute to 1 week, with the VWAP and 9/21 EMA the rules use and the strikes of your open trades. Prices come from Robinhood, regular hours only. It is for looking: nothing on it changes the bot.

## Close now

- **It can only close.** Every order is checked right before sending: closing legs only, same-day limit, never an open. There is no button for opening a trade.
- **The spread must be in your Agentic account.** Robinhood lets agents trade only there. If it's in another account, the button says so and sends nothing. The account needs options level 3 and margin (or limited margin) for spreads.
- **Two taps.** The first checks your real position, any order already working, Robinhood's alerts and a fresh price. The second sends exactly that, and only within 20 seconds.
- **It's a limit order** at the price that should fill right away. In a fast market it can miss; then cancel it and tap Close now again. You hold the trade until the screen says closed.
- **If Robinhood doesn't answer,** it never sends a second order. It tells you to check Robinhood and keeps looking for the first one.
- Trade approvals must be off for your agent in Robinhood, or the button refuses. `closeButton: false` in `src/config.ts` removes the button.
- Anyone who can open the dashboard can press it. Keep the password on if other machines can reach it.

If prices go missing for 2 minutes while you hold a trade, you're told to watch it yourself. Skipped tickets are still tracked on paper, so you can compare. Partial closes aren't supported.

## Run it

Needs Node 22.18+ and no packages.

    npm run try       # practise on a simulated day at http://localhost:8787, no keys needed
    cp .env.example .env
    npm run login     # once: opens Robinhood's sign-in page for live prices
    npm run check     # tests each connection; best during market hours
    npm run now       # what the rules see right now, in the terminal
    npm start         # leave running on an always-on machine
    npm run report    # your results and paper results so far

Keys (in `.env`): `ANTHROPIC_API_KEY` (optional; without it only the rules run), `PERPLEXITY_API_KEY` (optional; live web research, `npm run research` tries it and shows the cost), `NTFY_TOPIC` (any long random name; subscribe to it in the ntfy app). `npm run try -- up 4` picks another day: up, down, range or reversal, and a number.

**Prices come from Robinhood's Trading MCP.** You sign in on Robinhood's page, so the bot never sees your password. Robinhood has no read-only permission: the saved sign-in (`data/robinhood.json`, readable only by you) could place trades if someone took it, so guard it like a password. The bot's own code can call the read-only tools in `src/robinhood.ts`, plus the closing order in `src/broker.ts`, and nothing else. The sign-in renews itself; if that stops working you get an alert, and `npm run login` fixes it without a restart.

- Bot on another machine: run `npm run login` there, open the link in any browser, then paste back the address of the page that fails to load.
- Don't copy `data/robinhood.json` to a second machine. Each renewal works once, so the two would sign each other out.
- `npm run login -- --out` forgets the sign-in.
- Tradier still works as a backup: `DATA_SOURCE=tradier` and a production `TRADIER_TOKEN`.

**Dashboard from your phone:** it answers only on its own machine unless `HOST=0.0.0.0`, which needs `DASHBOARD_PASSWORD`. Use Tailscale or HTTPS, never plain http over the internet. The Docker image sets `HOST`, so it won't start without the password.

**If the bot dies, it can't tell you.** Set `HEARTBEAT_URL` to a dead man's switch such as healthchecks.io.

**On a server:** see [DEPLOY.md](DEPLOY.md) for a Hostinger VPS with Docker, HTTPS and backups. `npm run release` builds the zip. Records are in one SQLite file, `data/zerodte.db`; files from earlier versions are brought over the first time it starts.

**Check now** on the dashboard (or `npm run now`) shows the current read, the setup it would consider and what blocks it. It never makes a ticket and doesn't use Claude. The bot itself looks for setups every 60 seconds, on each finished 5m bar, and checks open trades every 5; both are in `src/config.ts`.

## Win rate, early entry and late exit

- **Early entry:** from 9:50 ET, before the 30-minute range is done. Trend trades only, all five signals must agree, and the ticket says EARLY. `entry.early.on: false` goes back to 10:00.
- **Late exit:** the profit lock above. `exit.lock.on: false` goes back to closing at 50%. The floor is a call to act, not a guarantee: a fast move can skip past it.
- **Which works?** Every idea is also scored on paper under three exits (take 25%, take 50%, lock and run), and early against regular entries. See the dashboard or `npm run report`. Give it 50+ trades.

A high win rate is not the same as making money. In a model of fairly priced options, changing only the exit moved the win rate from 46% to 66% while the average result per trade stayed the same: minus the trading costs. Judge by the average, with the win rate beside it.

## Rules

| Read | Condition (SPY bars drive SPX) | Idea |
|---|---|---|
| Trend | 4 of 5 votes agree, 15m confirms, move is clean, two bars in a row | Put or call credit spread, short strike 20 pts away (SPX) or 2 (SPY, QQQ) |
| Range | Mixed votes, choppy, inside the opening range | Iron condor, sell 0.25Δ, buy 0.10Δ |
| Pinned | Range after 12:00 and sitting on VWAP | Iron butterfly, wings at the expected move |
| Anything else | | No trade |

Votes: price vs VWAP, 5m EMA 9/21, 15m EMA 5/13, opening range break, VWAP slope.

Entries 10:00-13:30 ET (early trend entries from 9:50), at least 90 minutes before the close, none around a Fed decision. Exits: profit locked at 50% of credit, then closed at 80% or on a slip back to 35%; stop at 2x credit or half the max loss (whichever comes first), short strike touched (not butterflies), 15 minutes before a Fed decision, or 30 minutes before the close.

All limits live in `src/config.ts`. Defaults: 1 contract, $1,000 max loss per idea, $2,000 worst case per day, 2 open, 3 per day, 6 tickets offered per day. Most SPX condors exceed $1,000 and are skipped until you raise it. The thresholds are starting points, not backtested values.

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

- Robinhood publishes no request limit. Calls are held to 6 a second and quotes cover strikes within 3% of the price, plus any leg you hold.
- 5m bars are built from 1m bars, because Robinhood's own 5m bars have been seen to miss trades.
- Finding ideas and watching trades run as separate loops, so waiting on Claude never delays an exit call.
- The stop's second half exists for butterflies: their credit is usually over half the width, so 2x credit could never be reached.
- `mode: "paper"` in `src/config.ts` goes back to paper tracking with an alert each way.
- Fees are an estimate, per leg each way: $1.10 for SPX, $0.04 for SPY and QQQ (`feePerLeg`). With Robinhood Gold, SPX is about $0.95.
- Claude cannot pick strikes, size, or create a trade. It can only add caution or block. If a Claude call fails, new ideas are blocked. If Perplexity fails, Claude rates the headlines instead; with no Claude key, new ideas are blocked. Perplexity is sent only the time and a question, never your trades.
- SPX spot comes from put-call parity on live options, because index feeds can be 15 minutes late.
- Deltas are computed here from live quotes; vendor Greeks update too slowly for 0DTE.
- Stale bars or quotes block entries. Over a minute of failing checks sends an alert.
- Paper fills assume half the distance from mid to the worst price, plus $1 per leg each way. Real fills, especially at stops, can be worse.
- `src/calendar.ts` holds holidays, CPI, jobs and Fed dates through 2027. Other releases (PCE, PPI, earnings) are not in it.
