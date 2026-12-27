// All imported records, in one SQLite file (built into Node). Every import is one transaction:
// it is applied completely or not at all, also while the receiver and the daily sync run together.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Files } from "./common.mjs";
import { Record } from "./apple.mjs";

export class Database {
  static open(file, schema) {
    Files.privateFile(file);
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout = 30000; PRAGMA synchronous = FULL; ${schema}`);
    return db;
  }
}

export class Store {
  static #open(home) {
    const db = Database.open(path.join(home, "health.db"), "CREATE TABLE IF NOT EXISTS items (kind TEXT, key TEXT, value TEXT, PRIMARY KEY (kind, key));");
    try { Store.#renameSports(db); } catch (e) { db.close(); throw e; }
    return db;
  }

  /** Workouts stored under an earlier name of their sport move to the current one, merging with any twin. */
  static #renameSports(db) {
    const outdated = () => db.prepare("SELECT key, value FROM items WHERE kind = 'workout'").all()
      .map((r) => ({ key: r.key, value: JSON.parse(r.value) })).filter((r) => Record.sport(r.value.sport) !== r.value.sport);
    if (!outdated().length) return;
    const get = db.prepare("SELECT value FROM items WHERE kind = 'workout' AND key = ?");
    const remove = db.prepare("DELETE FROM items WHERE kind = 'workout' AND key = ?");
    const put = db.prepare("INSERT INTO items VALUES ('workout', ?, ?) ON CONFLICT (kind, key) DO UPDATE SET value = excluded.value");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const { key, value } of outdated()) { // read again: another process may have done it
        const sport = Record.sport(value.sport);
        // Apple keys end in the sport; Oura keys are its own IDs and stay.
        const next = value.origin === "apple" ? [value.recorder, value.start, value.end, sport].join("|") : key;
        const twin = next === key ? null : get.get(next);
        remove.run(key);
        put.run(next, JSON.stringify({ ...value, ...(twin ? Store.#present(JSON.parse(twin.value)) : {}), sport }));
      }
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  static #present(value) { return Object.fromEntries(Object.entries(value).filter(([, v]) => v != null)); }
  /**
   * records: [{kind, key, value, mode}]. Importing the same record again changes nothing.
   * mode "merge" (default): new fields win, but a missing field keeps the old one.
   * mode "replace": the new value wins. mode "max": the larger value.v wins (day totals).
   */
  static apply(home, records) {
    const db = Store.#open(home);
    try {
      const get = db.prepare("SELECT value FROM items WHERE kind = ? AND key = ?");
      const put = db.prepare("INSERT INTO items VALUES (?, ?, ?) ON CONFLICT (kind, key) DO UPDATE SET value = excluded.value");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const { kind, key, value, mode = "merge" } of records) {
          const row = mode === "replace" ? null : get.get(kind, key);
          let next = value;
          if (row) {
            const old = JSON.parse(row.value);
            next = mode === "max" ? (old.v > value.v ? old : value) : { ...old, ...Store.#present(value) };
            if (old.seen > next.seen) next.seen = old.seen; // an older export does not make a sample older
          }
          put.run(kind, key, JSON.stringify(next));
        }
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    } finally { db.close(); }
    return records.length;
  }
  /** Everything, as {kind: [values]}, read in one consistent statement. */
  static read(home) {
    const db = Store.#open(home);
    try {
      const out = {};
      for (const r of db.prepare("SELECT kind, value FROM items ORDER BY kind, key").iterate()) (out[r.kind] ||= []).push(JSON.parse(r.value));
      return out;
    } finally { db.close(); }
  }
}
