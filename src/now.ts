import { clock, et } from "./calendar.ts";
import { config } from "./config.ts";
import { loadState } from "./io.ts";
import { scan } from "./scan.ts";
import { source } from "./source.ts";
try {
  const now = Date.now(), s = await scan(config, source(process.env), loadState(et(now).date), now);
  console.log(`${s.clock} ET, market ${s.market}${s.vix ? `, VIX ${s.vix.toFixed(1)}` : ""}`);
  for (const l of s.looks) {
    console.log(`\n${l.symbol} ${l.spot?.toFixed(2) ?? ""}  ${l.error ? `can't read it: ${l.error}` : l.read}`);
    if (l.reasons.length) console.log(`  ${l.reasons.join(", ")}`);
    if (l.setup) console.log(`  Would look at: ${l.setup.strategy}, ${l.setup.legs.map((x) => `${x.side} ${x.strike} ${x.type}`).join(", ")}, credit ~${l.setup.credit.toFixed(2)}, max loss $${l.setup.maxLoss.toFixed(0)}`);
    if (!l.error) console.log(`  ${l.blocks.length ? `No trade: ${l.blocks.join("; ")}` : l.setup ? "Rules pass. The running bot still checks the news before it writes a ticket" : "No setup"}`);
  }
  if (s.looks.length) console.log("\nThis is a look, not a ticket.");
} catch (e) { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; }
