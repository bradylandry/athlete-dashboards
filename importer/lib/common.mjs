// Small shared helpers: private files, times, units, source names.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** A problem the user can fix. The message is safe to show: no tokens, no health values. */
export class UserError extends Error {}

export class Files {
  /** The private folder for data and secrets. Never inside the (public) repository. */
  static home(explicit) {
    const dir = path.resolve(explicit || process.env.ATHLETE_HOME || path.join(os.homedir(), "Library", "Application Support", "athlete-dashboards"));
    // checked before anything is created or its permissions changed; symlinks are followed
    let existing = dir;
    while (!fs.existsSync(existing)) existing = path.dirname(existing);
    if (Files.isWithin(fs.realpathSync(existing), REPO)) throw new UserError("The data folder must be outside the repository, which is public.");
    // never take over a folder that holds other things: its permissions would change
    if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, Files.MARKER)) && fs.readdirSync(dir).some((n) => n !== ".DS_Store")) {
      throw new UserError("That folder already holds other files. Give a new or empty folder as the data folder.");
    }
    Files.privateDir(dir);
    Files.privateFile(path.join(dir, Files.MARKER));
    return dir;
  }
  /** Marks a folder as this importer's own. */
  static MARKER = ".athlete-dashboards";
  /**
   * Whether an existing path is the folder or inside it. Compares the folders themselves, not their
   * names: on a Mac's disk, differently capitalized paths lead to the same place.
   */
  static isWithin(existing, folder) {
    const target = fs.statSync(folder, { bigint: true });
    for (let at = existing; ; at = path.dirname(at)) {
      const here = fs.statSync(at, { bigint: true });
      if (here.dev === target.dev && here.ino === target.ino) return true;
      if (path.dirname(at) === at) return false;
    }
  }
  static privateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return dir;
  }
  /** Creates an empty 0600 file if there is none, so nothing is ever readable by others. */
  static privateFile(file) {
    fs.closeSync(fs.openSync(file, "a", 0o600));
    fs.chmodSync(file, 0o600);
    return file;
  }
  static writeAtomic(file, content) {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const fd = fs.openSync(tmp, "w", 0o600);
      try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      throw new UserError(`Could not save ${path.basename(file)}.`);
    }
    try {
      const dir = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } catch {}
  }
}

export class Time {
  static DAY = 864e5;
  /** "2026-01-31 07:00:00 -0800" (Apple, Health Auto Export) or ISO 8601 with offset (Oura). */
  static parse(value) {
    const m = typeof value === "string" && value.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:\s*([AaPp])\.?[Mm]\.?)?\s*(Z|[+-]\d{2}:?\d{2})$/);
    if (!m) return null;
    const [, date, h, min, sec = "00", ap, zone] = m;
    const hour = ap ? (+h % 12) + (ap.toLowerCase() === "p" ? 12 : 0) : +h;
    const offset = zone === "Z" ? 0 : (zone[0] === "-" ? -1 : 1) * (+zone.slice(1, 3) * 60 + +zone.slice(-2));
    const utc = Date.parse(`${date}T00:00:00Z`);
    if (Number.isNaN(utc) || new Date(utc).toISOString().slice(0, 10) !== date || hour > 23 || +min > 59 || +sec > 59) return null;
    return { ms: utc + ((hour * 60 + +min - offset) * 60 + +sec) * 1000, date, time: `${String(hour).padStart(2, "0")}:${min}`, offset };
  }
  static localDate(ms, offsetMinutes) { return new Date(ms + offsetMinutes * 6e4).toISOString().slice(0, 10); }
  /** Session calendar day in America/Chicago, from the UTC instant. */
  static chicagoDate(ms) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  }
  /** A night belongs to the day you wake up. Sleep that ends after 18:00 counts for the next day. */
  static sleepDay(end) { return Time.localDate(end.ms + 6 * 36e5, end.offset); }
  static today(now = new Date()) { return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`; }
  static addDays(date, n) { return new Date(Date.parse(date + "T00:00:00Z") + n * Time.DAY).toISOString().slice(0, 10); }
  /** Older data is not imported: the dashboards never use it. */
  static defaultSince(today = Time.today()) { return `${+today.slice(0, 4) - 1}-01-01`; }
}

export class Units {
  static #factors = {
    km: { km: 1, m: 0.001, mi: 1.609344, yd: 0.0009144, ft: 0.0003048 },
    m: { m: 1, cm: 0.01, km: 1000, ft: 0.3048, mi: 1609.344, yd: 0.9144 },
    kg: { kg: 1, g: 0.001, lb: 0.45359237, lbs: 0.45359237, st: 6.35029318 },
    min: { min: 1, s: 1 / 60, sec: 1 / 60, hr: 60, h: 60 },
  };
  /** A finite number, or null. Real zeros stay zero. */
  static num(v) {
    if (typeof v === "string" && v.trim() !== "") v = Number(v);
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  }
  /** Converts to the target unit. An unknown unit gives null, never a guess. */
  static convert(value, unit, to) {
    const n = Units.num(value), f = Units.#factors[to]?.[String(unit).trim()];
    return n == null || f == null ? null : n * f;
  }
}

export class Sources {
  /** Reduces a source name to what deduplication needs. Device names often contain a person's name. */
  static recorder(name) {
    const s = String(name || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!s) return "unknown";
    if (s.includes("|")) { const parts = [...new Set(s.split("|").map(Sources.recorder))]; return parts.length === 1 ? parts[0] : "mixed"; }
    if (/\boura\b/.test(s)) return "oura";
    if (s.includes("watch")) return "watch";
    if (s.includes("iphone")) return "iphone";
    return s;
  }
  static rank(recorder) { return recorder === "watch" ? 0 : recorder === "iphone" ? 1 : recorder === "oura" ? 3 : 2; }
}
