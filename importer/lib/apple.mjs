// Apple Health, from two places: Health Auto Export JSON, and Apple's own export.zip / export.xml.
// Both produce the same records, so importing both never counts anything twice.
// GPS routes, device names, heart-rate series and metadata we do not need are never stored.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { sportOf } from "../../lib/load.mjs";
import { Sources, Time, Units, UserError } from "./common.mjs";

export class Record {
  static RANGE = { hrv: [3, 300], rhr: [25, 130], weight: [30, 250], avg_hr: [30, 230], max_hr: [30, 240], km: [0, 1000], elevation_m: [0, 20000], minutes: [0, 2880] };
  /** A value the build would refuse is left empty. */
  static inRange(field, v) { const r = Record.RANGE[field]; return v == null || v < r[0] || v > r[1] ? null : v; }

  /** One name per activity: Apple's export, Health Auto Export and Oura spell some of them differently. */
  static sport(type) {
    const t = String(type || "").replace(/^HKWorkoutActivityType/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").replace(/\s*&\s*/g, " and ").trim();
    if (/high ?intensity ?interval/i.test(t)) return "HIIT";
    if (/^((outdoor|indoor) )?walk(ing)?$/i.test(t)) return "Walking";
    if (/^stairs?( ?(climbing|climber|stepper|stepping))?$/i.test(t)) return "Stair climbing";
    if (/^((outdoor|indoor) )?(row|rower|rowing)$/i.test(t)) return "Rowing";
    if (/^((outdoor|indoor) )?hik(e|ing)$/i.test(t)) return "Hiking";
    return sportOf(t);
  }

  static workout({ origin, key, recorder, start, end, type, minutes, km, avg_hr, max_hr, elevation_m }) {
    if (!start || !end || end.ms < start.ms) throw new UserError("A workout has a missing or invalid start or end time.");
    const sport = Record.sport(type), min = Record.inRange("minutes", minutes ?? (end.ms - start.ms) / 6e4);
    if (min == null) return null;
    const value = { origin, recorder, start: start.ms, end: end.ms, date: start.date, time: start.time, sport, minutes: Math.round(min * 100) / 100,
      km: Record.inRange("km", km), avg_hr: Record.inRange("avg_hr", avg_hr), max_hr: Record.inRange("max_hr", max_hr), elevation_m: Record.inRange("elevation_m", elevation_m) };
    return { kind: "workout", key: key || [recorder, start.ms, end.ms, sport].join("|"), value, mode: key ? "replace" : "merge" };
  }

  static sleep(recorder, stage, start, end) {
    if (!start || !end || end.ms < start.ms) throw new UserError("A sleep entry has a missing or invalid time.");
    return { kind: "sleep", key: [recorder, start.ms, end.ms, stage].join("|"), value: { day: Time.sleepDay(end), recorder, stage, s: start.ms, e: end.ms } };
  }

  /** `seen` is how recent the source is: when an export was made, or when an upload arrived. */
  static sample(metric, recorder, at, v, seen) {
    return { kind: "sample", key: [metric, recorder, at.ms].join("|"), value: { day: at.date, metric, t: at.ms, v, ...(seen ? { seen } : {}) } };
  }

  static stage(value) {
    const s = String(value || "").replace(/^HKCategoryValueSleepAnalysis/, "").replace(/[\s_]/g, "").toLowerCase();
    return { awake: "awake", asleep: "asleep", unspecified: "asleep", asleepunspecified: "asleep", core: "core", asleepcore: "core", deep: "deep", asleepdeep: "deep", rem: "rem", asleeprem: "rem", inbed: "inbed" }[s] || null;
  }
}

export class HealthAutoExport {
  static METRICS = { step_count: "steps", sleep_analysis: "sleep", heart_rate_variability: "hrv", resting_heart_rate: "rhr", weight_body_mass: "weight", body_mass: "weight", weight: "weight" };

