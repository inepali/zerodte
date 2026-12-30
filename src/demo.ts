import { noBrain } from "./brain.ts";
import { clock, et } from "./calendar.ts";
import { config } from "./config.ts";
import { newDay, tick } from "./engine.ts";
import { sim, SIM_DATE, SIM_OPEN, type Scenario } from "./sim.ts";
console.log("SIMULATED DATA. This shows how alerts look, not whether the strategy makes money.");
for (const kind of ["up", "range", "reversal"] as Scenario[]) {
  console.log(`\n===== simulated ${kind} day =====`);
  const st = newDay(SIM_DATE), provider = sim(kind); let now = SIM_OPEN;
  const deps = { cfg: { ...config, mode: "paper" as const }, provider, brain: noBrain, journal: () => {},
    notify: async (t: string, m: string) => console.log(`\n${clock(et(now).minute)} ET  ${t}\n${m}`) };
  for (; now <= SIM_OPEN + 391 * 60_000; now += 60_000) (await tick(deps, st, now)).errors.forEach((e) => console.log("error", e));
}
