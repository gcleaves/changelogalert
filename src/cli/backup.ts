/**
 * Database backup helpers, run inside the container by deploy/scripts/*.sh.
 *
 *   backup.js snapshot <file>   consistent copy of the live database (VACUUM INTO,
 *                               safe while the app runs), integrity-checked;
 *                               prints the copy's row counts as "table|count"
 *   backup.js counts [file]     row counts of a database (default: DATABASE_PATH)
 *   backup.js schema [file]     schema version of this code, and of the database if it exists
 */
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../config.js";
import { SCHEMA_VERSION } from "../db.js";

function open(file: string): DatabaseSync {
  if (!fs.existsSync(file)) fail(`no database at ${file}`);
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 10000");
  return db;
}

function counts(db: DatabaseSync): string[] {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  return tables.map(({ name }) => {
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM "${name.replaceAll('"', '""')}"`).get() as { n: number };
    return `${name}|${n}`;
  });
}

function fail(msg: string): never {
  console.error(`backup: ${msg}`);
  process.exit(1);
}

const [cmd, arg] = process.argv.slice(2);
const live = loadConfig().databasePath;

switch (cmd) {
  case "snapshot": {
    if (!arg) fail("usage: backup.js snapshot <file>");
    fs.rmSync(arg, { force: true });
    const src = open(live);
    src.prepare("VACUUM INTO ?").run(arg);
    src.close();
    const copy = open(arg);
    const check = copy.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (check.length !== 1 || check[0]!.integrity_check !== "ok") fail(`integrity check failed: ${JSON.stringify(check)}`);
    console.log(counts(copy).join("\n"));
    copy.close();
    break;
  }
  case "counts": {
    const db = open(arg ?? live);
    console.log(counts(db).join("\n"));
    db.close();
    break;
  }
  case "schema": {
    console.log(`code=${SCHEMA_VERSION}`);
    const file = arg ?? live;
    if (fs.existsSync(file)) {
      const db = open(file);
      const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
      console.log(`database=${user_version}`);
      db.close();
    }
    break;
  }
  default:
    fail("usage: backup.js snapshot <file> | counts [file] | schema [file]");
}
