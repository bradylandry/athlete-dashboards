// Strength math and the Hevy/Liftbook merge. Epley: e1RM = weight × (1 + reps/30);
// a 1-rep set is the weight itself. Sets over 12 reps are left out of the estimate.
import { ExerciseMap } from "./exercises.mjs";

export class StrengthMath {
  static EPLEY_MAX_REPS = 12;

  static epley(kg, reps) {
    if (!(kg > 0) || !(reps > 0) || reps > StrengthMath.EPLEY_MAX_REPS) return null;
    const v = reps === 1 ? kg : kg * (1 + reps / 30);
    return Math.round(v * 10) / 10;
  }

  /** Working-set tonnage: weight × reps. Warm-ups and sets without both numbers add nothing. */
  static tonnage(sets) {
    let total = 0;
    for (const s of sets || []) {
      if (s?.warmup) continue;
      if (s?.kg > 0 && s?.reps > 0) total += s.kg * s.reps;
    }
    return total;
  }

  static working(sets) {
    return (sets || []).filter((s) => !s.warmup && s.reps > 0);
  }
}

export class StrengthDedupe {
  static names(workout) {
    return new Set((workout.exercises || []).map((e) => ExerciseMap.canonical(e.name)));
  }

  /** Same calendar day and at least one shared mapped exercise. */
  static overlaps(a, b) {
    if (a.date !== b.date) return false;
    const left = StrengthDedupe.names(a);
    for (const name of StrengthDedupe.names(b)) if (left.has(name)) return true;
    return false;
  }

  /**
   * Count a session once when both apps logged it. Liftbook is kept on any conflict.
   * Two sessions from one app stay two, even on the same day.
   */
  static workouts(list) {
    const liftbook = [], hevy = [], other = [];
    for (const w of list || []) (w.source === "liftbook" ? liftbook : w.source === "hevy" ? hevy : other).push(w);
    const kept = [...liftbook];
    for (const w of hevy) if (!kept.some((k) => StrengthDedupe.overlaps(k, w))) kept.push(w);
    for (const w of other) if (!kept.some((k) => StrengthDedupe.overlaps(k, w))) kept.push(w);
    return kept.sort((a, b) => a.date.localeCompare(b.date) || String(a.title).localeCompare(String(b.title)));
  }
}

export class StrengthSessions {
  /** Store records → SCHEMA.md profile.strength sessions, names already mapped. */
  static fromStore(rows) {
    const mapped = (rows || []).map((w) => ({
      ...w,
      exercises: (w.exercises || []).map((e) => ({
        name: ExerciseMap.canonical(e.name),
        muscles: ExerciseMap.muscles(e.name),
        sets: e.sets || [],
      })),
    }));
    return StrengthDedupe.workouts(mapped).map((w) => ({
      date: w.date,
      title: w.title || "Strength",
      source: w.source,
      exercises: w.exercises.map((e) => ({
        name: e.name,
        muscles: e.muscles,
        sets: StrengthMath.working(e.sets).map((s) => (s.rir == null ? [s.reps, s.kg || 0] : [s.reps, s.kg || 0, s.rir])),
      })),
    }));
  }
}
