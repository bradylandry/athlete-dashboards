// Liftbook on Supabase: GET only, through PostgREST. Weights in Liftbook are pounds.
import { Time, Units, UserError } from "./common.mjs";
import { ExerciseMap } from "./exercises.mjs";

export class LiftbookClient {
  static PAGE = 500;
  static SELECT = "id,user_id,title,started_at,ended_at,deleted_at,workout_exercises(position,deleted_at,exercises(name,unilateral),sets(set_number,weight,reps,reps_from_failure,completed,set_type,deleted_at))";

  static headers(key) {
    return { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": "athlete-dashboards-importer/1.0" };
  }

  /** Every live workout since 2023. GET only; a write is never sent. */
  static async all({ fetch = globalThis.fetch, url, key, userId, since = "2023-01-01" } = {}) {
    if (!url || !key) throw new UserError("Liftbook skipped: LIFTBOOK_SUPABASE_URL or LIFTBOOK_SUPABASE_READONLY_KEY is not set.");
    const base = String(url).replace(/\/$/, "");
    if (!/^https:\/\//.test(base)) throw new UserError("Liftbook: LIFTBOOK_SUPABASE_URL must be an https address.");
    const out = [];
    for (let offset = 0; ; offset += LiftbookClient.PAGE) {
      const q = new URLSearchParams({
        select: LiftbookClient.SELECT,
        deleted_at: "is.null",
        started_at: `gte.${since}`,
        order: "started_at.asc",
        limit: String(LiftbookClient.PAGE),
        offset: String(offset),
      });
      if (userId) q.set("user_id", `eq.${userId}`);
      let res, body;
      try {
        res = await fetch(`${base}/rest/v1/workouts?${q}`, { method: "GET", redirect: "error", signal: AbortSignal.timeout(60_000), headers: LiftbookClient.headers(key) });
        body = res.ok ? await res.json() : null;
      } catch { throw new UserError("Liftbook: the connection failed."); }
      if (!res.ok) throw new UserError(`Liftbook answered HTTP ${res.status}.`);
      if (!Array.isArray(body)) throw new UserError("Liftbook sent an unexpected workout list.");
      out.push(...body);
      if (body.length < LiftbookClient.PAGE) return out;
      if (offset > 200_000) throw new UserError("Liftbook repeated pages.");
    }
  }
}

export class LiftbookImport {
  static LB_TO_KG = 0.45359237;

  static kgFromLb(v) {
    const n = Units.num(v);
    return n == null || n < 0 ? null : Math.round(n * LiftbookImport.LB_TO_KG * 100) / 100;
  }

  static dateOf(started) {
    const parsed = Time.parse(started);
    if (parsed) return parsed.date;
    const day = String(started || "").slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  }

  static set(s) {
    if (s?.deleted_at || s?.completed === false) return null;
    const reps = Units.num(s?.reps);
    if (reps == null || reps <= 0) return null;
    const warmup = String(s?.set_type || "").toLowerCase() === "warmup";
    const rir = Units.num(s?.reps_from_failure);
    return { kg: LiftbookImport.kgFromLb(s?.weight), reps, warmup, ...(rir != null ? { rir } : {}) };
  }

  static workout(doc) {
    if (!doc?.id || doc.deleted_at) return null;
    const date = LiftbookImport.dateOf(doc.started_at);
    if (!date) throw new UserError("A Liftbook workout is missing a start time.");
    const exercises = [];
    const rows = [...(doc.workout_exercises || [])].filter((e) => !e.deleted_at).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    for (const row of rows) {
      const sets = (row.sets || []).map(LiftbookImport.set).filter(Boolean);
      if (!sets.length) continue;
      exercises.push({ name: ExerciseMap.canonical(row.exercises?.name || row.name), sets });
    }
    if (!exercises.length) return null;
    return { source: "liftbook", id: String(doc.id), date, title: String(doc.title || "Strength").slice(0, 80), exercises };
  }

  static workouts(list) {
    return (list || []).map(LiftbookImport.workout).filter(Boolean);
  }

  static records(list) {
    return LiftbookImport.workouts(list).map((w) => ({ kind: "strength_workout", key: `liftbook|${w.id}`, mode: "replace", value: w }));
  }
}
