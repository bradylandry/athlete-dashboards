// Pull Hevy and Liftbook into the private store. A missing source is skipped; the rest still runs.
import path from "node:path";
import { Files, UserError } from "./common.mjs";
import { Store } from "./store.mjs";
import { ExerciseMap } from "./exercises.mjs";
import { HevyClient, HevyImport } from "./hevy.mjs";
import { LiftbookClient, LiftbookImport } from "./liftbook.mjs";
import { LiftbookSession } from "./liftbook-session.mjs";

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
    return parse(docs);
  }

  static namesOf(workouts) {
    return workouts.flatMap((w) => (w.exercises || []).map((e) => e.raw || e.name));
  }

  static noteUnmapped(home, counts, log, { complete = true } = {}) {
    if (!complete) return;
    const n = Object.keys(counts).length;
    Files.writeAtomic(path.join(home, "unmapped-exercises.json"), JSON.stringify(counts, null, 2) + "\n");
    if (n) log(`Unmapped exercise names: ${n} distinct (counts only, kept in the private folder).`);
  }

  static async liftbookToken(home, cfg, fetch) {
    if (LiftbookSession.read(home)?.refresh) return LiftbookSession.accessToken(home, { url: cfg.liftbookUrl, anonKey: cfg.liftbookAnon, fetch });
    if (cfg.liftbookToken) return cfg.liftbookToken;
    return null;
  }

  static sessionPresent(home) {
    try { return !!LiftbookSession.read(home)?.refresh; }
    catch { return true; } // a bad session file is handled inside the Liftbook try
  }

  static async sync(home, options = {}) {
    return LiftbookSession.withLock(home, () => StrengthImport.#sync(home, options));
  }

  static async #sync(home, { env = process.env, fetch = globalThis.fetch, log = console.log, sleep, allowEmpty = false } = {}) {
    const cfg = StrengthImport.envOf(env), skipped = [], failed = [], counts = {};
    let unmapped = {}, complete = true;
    if (!cfg.hevyKey) {
      skipped.push("hevy");
      log("Hevy skipped: HEVY_API_KEY is not set.");
    } else {
      try {
        const docs = await HevyClient.all({ fetch, key: cfg.hevyKey, sleep });
        const workouts = docs.length ? StrengthImport.usable(docs, HevyImport.workouts) : [];
        const records = workouts.map((w) => ({ kind: "strength_workout", key: `hevy|${w.id}`, mode: "replace", value: w }));
        Store.replaceStrengthSource(home, "hevy", records, { allowEmpty });
        unmapped = ExerciseMap.mergeCounts(unmapped, ExerciseMap.unmappedCounts(StrengthImport.namesOf(workouts)));
        counts.hevy = records.length;
        log(`Hevy workouts: ${records.length}`);
      } catch (e) {
        if (e.code !== "EMPTY_STRENGTH" && !(e instanceof UserError)) throw e;
        failed.push(String(e.message).startsWith("Hevy") || String(e.message).startsWith("hevy") ? e.message : `Hevy: ${e.message}`);
        log(`FAILED ${failed.at(-1)}`);
        complete = false;
      }
    }
    const haveLiftbook = cfg.liftbookUrl && cfg.liftbookAnon && (cfg.liftbookToken || StrengthImport.sessionPresent(home));
    if (!haveLiftbook) {
      skipped.push("liftbook");
      log("Liftbook skipped: LIFTBOOK_SUPABASE_URL, LIFTBOOK_SUPABASE_ANON_KEY or a Liftbook sign-in is not set.");
    } else {
      try {
        const access = await StrengthImport.liftbookToken(home, cfg, fetch);
        const docs = await LiftbookClient.all({ fetch, url: cfg.liftbookUrl, anonKey: cfg.liftbookAnon, accessToken: access, userId: cfg.liftbookUser || undefined });
        const workouts = docs.length ? StrengthImport.usable(docs, LiftbookImport.workouts) : [];
        const records = workouts.map((w) => ({ kind: "strength_workout", key: `liftbook|${w.id}`, mode: "replace", value: w }));
        Store.replaceStrengthSource(home, "liftbook", records, { allowEmpty });
        unmapped = ExerciseMap.mergeCounts(unmapped, ExerciseMap.unmappedCounts(StrengthImport.namesOf(workouts)));
        counts.liftbook = records.length;
        log(`Liftbook workouts: ${records.length}`);
      } catch (e) {
        if (e.code !== "EMPTY_STRENGTH" && !(e instanceof UserError)) throw e;
        failed.push(String(e.message).includes("Liftbook") || String(e.message).startsWith("liftbook") ? e.message : `Liftbook: ${e.message}`);
        log(`FAILED ${failed.at(-1)}`);
        complete = false;
      }
    }
    StrengthImport.noteUnmapped(home, unmapped, log, { complete });
    return { counts, skipped, failed };
  }
}
