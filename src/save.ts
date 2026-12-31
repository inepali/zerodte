// Saves recent days' prices now, instead of waiting for the bot to do it after the close.
import { saveDays, savedDays } from "./days.ts";
import { connect } from "./robinhood.ts";
try {
  console.log("Reading from Robinhood. This can take a few minutes.");
  const done = await saveDays(connect({ perSecond: 3 }).call, Date.now()), all = savedDays();
  console.log(done.length ? done.join("\n") : "Nothing new to save.");
  console.log(`\n${all.length} day(s) saved${all.length ? `, ${all[0]} to ${all.at(-1)}` : ""}.`);
} catch (e) { console.error(e instanceof Error ? e.message : e); process.exit(1); }
