// Pull Hevy and Liftbook into the private store. A missing source is skipped; the rest still runs.
import path from "node:path";
import { Files, UserError } from "./common.mjs";
import { Store } from "./store.mjs";
import { ExerciseMap } from "./exercises.mjs";
import { HevyClient, HevyImport } from "./hevy.mjs";
import { LiftbookClient, LiftbookImport } from "./liftbook.mjs";

export class StrengthImport {
  static envOf(env = process.env) {
    return {
      hevyKey: String(env.HEVY_API_KEY || "").trim(),
      liftbookUrl: String(env.LIFTBOOK_SUPABASE_URL || "").trim(),
      liftbookAnon: String(env.LIFTBOOK_SUPABASE_ANON_KEY || "").trim(),
      liftbookToken: String(env.LIFTBOOK_SUPABASE_READONLY_KEY || "").trim(),
      liftbookUser: String(env.LIFTBOOK_USER_ID || "").trim(),
    };
  }

  static usable(docs, parse) {
    const workouts = parse(docs);
    if (docs.length && !workouts.length) throw new UserError("workouts arrived but none had usable sets or exercise names.");
    return workouts;
  }

  static noteUnmapped(home, workouts, log) {
    const counts = ExerciseMap.unmappedCounts(workouts.flatMap((w) => (w.exercises || []).map((e) => e.raw || e.name)));
    const n = Object.keys(counts).length;
    if (!n) return;
    const file = path.join(home, "unmapped-exercises.json");
    Files.writeAtomic(file, JSON.stringify(counts, null, 2) + "\n");
    log(`Unmapped exercise names: ${n} distinct (counts only, kept in the private folder).`);
  }

  static async sync(home, { env = process.env, fetch = globalThis.fetch, log = console.log, sleep, allowEmpty = false } = {}) {
    const cfg = StrengthImport.envOf(env), skipped = [], failed = [], counts = {};
    if (!cfg.hevyKey) {
      skipped.push("hevy");
      log("Hevy skipped: HEVY_API_KEY is not set.");
    } else {
      try {
        const docs = await HevyClient.all({ fetch, key: cfg.hevyKey, sleep });
        const workouts = docs.length ? StrengthImport.usable(docs, HevyImport.workouts) : [];
        const records = workouts.map((w) => ({ kind: "strength_workout", key: `hevy|${w.id}`, mode: "replace", value: w }));
        Store.replaceStrengthSource(home, "hevy", records, { allowEmpty });
        StrengthImport.noteUnmapped(home, workouts, log);
        counts.hevy = records.length;
        log(`Hevy workouts: ${records.length}`);
      } catch (e) {
        if (e.code !== "EMPTY_STRENGTH" && !(e instanceof UserError)) throw e;
        failed.push(String(e.message).startsWith("Hevy") || String(e.message).startsWith("hevy") ? e.message : `Hevy: ${e.message}`);
        log(`FAILED ${failed.at(-1)}`);
      }
    }
    if (!cfg.liftbookUrl || !cfg.liftbookAnon || !cfg.liftbookToken) {
      skipped.push("liftbook");
      log("Liftbook skipped: LIFTBOOK_SUPABASE_URL, LIFTBOOK_SUPABASE_ANON_KEY or LIFTBOOK_SUPABASE_READONLY_KEY is not set.");
    } else {
      try {
        const docs = await LiftbookClient.all({ fetch, url: cfg.liftbookUrl, anonKey: cfg.liftbookAnon, accessToken: cfg.liftbookToken, userId: cfg.liftbookUser || undefined });
        const workouts = docs.length ? StrengthImport.usable(docs, LiftbookImport.workouts) : [];
        const records = workouts.map((w) => ({ kind: "strength_workout", key: `liftbook|${w.id}`, mode: "replace", value: w }));
        Store.replaceStrengthSource(home, "liftbook", records, { allowEmpty });
        StrengthImport.noteUnmapped(home, workouts, log);
        counts.liftbook = records.length;
        log(`Liftbook workouts: ${records.length}`);
      } catch (e) {
        if (e.code !== "EMPTY_STRENGTH" && !(e instanceof UserError)) throw e;
        failed.push(String(e.message).startsWith("Liftbook") || String(e.message).startsWith("liftbook") ? e.message : `Liftbook: ${e.message}`);
        log(`FAILED ${failed.at(-1)}`);
      }
    }
    return { counts, skipped, failed };
  }
}
