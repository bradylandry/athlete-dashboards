// Strength keys live in a 0600 file in the private data folder, never in a launchd plist.
import fs from "node:fs";
import path from "node:path";
import { UserError } from "./common.mjs";

export class StrengthSecrets {
  static FILE = "strength.env";
  static KEYS = ["HEVY_API_KEY", "LIFTBOOK_SUPABASE_URL", "LIFTBOOK_SUPABASE_ANON_KEY", "LIFTBOOK_SUPABASE_READONLY_KEY", "LIFTBOOK_USER_ID"];

  static path(home) { return path.join(home, StrengthSecrets.FILE); }

  static parseValue(raw) {
    const text = String(raw ?? "").trim();
    if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text.slice(1, -1);
    return text.replace(/\s+#.*$/, "").trim();
  }

  /** Load missing process env vars from the private file. Looser than 0600 is refused. */
  static load(home, env = process.env, { warn = console.error } = {}) {
    const file = StrengthSecrets.path(home);
    if (!fs.existsSync(file)) return env;
    const mode = fs.statSync(file).mode & 0o777;
    if (mode & 0o077) throw new UserError("strength.env must be readable only by you (mode 0600).");
    let lineNo = 0;
    for (const line of fs.readFileSync(file, "utf8").split(/\n/)) {
      lineNo++;
      let trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("export ")) trimmed = trimmed.slice(7).trim();
      const eq = trimmed.indexOf("=");
      if (eq < 1) { warn(`strength.env line ${lineNo} was skipped.`); continue; }
      const key = trimmed.slice(0, eq).trim(), value = StrengthSecrets.parseValue(trimmed.slice(eq + 1));
      if (!StrengthSecrets.KEYS.includes(key)) { warn(`strength.env line ${lineNo} was skipped.`); continue; }
      if (!env[key]) env[key] = value;
    }
    return env;
  }
}
