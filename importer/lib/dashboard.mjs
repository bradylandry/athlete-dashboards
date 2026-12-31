// Turns the stored records into the files of SCHEMA.md and runs the unchanged build.mjs.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Files, REPO, Sources, Time, UserError } from "./common.mjs";
import { Store } from "./store.mjs";
import { AppleXml, Record } from "./apple.mjs";
import { StrengthSessions } from "./strength.mjs";

export class Merge {
  /** The build refuses a longer night, which would stop every build. */
  static MAX_SLEEP = 1200;

  /** Two recordings of one session: different apps (or Oura and Apple) with mostly the same time. */
  static isSame(a, b) {
    if (a.sport !== b.sport && a.sport !== "Other" && b.sport !== "Other") return false;
    const close = Math.abs(a.start - b.start) <= 60_000 && Math.abs(a.end - b.end) <= 60_000;
    if (close) return true;
    if (a.recorder === b.recorder && a.origin === b.origin) return false; // one app, two sessions
    const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
    return overlap > 0 && overlap >= 0.5 * Math.min(a.end - a.start, b.end - b.start);
  }

  static workouts(list) {
    const rank = (w) => [w.origin === "oura" ? 2 : w.recorder === "oura" ? 1 : 0, Sources.rank(w.recorder)];
    const sorted = [...list].sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1] || a.start - b.start);
    const clusters = [];
    for (const w of sorted) {
      const home = clusters.find((c) => c.some((m) => Merge.isSame(m, w)) && c.every((m) => m.recorder !== w.recorder || m.origin !== w.origin || Merge.isSame(m, w)));
      if (home) home.push(w); else clusters.push([w]);
    }
    // The best recording wins; the others only fill what it does not have.
    return clusters.map((c) => c.slice(1).reduce((out, w) => {
      for (const k of ["km", "avg_hr", "max_hr", "elevation_m"]) out[k] ??= w[k];
      if (out.sport === "Other") out.sport = w.sport;
      return out;
    }, { ...c[0] })).sort((a, b) => a.start - b.start);
  }

  static #group(list) {
    const map = new Map();
    for (const x of list || []) (map.get(x.day) || map.set(x.day, []).get(x.day)).push(x);
    return map;
  }

  /** Apple sleep for one night, from a single source so two trackers are never added up. */
  static appleSleep(segments) {
    const minutes = (list) => (list.length ? Math.round(AppleXml.union(list.map((x) => [x.s, x.e])).reduce((t, [s, e]) => t + e - s, 0) / 6e4) : null);
    const nights = [...new Set(segments.map((x) => x.recorder))].map((recorder) => {
      const mine = segments.filter((x) => x.recorder === recorder), of = (...stages) => mine.filter((x) => stages.includes(x.stage));
      return { recorder, sleep_min: minutes(of("asleep", "core", "deep", "rem")), deep_min: minutes(of("deep")), rem_min: minutes(of("rem")), light_min: minutes(of("core")), awake_min: minutes(of("awake")), staged: of("core", "deep", "rem").length > 0 };
    }).filter((n) => n.sleep_min != null && n.sleep_min <= Merge.MAX_SLEEP);
    nights.sort((a, b) => (a.recorder === "oura") - (b.recorder === "oura") || b.staged - a.staged || b.sleep_min - a.sleep_min);
    if (!nights.length) return null;
    const { recorder, staged, ...night } = nights[0];
    return { ...night, sleep_source: recorder === "oura" ? "Oura via Apple Health" : "Apple Health" };
  }

  static daily(data) {
    const sleep = Merge.#group(data.sleep), oura = Merge.#group((data.oura_sleep || []).filter((x) => ["long_sleep", "sleep", "late_nap"].includes(x.type)));
    const samples = Merge.#group(data.sample), daySamples = Merge.#group(data.daysample);
    const by = (kind) => new Map((data[kind] || []).map((x) => [x.day, x.v]));
    const whole = (kind) => new Map((data[kind] || []).map((x) => [x.day, x]));
    const hae = whole("steps_hae"), xml = whole("steps_xml"), ring = by("oura_steps"), score = by("oura_score_sleep"), readiness = by("oura_score_readiness");
    // Apple's HRV (SDNN) and Oura's (rMSSD) are different measures, so one source is used throughout.
    const ouraHas = (k) => [...oura.values()].some((l) => l.some((x) => x[k] != null));
    const useOura = { hrv: ouraHas("hrv"), rhr: ouraHas("rhr") };
    const days = new Set([sleep, oura, samples, daySamples, hae, xml, ring, score, readiness].flatMap((m) => [...m.keys()]));
    return [...days].sort().map((date) => {
      const row = { date };
      const periods = oura.get(date) || [];
      const total = (k) => { const v = periods.map((p) => p[k]).filter((x) => x != null); return v.length ? Math.round(v.reduce((a, b) => a + b, 0)) : null; };
      // Only a night the ring was worn counts; a nap alone must not replace Apple's night.
      if (periods.some((p) => p.type === "long_sleep" && p.total != null)) {
        if (total("total") <= Merge.MAX_SLEEP) Object.assign(row, { sleep_min: total("total"), deep_min: total("deep"), rem_min: total("rem"), light_min: total("light"), awake_min: total("awake"), sleep_source: "Oura" });
      } else Object.assign(row, Merge.appleSleep(sleep.get(date) || []));
      row.sleep_score = score.get(date);
      row.readiness = readiness.get(date);
      if (row.readiness != null) row.readiness_source = "Oura";
      // The newer of the two Apple totals, so a part day does not outlast a later export. Never a sum.
      const apples = [hae.get(date), xml.get(date)].filter(Boolean).sort((a, b) => (b.seen ?? 0) - (a.seen ?? 0));
      row.steps = apples[0]?.v ?? ring.get(date);
      const main = [...periods].filter((p) => p.type === "long_sleep").sort((a, b) => (b.total || 0) - (a.total || 0))[0];
      const apple = (metric) => {
        const s = (samples.get(date) || []).filter((x) => x.metric === metric).sort((a, b) => a.t - b.t);
        const whole = (daySamples.get(date) || []).find((x) => x.metric === metric);
        // Samples are the finer data, unless the day's value is newer: an export made mid-day holds only part of that day.
        const newer = whole && (whole.seen ?? 0) > s.reduce((t, x) => Math.max(t, x.seen ?? 0), 0);
        if (s.length && !newer) return metric === "weight" ? s.at(-1).v : s.reduce((t, x) => t + x.v, 0) / s.length;
        return whole?.v ?? null;
      };
      for (const metric of ["hrv", "rhr"]) {
        const v = useOura[metric] ? main?.[metric] : apple(metric);
        if (v != null) { row[metric] = Math.round(v); row[`${metric}_source`] = useOura[metric] ? "Oura" : "Apple Health"; }
      }
      const kg = apple("weight");
      if (kg != null) row.weight_kg = Math.round(kg * 100) / 100;
      return row;
    }).filter((row) => Object.entries(row).some(([k, v]) => k !== "date" && v != null));
  }
}

