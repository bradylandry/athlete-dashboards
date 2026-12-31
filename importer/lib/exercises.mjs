// One mapping from Hevy, Liftbook and other logs onto the names the dashboard uses.

export class ExerciseMap {
  static MAIN = ["Bench press", "Squat", "Deadlift", "Overhead press"];
  static SWING = "Kettlebell swing";

  static #ALIASES = {
    "bench press": "Bench press",
    "barbell bench press": "Bench press",
    "bench press barbell": "Bench press",
    bench: "Bench press",
    squat: "Squat",
    "back squat": "Squat",
    "barbell squat": "Squat",
    "squat barbell": "Squat",
    "barbell back squat": "Squat",
    "low bar squat": "Squat",
    "low bar back squat": "Squat",
    deadlift: "Deadlift",
    "conventional deadlift": "Deadlift",
    "barbell deadlift": "Deadlift",
    "deadlift barbell": "Deadlift",
    "sumo deadlift": "Deadlift",
    "sumo deadlift barbell": "Deadlift",
    "overhead press": "Overhead press",
    "barbell overhead press": "Overhead press",
    "overhead press barbell": "Overhead press",
    "military press": "Overhead press",
    "standing military press": "Overhead press",
    "standing military press barbell": "Overhead press",
    "strict press": "Overhead press",
    ohp: "Overhead press",
    "kettlebell swing": "Kettlebell swing",
    "kettlebell swings": "Kettlebell swing",
    "kb swing": "Kettlebell swing",
    "kb swings": "Kettlebell swing",
    "kettlebell swing russian": "Kettlebell swing",
    "russian kettlebell swing": "Kettlebell swing",
    "american kettlebell swing": "Kettlebell swing",
    "kettlebell clean": "Kettlebell clean",
    "kb clean": "Kettlebell clean",
    "kettlebell snatch": "Kettlebell snatch",
    "kb snatch": "Kettlebell snatch",
    "romanian deadlift": "Romanian deadlift",
    "romanian deadlift barbell": "Romanian deadlift",
    rdl: "Romanian deadlift",
    "incline bench press": "Incline bench press",
    "incline barbell bench press": "Incline bench press",
    "incline bench press barbell": "Incline bench press",
    "front squat": "Front squat",
  };

  static #MUSCLES = {
    "Bench press": ["chest", "shoulders", "triceps"],
    "Incline bench press": ["chest", "shoulders", "triceps"],
    Squat: ["quads", "glutes", "hamstrings"],
    "Front squat": ["quads", "glutes", "abs"],
    Deadlift: ["hamstrings", "glutes", "lowerBack", "traps"],
    "Romanian deadlift": ["hamstrings", "glutes", "lowerBack"],
    "Overhead press": ["shoulders", "triceps"],
    "Kettlebell swing": ["glutes", "hamstrings", "lowerBack"],
    "Kettlebell clean": ["glutes", "hamstrings", "shoulders"],
    "Kettlebell snatch": ["shoulders", "glutes", "hamstrings"],
  };

  /** Lowercase, drop equipment parentheses, collapse spaces. */
  static normalize(name) {
    return String(name || "")
      .toLowerCase()
      .replace(/[_/]+/g, " ")
      .replace(/[()[\],.]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  static mapped(name) {
    return !!ExerciseMap.#ALIASES[ExerciseMap.normalize(name)];
  }

  static canonical(name) {
    const key = ExerciseMap.normalize(name);
    if (!key) return "";
    if (ExerciseMap.#ALIASES[key]) return ExerciseMap.#ALIASES[key];
    return key.replace(/\b\w/g, (c) => c.toUpperCase());
  }

  static muscles(name) {
    return ExerciseMap.#MUSCLES[ExerciseMap.canonical(name)] || [];
  }

  /** Count names that are not in the alias table. Names stay on this Mac. */
  static unmappedCounts(names) {
    const counts = {};
    for (const name of names || []) {
      const key = ExerciseMap.normalize(name);
      if (!key || ExerciseMap.#ALIASES[key]) continue;
      counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
  }
}
