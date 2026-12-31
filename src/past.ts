// How far back do Robinhood's prices for expired same-day SPX options go? Reads only. Decides whether a backtest needs no other data.
import { et } from "./calendar.ts";
import { connect } from "./robinhood.ts";
const mcp = connect({ log: () => {} }), DAY = 86_400_000;
const list = (d: any, k: string): any[] => d?.[k] ?? [];
try {
  const spx = list(await mcp.call("get_indexes", { symbols: "SPX" }), "indexes")[0]?.id, chain = list(await mcp.call("get_option_chains", { underlying_symbol: "SPX" }), "chains").find((c) => c.symbol === "SPXW" && c.settle_on_open !== true)?.id;
  if (!spx || !chain) throw new Error("Robinhood doesn't list SPX here");
  console.log("Days back   Date         1-minute prices found for one same-day SPX put");
  for (const back of [1, 7, 30, 60, 90, 180, 365, 730, 1095]) {
    let line = "no trading day found";
    for (let k = 0, tries = 0; k < 6 && tries < 3; k++) { // step past weekends and holidays
      const date = et(Date.now() - (back + k) * DAY).date;
      if ([0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay())) continue;
      tries++;
      const span = { start_time: `${date}T13:00:00Z`, end_time: `${date}T21:30:00Z` };
      let spot = NaN, why = "no price that day";
      const first = (d: any) => list(list(d, "results")[0], "bars").find((b) => !b.interpolated);
      try {
        const d = await mcp.call("get_index_historicals", { instrument_ids: [spx], interval: "30minute", ...span });
        spot = Number(first(d)?.close_value); // an index has values, not prices
        if (list(d, "restricted").length) why = "Robinhood restricts SPX history";
      } catch (e) { why = e instanceof Error ? e.message : String(e); }
      // SPY is close to a tenth of SPX, near enough to pick a strike.
      if (!(spot > 0)) try { spot = 10 * Number(first(await mcp.call("get_equity_historicals", { symbols: ["SPY"], interval: "day", start_time: `${date}T00:00:00Z`, end_time: `${date}T23:59:00Z`, bounds: "regular", adjustment_type: "none" }))?.close_price); }
      catch (e) { why += `; SPY: ${e instanceof Error ? e.message : e}`; }
      if (!(spot > 0)) { line = `${date}   no SPX or SPY price (${why})`; continue; }
      const strike = Math.round(spot / 25) * 25;
      try {
        const c = list(await mcp.call("get_option_instruments", { chain_id: chain, expiration_dates: date, type: "put", strike_price: strike.toFixed(4), state: "expired" }), "instruments")[0];
        if (!c) { line = `${date}   the ${strike} put isn't listed any more`; break; }
        const bars = list(list(await mcp.call("get_option_historicals", { instrument_ids: [c.id], interval: "minute", ...span }), "results")[0], "bars");
        line = `${date}   ${bars.filter((b) => !b.interpolated).length} real minutes of ${bars.length} (${strike} put)`;
      } catch (e) { line = `${date}   ${e instanceof Error ? e.message : e}`; }
      break;
    }
    console.log(`${String(back).padStart(9)}   ${line}`);
  }
  console.log("\nCopy this table back to Claude. It has no account details in it.");
} catch (e) { console.error(e instanceof Error ? e.message : e); process.exit(1); }