export class Dashboard {
  static ACTIVITY = ["date", "sport", "name", "minutes", "km", "avg_hr", "max_hr", "elevation_m", "start_time"];
  static DAILY = ["date", "rhr", "hrv", "sleep_min", "sleep_score", "deep_min", "rem_min", "light_min", "awake_min", "readiness", "steps", "sleep_source", "readiness_source", "hrv_source", "rhr_source", "weight_kg"];
  // Goals, races and the checklist are deliberately not here.
  static PREFERENCES = ["name", "show_name", "initials", "accent", "tabs"];

  static csv(columns, rows) {
    const cell = (v) => (v == null ? "" : /[",\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    return [columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
  }

  static files(home, today = Time.today()) {
    const data = Store.read(home), since = Time.defaultSince(today), current = (r) => r.date >= since && r.date <= today;
    const activities = Merge.workouts(data.workout || []).map((w) => ({ ...w, name: w.sport, start_time: w.time, km: w.km == null ? null : Math.round(w.km * 1000) / 1000, avg_hr: w.avg_hr == null ? null : Math.round(w.avg_hr), max_hr: w.max_hr == null ? null : Math.round(w.max_hr), elevation_m: w.elevation_m == null ? null : Math.round(w.elevation_m) })).filter(current);
    const daily = Merge.daily(data).filter(current);
    const apple = (data.workout || []).some((w) => w.origin === "apple") || ["sleep", "sample", "daysample", "steps_hae", "steps_xml"].some((k) => data[k]);
    const oura = (data.workout || []).some((w) => w.origin === "oura") || ["oura_sleep", "oura_score_sleep", "oura_score_readiness", "oura_steps"].some((k) => data[k]);
    const sessions = StrengthSessions.fromStore(data.strength_workout || []).filter((s) => s.date <= today);
    const strengthSources = [...new Set(sessions.map((s) => s.source).filter(Boolean))];
    const profile = { pulled_at: today, activity_source: apple && oura ? "Apple Health and Oura" : oura ? "Oura" : "Apple Health" };
    if (sessions.length) profile.strength = { sessions, source: strengthSources.includes("liftbook") && strengthSources.includes("hevy") ? "Liftbook and Hevy" : strengthSources.includes("liftbook") ? "Liftbook" : "Hevy" };
    const prefs = path.join(home, "preferences.json");
    if (fs.existsSync(prefs)) {
      let own;
      try { own = JSON.parse(fs.readFileSync(prefs, "utf8")); } catch { throw new UserError("preferences.json is not valid JSON."); }
      for (const k of Dashboard.PREFERENCES) if (own?.[k] !== undefined) profile[k] = own[k];
    }
    return { activities, daily, profile };
  }

  /** Builds into <home>/dist. If anything fails, the previous page stays as it was. */
  static build(home, which = "today", { today = Time.today(), log = console.log } = {}) {
    const { activities, daily, profile } = Dashboard.files(home, today);
    if (!activities.length) throw new UserError("No workouts imported yet, so there is nothing to build. Import an export or run oura-sync first.");
    const data = Files.privateDir(path.join(home, "data")), dist = Files.privateDir(path.join(home, "dist"));
    const tmp = fs.mkdtempSync(path.join(home, "build-"));
    try {
      const written = { "activities.csv": Dashboard.csv(Dashboard.ACTIVITY, activities), "daily.csv": Dashboard.csv(Dashboard.DAILY, daily), "profile.json": JSON.stringify(profile, null, 2) + "\n" };
      for (const [name, text] of Object.entries(written)) fs.writeFileSync(path.join(tmp, name), text, { mode: 0o600 });
      const photo = path.join(home, "background.jpg");
      if (fs.existsSync(photo)) fs.copyFileSync(photo, path.join(tmp, "background.jpg"));
      try { log(execFileSync(process.execPath, [path.join(REPO, "build.mjs"), which, tmp, path.join(tmp, "out")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd().replaceAll(path.join(tmp, "out"), dist)); }
      catch (e) { throw new UserError(`The build failed, the previous page is unchanged.\n${String(e.stderr || e.message).slice(0, 4000)}`); }
      const [page] = fs.readdirSync(path.join(tmp, "out"));
      for (const name of Object.keys(written)) fs.renameSync(path.join(tmp, name), path.join(data, name));
      fs.chmodSync(path.join(tmp, "out", page), 0o600);
      fs.renameSync(path.join(tmp, "out", page), path.join(dist, page));
      return path.join(dist, page);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
}
