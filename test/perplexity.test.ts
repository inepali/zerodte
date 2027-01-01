import assert from "node:assert/strict";
import { test } from "node:test";
import { noBrain } from "../src/brain.ts";
import { config } from "../src/config.ts";
import { newDay, tick } from "../src/engine.ts";
import { withPerplexity } from "../src/perplexity.ts";
import { SIM_DATE, SIM_OPEN } from "../src/sim.ts";
import { sim } from "../src/sim.ts";
import { team } from "../src/team.ts";

const NOW = SIM_OPEN + 20 * 60_000, quiet = () => {};
const good = (o: object, x: any = {}) => ({ status: "completed", output: [{ type: "search_results", queries: ["q"], results: x.results ?? [{ id: 1, url: "https://www.reuters.com/a", title: "t", snippet: "s" }, { id: 2, url: "https://www.cnbc.com/b", title: "t", snippet: "s" }, { id: 3, url: "https://www.reuters.com/c", title: "t", snippet: "s" }] }, { type: "message", role: "assistant", content: [{ type: "output_text", text: (x.wrap ?? ((s: string) => s))(JSON.stringify(o)) }] }], usage: { cost: { total_cost: 0.0071 } } });
const calm = { risk: "elevated", bias: "bearish", summary: "Stocks slip on <b>yields</b> [1]." }, morning = { summary: "Yields are up.", events: ["10:00 AM: ISM data"], watch: "The ISM number." };
/** Runs with a pretend Perplexity, and returns every request it got. */
async function using(reply: (body: any) => any, run: (asked: any[]) => Promise<void>) {
  const real = globalThis.fetch, asked: any[] = [];
  globalThis.fetch = (async (u: any, i: any) => { const body = JSON.parse(i.body); asked.push({ url: String(u), auth: i.headers.authorization, body }); const r = reply(body); return typeof r === "number" ? new Response("no", { status: r }) : Response.json(r); }) as any;
  try { await run(asked); } finally { globalThis.fetch = real; }
}
test("news is asked of the live web in the documented form, cleaned, and reused for ten minutes", () => using(() => good(calm, { wrap: (s: string) => "Here:\n```json\n" + s + "\n```" }), async (asked) => {
  const b = withPerplexity(noBrain, config, "k", quiet), n = await b.news(NOW); await b.news(NOW + 9 * 60_000);
  assert.deepEqual(n, { status: "ok", risk: "elevated", bias: "bearish", summary: "Stocks slip on yields.", sources: ["reuters.com", "cnbc.com"] }); assert.equal(asked.length, 1);
  const { url, auth, body } = asked[0]; assert.equal(url, "https://api.perplexity.ai/v1/agent"); assert.equal(auth, "Bearer k"); assert.equal(body.model, "perplexity/sonar"); assert.equal(body.tools[0].type, "web_search"); assert.equal(body.tools[0].filters.search_recency_filter, "day"); assert.ok(body.tools[0].filters.search_domain_filter.length <= 20); assert.equal(body.response_format.json_schema.name, "answer"); assert.match(body.input, /New York time/);
  await b.news(NOW + 11 * 60_000); assert.equal(asked.length, 2);
}));
test("anything doubtful counts as a failure: no pages found, odd answers, errors", async () => {
  for (const bad of [good(calm, { results: [] }), good({ ...calm, risk: "banana" }), good(calm, { wrap: () => "I can't help" }), { ...good(calm), status: "incomplete" }, 401, 429, 500])
    await using(() => bad, async () => { assert.equal((await withPerplexity(noBrain, config, "k", quiet).news(NOW)).status, "failed"); if (!JSON.stringify(bad).includes("banana")) assert.equal((await withPerplexity(noBrain, config, "k", quiet).brief!(NOW)).status, "failed"); });
});
test("Claude takes over the news when Perplexity is down, and a failure isn't remembered", async () => {
  let down = true; const backup = { ...noBrain, news: async () => ({ status: "ok", risk: "low", bias: "mixed", summary: "from headlines" }) as any };
  await using(() => (down ? 500 : good(calm)), async () => { const b = withPerplexity(backup, config, "k", quiet); assert.equal((await b.news(NOW)).summary, "from headlines"); down = false; assert.equal((await b.news(NOW + 1000)).risk, "elevated"); });
});
test("the brief reaches the strategist, the team notes and the phone, and no trade data leaves", () => using((b) => good(/researcher/.test(b.instructions) ? morning : calm), async (asked) => {
  let facts: any; const told: string[] = [], st = newDay(SIM_DATE), base = { ...noBrain, plan: async (f: any) => { facts = f; return { status: "ok", allowed: { creditSpreads: true, condors: true, butterflies: true }, summary: "Trade small.", watch: "ISM" } as any; } };
  await tick({ cfg: config, provider: sim("up", 4), brain: withPerplexity(base, config, "k", quiet), journal: () => {}, notify: async (t: string, m: string) => { told.push(`${t}: ${m}`); } } as any, st, NOW);
  assert.equal(facts.research.summary, "Yields are up."); assert.ok(st.handoffs.some((h) => h.from === "researcher" && /10:00 AM: ISM/.test(h.text) && /reuters.com/.test(h.text))); assert.ok(told.some((t) => /^Today's plan: .*Research: Yields are up/s.test(t)));
  assert.doesNotMatch(JSON.stringify(asked), /credit"|strike|pnl|account/i);
}));
test("the team list says who does the research", () => { assert.ok(!team(false).some((m) => m.id === "researcher")); assert.equal(team(true).filter((m) => m.by === "Perplexity").length, 2); });
