// Pull Hevy and Liftbook into the private store. A missing source is skipped; the rest still runs.
import { UserError } from "./common.mjs";
import { Store } from "./store.mjs";
import { HevyClient, HevyImport } from "./hevy.mjs";
import { LiftbookClient, LiftbookImport } from "./liftbook.mjs";

export class StrengthImport {
  static envOf(env = process.env) {
    return {
      hevyKey: String(env.HEVY_API_KEY || "").trim(),
      liftbookUrl: String(env.LIFTBOOK_SUPABASE_URL || "").trim(),
      liftbookKey: String(env.LIFTBOOK_SUPABASE_READONLY_KEY || "").trim(),
      liftbookUser: String(env.LIFTBOOK_USER_ID || "").trim(),
    };
  }

  static async sync(home, { env = process.env, fetch = globalThis.fetch, log = console.log, sleep } = {}) {
    const cfg = StrengthImport.envOf(env), skipped = [], failed = [], counts = {};
    if (!cfg.hevyKey) {
      skipped.push("hevy");
      log("Hevy skipped: HEVY_API_KEY is not set.");
    } else {
      try {
        const docs = await HevyClient.all({ fetch, key: cfg.hevyKey, sleep });
        const records = HevyImport.records(docs);
        Store.apply(home, records);
        counts.hevy = records.length;
        log(`Hevy workouts: ${records.length}`);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        failed.push(e.message.startsWith("Hevy") ? e.message : `Hevy: ${e.message}`);
        log(`FAILED ${failed.at(-1)}`);
      }
    }
    if (!cfg.liftbookUrl || !cfg.liftbookKey) {
      skipped.push("liftbook");
      log("Liftbook skipped: LIFTBOOK_SUPABASE_URL or LIFTBOOK_SUPABASE_READONLY_KEY is not set.");
    } else {
      try {
        const docs = await LiftbookClient.all({ fetch, url: cfg.liftbookUrl, key: cfg.liftbookKey, userId: cfg.liftbookUser || undefined });
        const records = LiftbookImport.records(docs);
        Store.apply(home, records);
        counts.liftbook = records.length;
        log(`Liftbook workouts: ${records.length}`);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        failed.push(e.message.startsWith("Liftbook") ? e.message : `Liftbook: ${e.message}`);
        log(`FAILED ${failed.at(-1)}`);
      }
    }
    return { counts, skipped, failed };
  }
}
