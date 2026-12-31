// Hevy public API: GET workouts only. The key comes from HEVY_API_KEY and is never logged.
import { Time, Units, UserError } from "./common.mjs";
import { ExerciseMap } from "./exercises.mjs";

export class HevyClient {
  static API = "https://api.hevyapp.com/v1/workouts";
  static PAGE_SIZE = 10;
  static AGENT = "athlete-dashboards-importer/1.0";

  static async all({ fetch = globalThis.fetch, key, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    if (!key) throw new UserError("Hevy skipped: HEVY_API_KEY is not set.");
    const out = [];
    let page = 1, pages = 1, retries = 0;
    while (page <= pages) {
      const url = `${HevyClient.API}?${new URLSearchParams({ page: String(page), pageSize: String(HevyClient.PAGE_SIZE) })}`;
      let res, body;
      try {
        res = await fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(60_000), headers: { "api-key": key, "User-Agent": HevyClient.AGENT } });
        body = res.ok ? await res.json() : null;
      } catch { throw new UserError("Hevy: the connection failed."); }
      if (res.status === 429 && retries++ < 3) { await sleep(Math.min(300, Number(res.headers?.get("retry-after")) || 60) * 1000); continue; }
      if (!res.ok) throw new UserError(`Hevy answered HTTP ${res.status}.`);
      if (!Array.isArray(body?.workouts) || body.page_count == null || body.page_count < 0) throw new UserError("Hevy sent an unexpected workout list.");
      if (body.page_count === 0) {
        if (page > 1) throw new UserError("Hevy sent an unexpected workout list.");
        return out;
      }
      out.push(...body.workouts);
      pages = body.page_count;
      page++;
      retries = 0;
      if (page > 10_000) throw new UserError("Hevy repeated pages.");
    }
    return out;
  }
}

export class HevyImport {
  static kg(v) {
    const n = Units.num(v);
    return n == null || n < 0 ? null : Math.round(n * 100) / 100;
  }

  static set(s) {
    const reps = Units.num(s?.reps), kg = HevyImport.kg(s?.weight_kg);
    if (reps == null || reps <= 0) return null;
    const warmup = String(s?.type || "").toLowerCase() === "warmup";
    const rpe = Units.num(s?.rpe);
    return { kg, reps, warmup, ...(s?.rir != null && Units.num(s.rir) != null ? { rir: Units.num(s.rir) } : {}), ...(rpe != null ? { rpe } : {}) };
  }

  static workout(doc) {
    const start = Time.parse(doc?.start_time), parsedEnd = Time.parse(doc?.end_time);
    if (!doc?.id || !start) throw new UserError("A Hevy workout is missing an id or start time.");
    const open = !parsedEnd || parsedEnd.ms === start.ms;
    const end = open ? { ms: start.ms + 3 * 60 * 60 * 1000 } : parsedEnd;
    const exercises = [];
    for (const ex of doc.exercises || []) {
      const raw = ex.title || ex.name;
      if (!ExerciseMap.normalize(raw)) continue;
      const sets = (ex.sets || []).map(HevyImport.set).filter(Boolean);
      if (!sets.length) continue;
      exercises.push({ name: ExerciseMap.canonical(raw), raw, sets });
    }
    if (!exercises.length) return null;
    return { source: "hevy", id: String(doc.id), date: Time.chicagoDate(start.ms), start: start.ms, end: end.ms, open, title: String(doc.title || "Strength").slice(0, 80), exercises };
  }

  static workouts(list) {
    return (list || []).map(HevyImport.workout).filter(Boolean);
  }

  static records(list) {
    return HevyImport.workouts(list).map((w) => ({ kind: "strength_workout", key: `hevy|${w.id}`, mode: "replace", value: w }));
  }
}
