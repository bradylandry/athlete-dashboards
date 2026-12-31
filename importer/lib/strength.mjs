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
  static timesOverlap(a, b) {
    if (a?.start == null || b?.start == null) return false;
    const ae = a.end ?? a.start, be = b.end ?? b.start;
    return a.start < be && b.start < ae;
  }

  static mergePair(liftbook, hevy) {
    const have = new Set((liftbook.exercises || []).map((e) => ExerciseMap.canonical(e.name)));
    const extra = (hevy.exercises || []).filter((e) => !have.has(ExerciseMap.canonical(e.name)));
    return { ...liftbook, exercises: [...(liftbook.exercises || []), ...extra] };
  }

  /**
   * Hevy and Liftbook are the same session only when their times overlap.
   * Liftbook wins per exercise; Hevy-only exercises are kept. Non-overlapping
   * same-day sessions both count. Two sessions from one app stay two.
   */
  static workouts(list) {
    const liftbook = [], hevy = [], other = [];
    for (const w of list || []) (w.source === "liftbook" ? liftbook : w.source === "hevy" ? hevy : other).push({ ...w, exercises: [...(w.exercises || [])] });
    const kept = liftbook;
    for (const w of hevy) {
      const i = kept.findIndex((k) => k.source === "liftbook" && StrengthDedupe.timesOverlap(k, w));
      if (i >= 0) kept[i] = StrengthDedupe.mergePair(kept[i], w);
      else kept.push(w);
    }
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