  /** Turns one payload into records. Throws on anything malformed, so nothing is half imported. */
  static parse(payload, { since = Time.defaultSince(), now = Date.now() } = {}) {
    const data = payload?.data;
    const list = (v) => { if (v === undefined) return []; if (!Array.isArray(v)) throw new UserError("This is not a Health Auto Export JSON file."); return v; };
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new UserError("This is not a Health Auto Export JSON file.");
    const out = [], steps = new Map();
    for (const metric of list(data.metrics)) {
      const kind = HealthAutoExport.METRICS[metric?.name];
      if (!kind) continue;
      for (const p of list(metric.data)) {
        const at = Time.parse(p?.date ?? p?.startDate);
        if (!at) throw new UserError(`A ${metric.name} entry has no valid date.`);
        if (at.date < since) continue;
        const recorder = Sources.recorder(p.source);
        if (kind === "sleep") {
          if (p.totalSleep !== undefined) throw new UserError('Sleep arrived summarized. In that Health Auto Export automation, turn "Summarize Data" off.');
          const stage = Record.stage(p.value);
          if (stage && stage !== "inbed") out.push(Record.sleep(recorder, stage, Time.parse(p.startDate ?? p.start ?? p.date), Time.parse(p.endDate ?? p.end)));
          continue;
        }
        if (p.qty === undefined || p.qty === null) continue;
        let v = Units.num(p.qty);
        if (v == null || v < 0) throw new UserError(`A ${metric.name} entry has an invalid value.`);
        if (recorder === "oura") continue; // Oura's numbers come straight from Oura
        const summarized = at.time === "00:00";
        if (kind === "steps") {
          // Only Apple Health's own day totals are safe: raw step samples carry no end time, so overlaps cannot be removed.
          if (!summarized) throw new UserError('Steps must be day totals: turn "Summarize Data" on and set Time Grouping to Day.');
          steps.set(at.date, Math.max(v, steps.get(at.date) ?? 0)); // never add two sources together
          continue;
        }
        if (kind === "weight") v = Units.convert(v, metric.units, "kg");
        v = Record.inRange(kind, v);
        if (v == null) continue;
        out.push(summarized ? { kind: "daysample", key: `${kind}|${at.date}`, value: { day: at.date, metric: kind, v, seen: now }, mode: "replace" } : Record.sample(kind, recorder, at, v, now));
      }
    }
    for (const [day, v] of steps) out.push({ kind: "steps_hae", key: day, value: { day, v: Math.round(v), seen: now }, mode: "max" });
    for (const w of list(data.workouts)) {
      const start = Time.parse(w?.start), end = Time.parse(w?.end);
      if (!w?.name || !start || !end) throw new UserError("A workout has no name, start or end.");
      if (start.date < since) continue;
      const q = (o, to) => (o ? Units.convert(o.qty, o.units, to) : null);
      const rec = Record.workout({ origin: "apple", recorder: Sources.recorder(w.source?.name), start, end, type: w.name,
        minutes: w.duration == null ? null : Units.convert(w.duration, "s", "min"), km: q(w.distance, "km"),
        avg_hr: Units.num(w.avgHeartRate?.qty ?? w.heartRate?.avg?.qty), max_hr: Units.num(w.maxHeartRate?.qty ?? w.heartRate?.max?.qty), elevation_m: q(w.elevationUp, "m") });
      if (rec) out.push(rec);
    }
    return out;
  }
}

export class AppleXml {
  static #entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  static decode(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] !== "#") return AppleXml.#entities[e] ?? m;
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1);
      return n <= 0x10ffff ? String.fromCodePoint(n) : m;
    });
  }
  static attrs(s) {
    const o = {};
    for (const m of s.matchAll(/([\w:.-]+)="([^"]*)"/g)) o[m[1]] = AppleXml.decode(m[2]);
    return o;
  }

  /** Reads the XML as a stream (exports are often larger than memory should hold). */
  static async parse(chunks, { since = Time.defaultSince() } = {}) {
    const out = [], steps = new Map();
    let buffer = "", workout = null, opened = false, closed = false, exported;
    const tag = /<(\/?)(HealthData|ExportDate|Record|Workout|WorkoutStatistics|MetadataEntry)(?=[\s/>])((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>/g;
    const finish = () => { const rec = AppleXml.#workout(workout); if (rec) out.push(rec); workout = null; };
    const handle = (text) => {
      for (const [, closing, name, raw, selfClosing] of text.matchAll(tag)) {
        if (name === "HealthData") { if (closing) closed = true; else opened = true; }
        else if (closing) { if (name === "Workout" && workout) finish(); }
        else if (name === "ExportDate") exported = Time.parse(AppleXml.attrs(raw).value)?.ms;
        else if (name === "Record") AppleXml.#record(AppleXml.attrs(raw), since, out, steps);
        else if (name === "Workout") {
          const a = AppleXml.attrs(raw);
          workout = { a, stats: {}, meta: {}, skip: !(a.startDate >= since) };
          if (selfClosing) finish();
        } else if (workout) {
          const a = AppleXml.attrs(raw);
          if (name === "WorkoutStatistics") workout.stats[a.type] = a; else workout.meta[a.key] = a.value;
        }
      }
    };
    for await (const chunk of chunks) {
      buffer += chunk;
      const cut = buffer.lastIndexOf("<"); // a raw "<" cannot occur inside a value, so everything before it is whole
      if (cut > 0) { handle(buffer.slice(0, cut)); buffer = buffer.slice(cut); }
      if (buffer.length > 5e6) throw new UserError("This does not look like an Apple Health export.");
    }
    handle(buffer);
    if (!opened || !closed) throw new UserError("The Apple Health export is incomplete or is not export.xml. Nothing was imported.");
    if (exported) for (const r of out) if (r.kind === "sample") r.value.seen = exported;
    for (const [day, list] of steps) {
      const total = AppleXml.dayTotal(list);
      out.push({ kind: "steps_xml", key: day, value: { day, v: total, ...(exported ? { seen: exported } : {}) }, mode: "max" });
    }
    return out;
  }

  static #record(a, since, out, steps) {
    const type = a.type;
    const kind = { HKQuantityTypeIdentifierStepCount: "steps", HKCategoryTypeIdentifierSleepAnalysis: "sleep", HKQuantityTypeIdentifierHeartRateVariabilitySDNN: "hrv", HKQuantityTypeIdentifierRestingHeartRate: "rhr", HKQuantityTypeIdentifierBodyMass: "weight" }[type];
    if (!kind || !(a.startDate >= since)) return;
    const start = Time.parse(a.startDate), end = Time.parse(a.endDate), recorder = Sources.recorder(a.sourceName);
    if (!start || !end) throw new UserError("The export has an entry with an invalid date. Nothing was imported.");
    if (kind === "sleep") {
      const stage = Record.stage(a.value);
      if (stage && stage !== "inbed") out.push(Record.sleep(recorder, stage, start, end));
      return;
    }
    if (recorder === "oura") return;
    let v = Units.num(a.value);
    if (v == null || v < 0) return;
    if (kind === "steps") {
      if (!steps.has(start.date)) steps.set(start.date, []);
      steps.get(start.date).push({ recorder, s: start.ms, e: end.ms, v });
      return;
    }
    if (kind === "weight") v = Units.convert(v, a.unit, "kg");
    v = Record.inRange(kind, v);
    if (v != null) out.push(Record.sample(kind, recorder, start, v));
  }

  /**
   * iPhone and Watch both count the same steps. Take the Watch first, then add another source's
   * samples only where less than half of their time is already covered.
   */
  static dayTotal(samples) {
    const unique = [...new Map(samples.map((x) => [`${x.recorder}|${x.s}|${x.e}|${x.v}`, x])).values()];
    const sources = [...new Set(unique.map((x) => x.recorder))].sort((a, b) => Sources.rank(a) - Sources.rank(b) || a.localeCompare(b));
    let covered = [], total = 0;
    for (const source of sources) {
      const mine = unique.filter((x) => x.recorder === source);
      for (const x of mine) {
        const overlap = covered.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(e, x.e) - Math.max(s, x.s)), 0);
        const inside = x.e === x.s && covered.some(([s, e]) => x.s >= s && x.s <= e);
        if (!inside && !(overlap > (x.e - x.s) / 2)) total += x.v;
      }
      covered = AppleXml.union([...covered, ...mine.map((x) => [x.s, x.e])]);
    }
    return Math.round(total);
  }

  static union(intervals) {
    const out = [];
    for (const [s, e] of [...intervals].sort((a, b) => a[0] - b[0])) {
      const last = out.at(-1);
      if (last && s <= last[1]) last[1] = Math.max(last[1], e); else out.push([s, e]);
    }
    return out;
  }

  static #workout({ a, stats, meta, skip }) {
    if (skip) return null;
    const stat = (id) => stats[`HKQuantityTypeIdentifier${id}`];
    const distance = Object.keys(stats).find((k) => /Identifier(Distance)/.test(k));
    const hr = stat("HeartRate"), elev = String(meta.HKElevationAscended || "").split(" ");
    return Record.workout({ origin: "apple", recorder: Sources.recorder(a.sourceName), start: Time.parse(a.startDate), end: Time.parse(a.endDate), type: a.workoutActivityType,
      minutes: Units.convert(a.duration, a.durationUnit, "min"),
      km: distance ? Units.convert(stats[distance].sum, stats[distance].unit, "km") : Units.convert(a.totalDistance, a.totalDistanceUnit, "km"),
      avg_hr: Units.num(hr?.average), max_hr: Units.num(hr?.maximum), elevation_m: Units.convert(elev[0], elev[1], "m") });
  }
}

