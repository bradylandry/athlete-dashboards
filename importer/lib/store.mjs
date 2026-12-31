// All imported records, in one SQLite file (built into Node). Every import is one transaction:
// it is applied completely or not at all, also while the receiver and the daily sync run together.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Files } from "./common.mjs";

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
    return Database.open(path.join(home, "health.db"), "CREATE TABLE IF NOT EXISTS items (kind TEXT, key TEXT, value TEXT, PRIMARY KEY (kind, key));");
  }

  static #present(value) { return Object.fromEntries(Object.entries(value).filter(([, v]) => v != null)); }
  /**
   * records: [{kind, key, value, mode}]. Importing the same record again changes nothing.
   * mode "merge" (default): new fields win, but a missing field keeps the old one.
   * mode "replace": the new value wins. mode "max": the larger value.v wins (day totals).
   * mode "newer": the value with the later `seen` wins (daily values).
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
            next = mode === "max" ? (old.v > value.v ? old : value) : mode === "newer" ? (old.seen > value.seen ? old : value) : { ...old, ...Store.#present(value) };
            if (old.seen > (next.seen ?? 0)) next.seen = old.seen; // an older export does not make a record older
          }
          put.run(kind, key, JSON.stringify(next));
        }
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    } finally { db.close(); }
    return records.length;
  }
  /**
   * Replace every strength_workout for one source in a single transaction.
   * An empty replacement is refused when that source already has rows, unless allowEmpty is set.
   */
  static replaceStrengthSource(home, source, records, { allowEmpty = false } = {}) {
    const db = Store.#open(home);
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const existing = [...db.prepare("SELECT key, value FROM items WHERE kind = ?").iterate("strength_workout")]
          .filter((r) => JSON.parse(r.value).source === source);
        if (!records.length && existing.length && !allowEmpty) {
          throw Object.assign(new Error(`${source}: the fetch left no usable workouts, so the stored sessions were kept. Pass --allow-empty-strength to clear them.`), { code: "EMPTY_STRENGTH" });
        }
        const del = db.prepare("DELETE FROM items WHERE kind = ? AND key = ?");
        for (const row of existing) del.run("strength_workout", row.key);
        const put = db.prepare("INSERT INTO items VALUES (?, ?, ?) ON CONFLICT (kind, key) DO UPDATE SET value = excluded.value");
        for (const { kind, key, value } of records) put.run(kind, key, JSON.stringify(value));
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
