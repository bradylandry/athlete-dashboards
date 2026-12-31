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
    "dumbbell press": "Dumbbell press",
    "dumbbell bench press": "Dumbbell press",
    "bench press dumbbell": "Dumbbell press",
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
    "kettlebell carry": "Kettlebell carry",
    "farmer carry": "Kettlebell carry",
    "farmers carry": "Kettlebell carry",
    "farmer walk": "Kettlebell carry",
    "romanian deadlift": "Romanian deadlift",
    "romanian deadlift barbell": "Romanian deadlift",
    rdl: "Romanian deadlift",
    "incline bench press": "Incline bench press",
    "incline barbell bench press": "Incline bench press",
    "incline bench press barbell": "Incline bench press",
    "front squat": "Front squat",
    "barbell row": "Barbell row",
    "bent over row": "Barbell row",
    "bent over row barbell": "Barbell row",
    "seated cable row": "Seated cable row",
    "dumbbell row": "Dumbbell row",
    "single arm dumbbell row": "Dumbbell row",
    "barbell curl": "Barbell curl",
    "bicep curl": "Barbell curl",
    "bicep curl barbell": "Barbell curl",
    "hammer curl": "Hammer curl",
    "pull up": "Pull-up",
    pullup: "Pull-up",
    "chin up": "Chin-up",
    chinup: "Chin-up",
    "lat pulldown": "Lat pulldown",
    "lat pulldown cable": "Lat pulldown",
    "cable lat pulldown": "Lat pulldown",
    "walking lunge": "Lunge",
    lunge: "Lunge",
    "split squat": "Split squat",
    "bulgarian split squat": "Split squat",
    dip: "Dip",
    "chest dip": "Dip",
    "face pull": "Face pull",
  };

  static #MUSCLES = {
    "Bench press": ["chest", "shoulders", "triceps"],
    "Incline bench press": ["chest", "shoulders", "triceps"],
    "Dumbbell press": ["chest", "shoulders", "triceps"],
    Squat: ["quads", "glutes", "hamstrings"],
    "Front squat": ["quads", "glutes", "abs"],
    Deadlift: ["hamstrings", "glutes", "lowerBack", "traps"],
    "Romanian deadlift": ["hamstrings", "glutes", "lowerBack"],
    "Overhead press": ["shoulders", "triceps"],
    "Kettlebell swing": ["glutes", "hamstrings", "lowerBack"],
    "Kettlebell clean": ["glutes", "hamstrings", "shoulders"],
    "Kettlebell snatch": ["shoulders", "glutes", "hamstrings"],
    "Kettlebell carry": ["traps", "forearms", "abs"],
    "Barbell row": ["lats", "traps", "biceps"],
    "Seated cable row": ["lats", "traps", "biceps"],
    "Dumbbell row": ["lats", "biceps"],
    "Barbell curl": ["biceps", "forearms"],
    "Hammer curl": ["biceps", "forearms"],
    "Pull-up": ["lats", "biceps"],
    "Chin-up": ["lats", "biceps"],
    "Lat pulldown": ["lats", "biceps"],
    Lunge: ["quads", "glutes"],
    "Split squat": ["quads", "glutes"],
    Dip: ["chest", "triceps", "shoulders"],
    "Face pull": ["shoulders", "traps"],
  };

  /** Lowercase, drop only (Barbell), keep other equipment, unify hyphen/space. */
  static normalize(name) {
    return String(name || "")
      .toLowerCase()
      .replace(/\(\s*barbell\s*\)/g, " ")
      .replace(/[-_/]+/g, " ")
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

  /** Equipment words dropped only for muscle lookup. Records and 1RM keep the full name. */
  static EQUIPMENT = /\b(dumbbells?|machines?|smith(?: machine)?|cables?|weighted|bands?)\b/g;

  static muscleName(name) {
    const full = ExerciseMap.canonical(name);
    if (ExerciseMap.#MUSCLES[full]) return full;
    const stripped = ExerciseMap.normalize(name).replace(ExerciseMap.EQUIPMENT, " ").replace(/\s+/g, " ").trim();
    return ExerciseMap.canonical(stripped) || full;
  }

  static muscles(name) {
    return ExerciseMap.#MUSCLES[ExerciseMap.muscleName(name)] || [];
  }

  /** Count names that are not in the alias table. Names stay on this Mac. */
  static unmappedCounts(names) {
    const counts = {};
    for (const name of names || []) {
      const key = ExerciseMap.normalize(name);
      if (!key || ExerciseMap.#ALIASES[key] || ExerciseMap.muscles(name).length) continue;
      counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
  }

  static mergeCounts(...maps) {
    const out = {};
    for (const map of maps) for (const [k, n] of Object.entries(map || {})) out[k] = (out[k] || 0) + n;
    return out;
  }
}
