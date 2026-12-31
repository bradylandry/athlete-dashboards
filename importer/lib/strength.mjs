// Strength math and the Hevy/Liftbook merge. Epley: e1RM = weight × (1 + reps/30);
// a 1-rep set is the weight itself. Sets over 12 reps are left out of the estimate.
import { ExerciseMap } from "./exercises.mjs";

export class StrengthMath {
  static EPLEY_MAX_REPS = 12;
  static MAIN = ExerciseMap.MAIN;

  static epley(kg, reps) {
    if (!(kg > 0) || !(reps > 0) || reps > StrengthMath.EPLEY_MAX_REPS) return null;
    const v = reps === 1 ? kg : kg * (1 + reps / 30);
    return Math.round(v * 10) / 10;
  }

  /** Working-set tonnage: weight × reps. Unilateral Liftbook sets count the logged side twice. Warm-ups add nothing. */
  static tonnage(sets, { unilateral = false } = {}) {
    let total = 0;
    for (const s of sets || []) {
      if (s?.warmup) continue;
      const kg = Array.isArray(s) ? s[1] : s?.kg, reps = Array.isArray(s) ? s[0] : s?.reps;
      if (kg > 0 && reps > 0) total += kg * reps * (unilateral || s?.unilateral ? 2 : 1);
    }
    return total;
  }

  static sessionTonnage(session) {
    return (session?.exercises || []).reduce((n, e) => n + StrengthMath.tonnage(e.sets, { unilateral: !!e.unilateral }), 0);
  }

  static working(sets) {
    return (sets || []).filter((s) => !s.warmup && s.reps > 0);
  }

  static workingTuples(exercise) {
    return (exercise?.sets || []).filter((x) => x[0] > 0);
  }

  static ormSeries(sessions, name, weeks, inWeek) {
    return weeks.map((w) => {
      const vals = sessions.filter((x) => inWeek(x, w)).flatMap((x) => (x.exercises || []).filter((e) => e.name === name).flatMap((e) => StrengthMath.workingTuples(e).map(([r, kg]) => StrengthMath.epley(kg, r)).filter((n) => n != null)));
      return vals.length ? Math.max(...vals) : null;
    });
  }

  /** Ties keep the first (earliest) date the rounded e1RM was set. Sessions must be oldest first. */
  static personalRecords(sessions, names = StrengthMath.MAIN) {
    return names.map((name) => {
      let best = null;
      for (const x of sessions) for (const e of x.exercises || []) if (e.name === name) for (const [r, kg] of StrengthMath.workingTuples(e)) {
        const est = StrengthMath.epley(kg, r);
        if (est == null) continue;
        if (!best || est > best.e1rm) best = { name, kg, reps: r, e1rm: est, date: x.date };
      }
      return best;
    }).filter(Boolean);
  }
}

export class StrengthDedupe {
  static OPEN_MS = 3 * 60 * 60 * 1000;
  static NEAR_MS = 15 * 60 * 1000;

  static isOpen(w) {
    return !!w?.open || w?.end == null || w.end === w.start;
  }

  static endOf(w) {
    if (!StrengthDedupe.isOpen(w)) return w.end;
    return (w?.start ?? 0) + StrengthDedupe.OPEN_MS;
  }

  static namesOf(workout) {
    return new Set((workout.exercises || []).map((e) => ExerciseMap.canonical(e.name)).filter(Boolean));
  }

  static shareLift(a, b) {
    const names = StrengthDedupe.namesOf(a);
    return [...StrengthDedupe.namesOf(b)].some((n) => names.has(n));
  }

  static timesOverlap(a, b) {
    if (a?.start == null || b?.start == null) return false;
    if (StrengthDedupe.isOpen(a) || StrengthDedupe.isOpen(b)) {
      const dt = Math.abs(a.start - b.start);
      if (dt <= StrengthDedupe.NEAR_MS) return true;
      return dt < StrengthDedupe.OPEN_MS && StrengthDedupe.shareLift(a, b);
    }
    return a.start < b.end && b.start < a.end;
  }

  /**
   * Hevy and Liftbook are the same session only when their times overlap.
   * An open-ended session merges only when the starts are within 15 minutes,
   * or within 3 hours and the sessions share a lift. Real end times use overlap.
   * Compare each Hevy workout with the current lifts of every overlapping
   * Liftbook session, including accessories already copied. Liftbook wins per
   * exercise. Every block of a Hevy-only lift from one Hevy workout is copied
   * once; a later Hevy workout does not copy that lift again.
   */
  static workouts(list) {
    const liftbook = [], hevy = [], other = [];
    for (const w of list || []) (w.source === "liftbook" ? liftbook : w.source === "hevy" ? hevy : other).push({ ...w, exercises: [...(w.exercises || [])] });
    const kept = liftbook;
    for (const w of hevy) {
      const hits = kept.filter((k) => k.source === "liftbook" && StrengthDedupe.timesOverlap(k, w))
        .sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || String(a.title || "").localeCompare(String(b.title || "")));
      if (!hits.length) { kept.push(w); continue; }
      const present = new Set(hits.flatMap((k) => [...StrengthDedupe.namesOf(k)]));
      const extra = (w.exercises || []).filter((e) => {
        const name = ExerciseMap.canonical(e.name);
        return name && !present.has(name);
      });
      if (extra.length) hits[0].exercises.push(...extra);
    }
    for (const w of kept) delete w.own;
    for (const w of other) kept.push(w);
    return kept.sort((a, b) => a.date.localeCompare(b.date) || (a.start ?? 0) - (b.start ?? 0) || String(a.title).localeCompare(String(b.title)));
  }
}

export class StrengthSessions {
  /** Store records → SCHEMA.md profile.strength sessions, names already mapped. */
  static fromStore(rows) {
    const mapped = (rows || []).map((w) => ({
      ...w,
      exercises: (w.exercises || []).map((e) => ({
        name: ExerciseMap.canonical(e.name) || e.name,
        muscles: ExerciseMap.muscles(e.name),
        unilateral: !!e.unilateral,
        sets: e.sets || [],
      })).filter((e) => e.name),
    }));
    return StrengthDedupe.workouts(mapped).map((w) => ({
      date: w.date,
      title: w.title || "Strength",
      source: w.source,
      start: w.start,
      end: w.end,
      exercises: w.exercises.map((e) => ({
        name: e.name,
        muscles: e.muscles,
        unilateral: !!e.unilateral,
        sets: StrengthMath.working(e.sets).map((s) => (s.rir == null ? [s.reps, s.kg || 0] : [s.reps, s.kg || 0, s.rir])),
      })),
    }));
  }
}
