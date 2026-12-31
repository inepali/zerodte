// The database: one SQLite file, using what is built into Node. The Robinhood sign-in is kept out of it, so a copy or backup never contains it.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DATA = process.env.DATA_DIR || "data";
const SCHEMA = [`
  CREATE TABLE journal (id INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, ref TEXT, data TEXT NOT NULL CHECK (json_valid(data)));
  CREATE INDEX journal_event ON journal (event, id);
  CREATE INDEX journal_ref ON journal (ref, id) WHERE ref IS NOT NULL;
  CREATE TABLE days (date TEXT PRIMARY KEY, saved_at TEXT NOT NULL, state TEXT NOT NULL CHECK (json_valid(state)));
  -- Your real trades, one row each, from the last thing recorded about them.
  CREATE VIEW trades AS
    SELECT t.ref AS id, json_extract(t.data, '$.date') AS date, json_extract(t.data, '$.symbol') AS symbol, json_extract(t.data, '$.strategy') AS strategy,
      json_extract(t.data, '$.contracts') AS contracts, json_extract(t.data, '$.credit') AS credit,
      CASE WHEN l.event = 'trade_close' THEN json_extract(t.data, '$.debit') END AS debit,
      CASE WHEN l.event = 'trade_close' THEN round(json_extract(t.data, '$.pnl'), 2) END AS pnl,
      CASE WHEN l.event = 'trade_close' THEN 'closed' ELSE 'open' END AS status, l.at AS updated_at
    FROM (SELECT ref, max(id) AS last, max(CASE WHEN event <> 'trade_reopen' THEN id END) AS full FROM journal
      WHERE event IN ('trade_open', 'trade_fix', 'trade_close', 'trade_reopen', 'trade_remove') GROUP BY ref) g
    JOIN journal l ON l.id = g.last JOIN journal t ON t.id = g.full WHERE l.event <> 'trade_remove';
`];

export interface Row { event: string; at: string; [k: string]: unknown }
export function openDb(dir = DATA) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "zerodte.db"));
  // FULL: once a save returns it survives a power cut. "An order is about to be sent" relies on that.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
  const tx = (f: () => void) => { db.exec("BEGIN IMMEDIATE"); try { f(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } };
  const version = () => (db.prepare("PRAGMA user_version").get() as any).user_version as number;
  if (version() > SCHEMA.length) throw new Error("This database is from a newer version of zerodte.");
  if (version() < SCHEMA.length) tx(() => { for (let v = version(); v < SCHEMA.length; v++) db.exec(`${SCHEMA[v]}; PRAGMA user_version = ${v + 1}`); });

  const add = db.prepare("INSERT INTO journal (at, event, ref, data) VALUES (?, ?, ?, ?)"), all = db.prepare("SELECT at, event, data FROM journal ORDER BY id"), newest = db.prepare("SELECT max(id) AS n FROM journal");
  const put = db.prepare("INSERT INTO days (date, saved_at, state) VALUES (?, ?, ?) ON CONFLICT (date) DO UPDATE SET saved_at = excluded.saved_at, state = excluded.state");
  const latest = db.prepare("SELECT date, state FROM days WHERE date <= ? ORDER BY date DESC LIMIT 1");
  const self = {
    append(event: string, data: object, at: string) { const ref = (data as any).id; add.run(at, event, typeof ref === "string" ? ref : null, JSON.stringify(data)); },
    rows: (): Row[] => all.all().map((r: any) => ({ ...JSON.parse(r.data), event: r.event, at: r.at })),
    size: () => ((newest.get() as any).n ?? 0) as number,
    saveDay(date: string, state: object) { put.run(date, new Date().toISOString(), JSON.stringify(state)); },
    /** The given day, or the last one before it. */
    lastDay: (date: string): any => { const r = latest.get(date) as any; return r ? JSON.parse(r.state) : null; },
    trades: () => db.prepare("SELECT * FROM trades ORDER BY id").all(),
    /** A complete copy, safe to take while running. Keeps the newest ones. */
    backup(date: string, keep = 14): boolean {
      const to = join(dir, "backups"), file = join(to, `zerodte-${date}.db`);
      if (existsSync(file)) return false;
      mkdirSync(to, { recursive: true }); rmSync(file + ".tmp", { force: true });
      db.prepare("VACUUM INTO ?").run(file + ".tmp"); renameSync(file + ".tmp", file);
      readdirSync(to).filter((f) => /^zerodte-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -keep).forEach((f) => rmSync(join(to, f)));
      return true;
    },
    close: () => db.close(),
  };
  importFiles(dir, self, tx);
  return self;
}
/** Brings over the files earlier versions kept, once. They are renamed, not deleted. */
function importFiles(dir: string, db: { append(e: string, d: object, at: string): void; saveDay(d: string, s: object): void; size(): number }, tx: (f: () => void) => void) {
  const journal = join(dir, "journal.jsonl"), state = join(dir, "state.json"), files = [journal, state].filter((f) => existsSync(f));
  if (!files.length || db.size()) return;
  tx(() => {
    if (existsSync(journal)) for (const l of readFileSync(journal, "utf8").split("\n")) {
      let r: any; try { r = JSON.parse(l); } catch { continue; } // blank, or cut short by a crash
      const { event, at, ...data } = r; if (event) db.append(event, data, at ?? "");
    }
    if (existsSync(state)) { const s = JSON.parse(readFileSync(state, "utf8")); db.saveDay(s.date, s); }
  });
  for (const f of files) renameSync(f, f + ".imported");
  console.log("Moved your earlier records into the database.");
}