export class ExportFile {
  /** Reads export.zip, export.xml or a Health Auto Export .json file into records. */
  static async parse(file, options) {
    const full = path.resolve(file);
    if (!fs.existsSync(full)) throw new UserError("That file does not exist.");
    const ext = path.extname(full).toLowerCase();
    if (ext === ".json") {
      let payload;
      try { payload = JSON.parse(fs.readFileSync(full, "utf8")); } catch { throw new UserError("The file is not valid JSON."); }
      return HealthAutoExport.parse(payload, { now: fs.statSync(full).mtimeMs, ...options }); // a saved file is as old as it is
    }
    if (ext === ".xml") return AppleXml.parse(fs.createReadStream(full, { encoding: "utf8" }), options);
    if (ext !== ".zip") throw new UserError("Give export.zip, export.xml or a Health Auto Export .json file.");
    // unzip ships with macOS. The XML is streamed and never written to disk.
    const names = (await ExportFile.#unzip(["-Z1", full])).split("\n").filter((n) => /^[^/]+\/[^/]+\.xml$/.test(n) && !n.endsWith("export_cda.xml"));
    const entry = names.find((n) => n.endsWith("/export.xml")) || (names.length === 1 ? names[0] : null);
    if (!entry) throw new UserError("There is no export.xml in that zip.");
    const child = spawn("unzip", ["-p", full, entry.replace(/[[\]*?\\]/g, "\\$&")], { stdio: ["ignore", "pipe", "ignore"] });
    const done = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
    child.stdout.setEncoding("utf8");
    try {
      const records = await AppleXml.parse(child.stdout, options);
      if (await done !== 0) throw new UserError("The zip file is damaged. Nothing was imported.");
      return records;
    } finally { child.kill(); }
  }
  static async #unzip(args) {
    const child = spawn("unzip", args, { stdio: ["ignore", "pipe", "ignore"] });
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { text += d; });
    const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
    if (code !== 0) throw new UserError("The zip file could not be read. Nothing was imported.");
    return text;
  }
}
