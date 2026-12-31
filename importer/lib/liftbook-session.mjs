// Liftbook sign-in: store only the refresh token. Password and access tokens are never written.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Files, UserError } from "./common.mjs";
import { LiftbookAuth } from "./liftbook.mjs";

export class LiftbookSession {
  static FILE = "liftbook-session";
  static LOCK = "strength.lock";

  static path(home) { return path.join(home, LiftbookSession.FILE); }

  static read(home) {
    const file = LiftbookSession.path(home);
    if (!fs.existsSync(file)) return null;
    const mode = fs.statSync(file).mode & 0o777;
    if (mode & 0o077) throw new UserError("liftbook-session must be readable only by you (mode 0600).");
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!data?.refresh) throw new Error("empty");
      return data;
    } catch { throw new UserError("liftbook-session is damaged. Run liftbook-connect again."); }
  }

  static write(home, refresh) {
    if (!refresh) throw new UserError("Liftbook sign-in did not return a refresh token.");
    Files.writeAtomic(LiftbookSession.path(home), JSON.stringify({ refresh }) + "\n");
  }

  /** One sync at a time: daily and a manual strength-sync share this lock. */
  static async withLock(home, fn) {
    const file = path.join(home, LiftbookSession.LOCK);
    const started = Date.now();
    for (;;) {
      try {
        fs.writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
        break;
      } catch (e) {
        if (e.code !== "EEXIST") throw new UserError("Could not lock the strength sync.");
        let pid = 0;
        try { pid = Number(fs.readFileSync(file, "utf8")); } catch { continue; }
        try { if (pid) process.kill(pid, 0); }
        catch { try { fs.unlinkSync(file); } catch {} continue; }
        if (Date.now() - started > 120_000) throw new UserError("Another strength sync is still running.");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try { return await fn(); }
    finally { try { fs.unlinkSync(file); } catch {} }
  }

  static async askLines(prompts, input = process.stdin, output = process.stdout) {
    const rl = readline.createInterface({ input, output, terminal: !!input.isTTY });
    const lines = rl[Symbol.asyncIterator]();
    const answers = [];
    try {
      for (const prompt of prompts) {
        output.write(prompt.text);
        if (prompt.hidden) rl._writeToOutput = () => {};
        answers.push(String((await lines.next()).value ?? ""));
        if (prompt.hidden) { rl._writeToOutput = (s) => output.write(s); output.write("\n"); }
      }
      return answers;
    } finally { rl.close(); }
  }

  static async tokenRequest(url, anonKey, body, fetch) {
    const base = LiftbookAuth.httpsUrl(url);
    LiftbookAuth.refuseSecret(anonKey);
    let res, json;
    try {
      res = await fetch(`${base}/auth/v1/token?grant_type=${body.grant_type}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, "Content-Type": "application/json", "User-Agent": "athlete-dashboards-importer/1.0" },
        body: JSON.stringify(body.grant_type === "password" ? { email: body.email, password: body.password } : { refresh_token: body.refresh_token }),
      });
      json = await res.json().catch(() => null);
    } catch (e) {
      if (e instanceof UserError) throw e;
      throw new UserError("Liftbook: the sign-in connection failed.");
    }
    if (res.status === 400 || res.status === 401) {
      throw new UserError(body.grant_type === "password" ? "Liftbook sign-in failed. Check the email and password." : "Liftbook sign-in expired, run liftbook-connect.");
    }
    if (!res.ok || !json?.access_token || !json.refresh_token) throw new UserError("Liftbook sign-in failed.");
    return json;
  }

  /** Exchange the stored refresh token, write the rotated one, then check and return the access token. */
  static async accessToken(home, { url, anonKey, fetch = globalThis.fetch } = {}) {
    const session = LiftbookSession.read(home);
    if (!session?.refresh) throw new UserError("Liftbook sign-in expired, run liftbook-connect.");
    const next = await LiftbookSession.tokenRequest(url, anonKey, { grant_type: "refresh_token", refresh_token: session.refresh }, fetch);
    LiftbookSession.write(home, next.refresh_token);
    LiftbookAuth.requireAuthenticated(next.access_token);
    return next.access_token;
  }

  static async login(home, { url, anonKey, email, password, fetch = globalThis.fetch, log = console.log } = {}) {
    if (!url || !anonKey) throw new UserError("Set LIFTBOOK_SUPABASE_URL and LIFTBOOK_SUPABASE_ANON_KEY first.");
    const next = await LiftbookSession.tokenRequest(url, anonKey, { grant_type: "password", email, password }, fetch);
    LiftbookSession.write(home, next.refresh_token);
    LiftbookAuth.requireAuthenticated(next.access_token);
    log("Liftbook is connected. The password was not stored.");
  }
}
