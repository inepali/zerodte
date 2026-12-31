// Sign-in for Robinhood's Trading MCP. You sign in on robinhood.com; this only ever holds the token that comes back.
// Robinhood has no read-only permission, so the token could place trades. src/robinhood.ts is what limits it to reading.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

export const MCP_URL = "https://agent.robinhood.com/mcp/trading";
const REGISTER_URL = "https://agent.robinhood.com/oauth/trading/register", AUTHORIZE_URL = "https://robinhood.com/oauth", TOKEN_URL = "https://api.robinhood.com/oauth2/token/";
const DAY = 86_400_000;

export interface Tokens { clientId: string; access: string; refresh: string; expiresAt: number }
export interface Store { load(): Tokens | null; save(t: Tokens): void }
export class SignInNeeded extends Error { constructor(why = "Not signed in to Robinhood") { super(`${why}. Use Connect Robinhood on the dashboard, or run: npm run login`); } }

export const TOKEN_FILE = join(process.env.DATA_DIR || "data", "robinhood.json");
export function fileStore(path = TOKEN_FILE): Store {
  return {
    load() {
      if (!existsSync(path)) return null;
      const t = JSON.parse(readFileSync(path, "utf8"));
      return t?.clientId && t.access && t.refresh && Number.isFinite(t.expiresAt) ? t : null;
    },
    save(t) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path + ".tmp", JSON.stringify(t), { mode: 0o600 }); chmodSync(path + ".tmp", 0o600); renameSync(path + ".tmp", path);
    },
  };
}

type Fetch = typeof fetch;
async function grant(f: Fetch, clientId: string, form: Record<string, string>): Promise<{ status: number; tokens?: Tokens }> {
  const res = await f(TOKEN_URL, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" },
    body: new URLSearchParams({ ...form, client_id: clientId, resource: MCP_URL }) });
  if (!res.ok) return { status: res.status }; // the body could hold secrets, so it is never shown
  const j: any = await res.json();
  if (typeof j.access_token !== "string" || typeof j.refresh_token !== "string") throw new Error("Robinhood's sign-in answer had no token");
  const seconds = Number(j.expires_in) > 0 ? Number(j.expires_in) : 5 * 86_400;
  return { status: res.status, tokens: { clientId, access: j.access_token, refresh: j.refresh_token, expiresAt: Date.now() + seconds * 1000 } };
}

/** Hands out a working token. Each refresh token works once, so only one refresh may run and its result is saved before use. */
export function tokenSource(store: Store, f: Fetch = fetch, log: (m: string) => void = console.error) {
  let running: Promise<string> | null = null, retryAt = 0;
  async function refresh(rejected?: string): Promise<string> {
    const t = store.load();
    if (!t) throw new SignInNeeded();
    // Another process (npm run check, say) may already have refreshed.
    if (rejected ? t.access !== rejected && t.expiresAt > Date.now() : t.expiresAt - Date.now() > DAY) return t.access;
    const usable = !rejected && t.expiresAt - Date.now() > 60_000;
    try {
      const g = await grant(f, t.clientId, { grant_type: "refresh_token", refresh_token: t.refresh });
      if (g.tokens) { store.save(g.tokens); return g.tokens.access; }
      const again = store.load();
      if (again && again.refresh !== t.refresh) return again.access;
      if (g.status < 500 && g.status !== 429) throw new SignInNeeded("Robinhood ended the sign-in");
      throw new Error(`Robinhood couldn't renew the sign-in (${g.status})`);
    } catch (e) {
      if (!usable) throw e;
      retryAt = Date.now() + 15 * 60_000;
      log(`robinhood: ${e instanceof Error ? e.message : e} The current one works until ${new Date(t.expiresAt).toLocaleString("en-US", { timeZone: "America/New_York" })} ET.`);
      return t.access;
    }
  }
  return {
    /** Pass the token Robinhood just refused to force a new one. */
    async get(rejected?: string): Promise<string> {
      const t = store.load();
      if (!t) throw new SignInNeeded();
      if (!rejected && (t.expiresAt - Date.now() > DAY || (Date.now() < retryAt && t.expiresAt - Date.now() > 60_000))) return t.access;
      return (running ??= refresh(rejected).finally(() => { running = null; }));
    },
    expiresAt: () => store.load()?.expiresAt ?? null,
  };
}

/** Sign-in from the dashboard: hand out Robinhood's link, then take the address you land on. */
export function webSignIn(store: Store, f: Fetch = fetch) {
  let open: { paste: (s: string) => void; done: Promise<void> } | null = null;
  return {
    async start(): Promise<string> {
      let paste!: (s: string) => void, show!: (u: string) => void;
      const url = new Promise<string>((r) => (show = r)), done = signIn(store, show, new Promise((r) => (paste = r)), f), mine = open = { paste, done };
      done.catch(() => {}).finally(() => { if (open === mine) open = null; });
      return Promise.race([url, done.then(() => { throw new Error("Sign-in ended early"); })]);
    },
    async finish(address: unknown): Promise<void> {
      if (!open) throw new Error("That sign-in has expired. Start again.");
      open.paste(String(address)); await open.done;
    },
  };
}
/** Opens Robinhood's sign-in and waits for it to come back, by itself or pasted in from another device. */
export async function signIn(store: Store, show: (url: string) => void, pasted?: Promise<string>, f: Fetch = fetch): Promise<void> {
  const state = randomBytes(16).toString("base64url"), verifier = randomBytes(48).toString("base64url");
  let got!: (code: string) => void, bad!: (e: Error) => void;
  const code = new Promise<string>((ok, no) => { got = ok; bad = no; });
  code.catch(() => {});
  const read = (u: URL): string | null => {
    if (u.searchParams.get("state") !== state) return "This link is from another sign-in.";
    const c = u.searchParams.get("code");
    if (!c) { bad(new Error(`Robinhood said: ${(u.searchParams.get("error") ?? "no code").slice(0, 80)}`)); return "Sign-in failed."; }
    got(c); return null;
  };
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
    const err = read(u);
    res.writeHead(err ? 400 : 200, { "content-type": "text/plain" }).end(err ?? "Signed in. You can close this tab and go back to the terminal.");
  });
  await new Promise<void>((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
  const timer = setTimeout(() => bad(new Error("Sign-in timed out after 5 minutes. Try again.")), 300_000);
  try {
    const redirect = `http://127.0.0.1:${(server.address() as any).port}/callback`;
    const reg = await f(REGISTER_URL, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_name: "zerodte (reads market data only)", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", application_type: "native", scope: "internal" }) });
    if (!reg.ok) throw new Error(`Robinhood refused to register the app (${reg.status})`);
    const clientId = ((await reg.json()) as any).client_id;
    if (typeof clientId !== "string") throw new Error("Robinhood's registration answer had no client id");
    show(`${AUTHORIZE_URL}?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, scope: "internal", state, resource: MCP_URL,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })}`);
    pasted?.then((s) => { const err = read(new URL(s.trim())); if (err) bad(new Error(err)); }).catch(() => bad(new Error("That wasn't the full address from the browser.")));
    const g = await grant(f, clientId, { grant_type: "authorization_code", code: await code, redirect_uri: redirect, code_verifier: verifier });
    if (!g.tokens) throw new Error(`Robinhood refused the sign-in (${g.status})`);
    store.save(g.tokens);
  } finally { clearTimeout(timer); server.close(); server.closeAllConnections(); }
}
