import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { rmSync } from "node:fs";
import { fileStore, signIn, TOKEN_FILE } from "./robinhood-auth.ts";
if (process.argv.includes("--out")) { rmSync(TOKEN_FILE, { force: true }); console.log("Signed out here. To end it on Robinhood's side too, disconnect zerodte in the app's agent settings."); process.exit(); }
const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  let paste!: (s: string) => void;
  await signIn(fileStore(), (url) => {
    console.log(`Sign in on Robinhood's own page. The bot never sees your password.\n\n${url}\n`);
    if (process.platform === "darwin") execFile("open", [url], () => {}); else if (process.platform === "linux" && process.env.DISPLAY) execFile("xdg-open", [url], () => {});
    rl.question("Bot on another machine? Sign in from any browser, then paste the address of the page that fails to load: ").then((s) => s.trim() && paste(s)).catch(() => {});
  }, new Promise((r) => (paste = r)));
  console.log("\nSigned in. Now run: npm run check");
} catch (e) { console.error(`\n${e instanceof Error ? e.message : e}`); process.exitCode = 1; }
rl.close(); process.stdin.unref?.();
