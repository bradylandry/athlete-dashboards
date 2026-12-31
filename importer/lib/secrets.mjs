// Strength keys live in a 0600 file in the private data folder, never in a launchd plist.
import fs from "node:fs";
import path from "node:path";
import { UserError } from "./common.mjs";

export class StrengthSecrets {
  static FILE = "strength.env";
  static KEYS = ["HEVY_API_KEY", "LIFTBOOK_SUPABASE_URL", "LIFTBOOK_SUPABASE_ANON_KEY", "LIFTBOOK_SUPABASE_READONLY_KEY", "LIFTBOOK_USER_ID"];

  static path(home) { return path.join(home, StrengthSecrets.FILE); }

  /** Load missing process env vars from the private file. Looser than 0600 is refused. */
  static load(home, env = process.env) {
    const file = StrengthSecrets.path(home);
    if (!fs.existsSync(file)) return env;
    const mode = fs.statSync(file).mode & 0o777;
    if (mode & 0o077) throw new UserError("strength.env must be readable only by you (mode 0600).");
    for (const line of fs.readFileSync(file, "utf8").split(/\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 1) continue;
      const key = trimmed.slice(0, eq).trim(), value = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
      if (StrengthSecrets.KEYS.includes(key) && !env[key]) env[key] = value;
    }
    return env;
  }
}
