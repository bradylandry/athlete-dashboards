// Liftbook sign-in: store only the refresh token. Password and access tokens are never written.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { Files, UserError } from "./common.mjs";
import { LiftbookAuth } from "./liftbook.mjs";

export class LiftbookSession {
  static FILE = "liftbook-session";
  static LOCK = "strength-lock.db";
  static LOCK_WAIT_MS = 120_000;

  static path(home) { return path.join(home, LiftbookSession.FILE); }
  static lockPath(home) { return path.join(home, LiftbookSession.LOCK); }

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

  static busy(error) {
    const code = error?.errcode ?? error?.code;
    return code === 5 || code === 6 || code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
  }

  static openLock(file) {
    try {
      Files.privateFile(file);
      const db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout = 0;");
      return db;
    } catch {
      throw new UserError(`Could not open ${path.basename(file)}.`);
    }
  }

  /** One sync at a time: daily, strength-sync and liftbook-connect share this SQLite lock. */
  static async withLock(home, fn, { waitMs = LiftbookSession.LOCK_WAIT_MS } = {}) {
    const file = LiftbookSession.lockPath(home);
    const db = LiftbookSession.openLock(file);
    const started = Date.now();
    try {
      for (;;) {
        try {
          db.exec("BEGIN EXCLUSIVE");
          break;
        } catch (e) {
          if (!LiftbookSession.busy(e)) throw new UserError(`Strength lock failed: ${e.message || "BEGIN EXCLUSIVE failed"}.`);
          if (Date.now() - started > waitMs) throw new UserError("Another strength sync is still running.");
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      return await fn();
    } finally {
      try { db.exec("COMMIT"); } catch {}
      try { db.close(); } catch {}
    }
  }

  static async askLines(prompts, input = process.stdin, output = process.stdout) {
    const rl = readline.createInterface({ input, output, terminal: !!input.isTTY });
    const lines = rl[Symbol.asyncIterator]();
    const answers = [];
    const hide = prompts.some((p) => p.hidden);
    if (hide) rl._writeToOutput = () => {};
    try {
      for (const prompt of prompts) {
        output.write(prompt.text);
        answers.push(String((await lines.next()).value ?? ""));
        if (hide) output.write("\n");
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
    return LiftbookSession.withLock(home, async () => {
      const next = await LiftbookSession.tokenRequest(url, anonKey, { grant_type: "password", email, password }, fetch);
      LiftbookSession.write(home, next.refresh_token);
      LiftbookAuth.requireAuthenticated(next.access_token);
      log("Liftbook is connected. The password was not stored.");
    });
  }
}
