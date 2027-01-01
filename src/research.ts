// Asks Perplexity both questions once and prints the answers and what they cost. Changes nothing.
import { config } from "./config.ts";
import { askBrief, askNews } from "./perplexity.ts";
const key = process.env.PERPLEXITY_API_KEY;
if (!key) { console.error("PERPLEXITY_API_KEY isn't set. Add it to .env first."); process.exit(1); }
const price = (c: number | null) => (c === null ? "cost not reported" : `cost $${c.toFixed(4)}`);
try {
  const { view: n, cost: a } = await askNews(key, config, Date.now());
  console.log(`News: ${n.risk} risk, ${n.bias}. ${n.summary}\n  Sources: ${n.sources!.join(", ")} (${price(a)})\n`);
  const { brief: b, cost: c } = await askBrief(key, config, Date.now());
  console.log(`Brief: ${b.summary}\n${b.events.map((e) => `  - ${e}`).join("\n") || "  No events found"}\n  Watch: ${b.watch}\n  Sources: ${b.sources.join(", ")} (${price(c)})`);
} catch (e) { console.error(e instanceof Error ? e.message : e); process.exit(1); }
