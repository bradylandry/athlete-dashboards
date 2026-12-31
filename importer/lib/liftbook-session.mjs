// Liftbook sign-in: store only the refresh token. Password and access tokens are never written.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Files, UserError } from "./common.mjs";
import { LiftbookAuth } from "./liftbook.mjs";

export class LiftbookSession {
  static FILE = "liftbook-session";

  static path(home) { return path.join(home, LiftbookSession.FILE); }

  static read(home) {
    const file = LiftbookSession.path(home);
    if (!fs.existsSync(file)) return null;
    const mode = fs.statSync(file).mode & 0o777;
    if (mode & 0o077) throw new UserError("liftbook-session must be readable only by you (mode 0600).");
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new UserError("liftbook-session is damaged. Run liftbook-connect again."); }
  }

  static write(home, refresh) {
    if (!refresh) throw new UserError("Liftbook sign-in did not return a refresh token.");
    Files.writeAtomic(LiftbookSession.path(home), JSON.stringify({ refresh }) + "\n");
  }

  static async askHidden(prompt, input = process.stdin, output = process.stdout) {
    const rl = readline.createInterface({ input, output, terminal: !!input.isTTY });
    try {
      output.write(prompt);
      rl._writeToOutput = () => {};
      const value = String((await rl[Symbol.asyncIterator]().next()).value ?? "");
      output.write("\n");
      return value;
    } finally { rl.close(); }
  }

  static async tokenRequest(url, anonKey, body, fetch) {
    let res, json;
    try {
      res = await fetch(`${String(url).replace(/\/$/, "")}/auth/v1/token?grant_type=${body.grant_type}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, "Content-Type": "application/json", "User-Agent": "athlete-dashboards-importer/1.0" },
        body: JSON.stringify(body.grant_type === "password" ? { email: body.email, password: body.password } : { refresh_token: body.refresh_token }),
      });
      json = await res.json().catch(() => null);
    } catch { throw new UserError("Liftbook: the sign-in connection failed."); }
    if (res.status === 400 || res.status === 401) throw new UserError("Liftbook sign-in expired, run liftbook-connect.");
    if (!res.ok || !json?.access_token || !json.refresh_token) throw new UserError("Liftbook sign-in failed.");
    LiftbookAuth.requireAuthenticated(json.access_token);
    return json;
  }

  /** Exchange the stored refresh token, write the rotated one, then return the access token. */
  static async accessToken(home, { url, anonKey, fetch = globalThis.fetch } = {}) {
    const session = LiftbookSession.read(home);
    if (!session?.refresh) throw new UserError("Liftbook sign-in expired, run liftbook-connect.");
    const next = await LiftbookSession.tokenRequest(url, anonKey, { grant_type: "refresh_token", refresh_token: session.refresh }, fetch);
    LiftbookSession.write(home, next.refresh_token);
    return next.access_token;
  }

  static async login(home, { url, anonKey, email, password, fetch = globalThis.fetch, log = console.log } = {}) {
    if (!url || !anonKey) throw new UserError("Set LIFTBOOK_SUPABASE_URL and LIFTBOOK_SUPABASE_ANON_KEY first.");
    LiftbookAuth.refuseSecret(anonKey);
    const next = await LiftbookSession.tokenRequest(url, anonKey, { grant_type: "password", email, password }, fetch);
    LiftbookSession.write(home, next.refresh_token);
    log("Liftbook is connected. The password was not stored.");
  }
}
