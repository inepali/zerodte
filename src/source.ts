import { robinhood } from "./robinhood.ts";
import { tradier } from "./tradier.ts";
import type { Provider } from "./types.ts";
/** Where prices come from: Robinhood, unless DATA_SOURCE=tradier. */
export function source(env: NodeJS.ProcessEnv, warn?: (m: string) => void): Provider {
  const which = (env.DATA_SOURCE || "robinhood").toLowerCase();
  if (which === "robinhood") return robinhood({ warn });
  if (which !== "tradier") throw new Error("DATA_SOURCE must be robinhood or tradier.");
  if (!env.TRADIER_TOKEN) throw new Error("DATA_SOURCE is tradier but TRADIER_TOKEN is missing.");
  return tradier(env.TRADIER_TOKEN);
}
