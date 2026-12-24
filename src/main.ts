import { claudeBrain, noBrain } from "./brain.ts";
import { et, session } from "./calendar.ts";
import { config } from "./config.ts";
import { tick } from "./engine.ts";
import { fileJournal, loadState, ntfy, saveState } from "./io.ts";
import { tradier } from "./tradier.ts";

const { TRADIER_TOKEN, ANTHROPIC_API_KEY, NTFY_TOPIC } = process.env;
if (!TRADIER_TOKEN) { console.error("TRADIER_TOKEN is missing. Copy .env.example to .env, or run `npm run demo` for simulated data."); process.exit(1); }
if (!NTFY_TOPIC) console.warn("NTFY_TOPIC is not set: alerts will only print here.");
if (!ANTHROPIC_API_KEY) console.warn("ANTHROPIC_API_KEY is not set: running rules only, no news check.");

const notify = ntfy(NTFY_TOPIC);
const deps = { cfg: config, provider: tradier(TRADIER_TOKEN), brain: ANTHROPIC_API_KEY ? claudeBrain(config, ANTHROPIC_API_KEY) : noBrain, notify, journal: fileJournal };
let state = loadState(et(Date.now()).date), failures = 0;

for (;;) {
  const started = Date.now();
  try {
    const { date } = et(started);
    if (date !== state.date) state = loadState(date);
    session(date); // throws once the calendar runs out
    const { errors } = await tick(deps, state, started);
    saveState(state);
    errors.forEach((e) => console.error(e));
    failures = errors.length ? failures + 1 : 0;
  } catch (e) { console.error(e); failures++; }
  // Silence must never look like "no setups".
  if (failures === 5) await notify("zerodte is having trouble", "Five passes in a row had errors. Manage any open trade yourself until this clears.", 5);
  await new Promise((r) => setTimeout(r, Math.max(1000, config.loopSeconds * 1000 - (Date.now() - started))));
}
