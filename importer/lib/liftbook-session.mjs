// Liftbook sign-in: store only the refresh token. Password and access tokens are never written.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Files, UserError } from "./common.mjs";
import { LiftbookAuth } from "./liftbook.mjs";

export class LiftbookSession {
  static FILE = "liftbook-session";
  static LOCK = "strength.lock";
  static LOCK_INVALID_MS = 10_000;
  static LOCK_MAX_AGE_MS = 10 * 60_000;
  static LOCK_REFRESH_MS = 5_000;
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

  static lockBody(token) {
    return JSON.stringify({ pid: process.pid, token, at: Date.now() }) + "\n";
  }

  static readLock(file) {
    const st = fs.statSync(file);
    const raw = fs.readFileSync(file, "utf8");
    let data = null;
    try { data = JSON.parse(raw); } catch {}
    const valid = data && Number.isInteger(data.pid) && data.pid > 0 && data.token && Number.isFinite(data.at);
    return { st, data: valid ? data : null, age: Date.now() - st.mtimeMs };
  }

  static alive(pid) {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  static staleLock(info) {
    if (!info.data) return info.age >= LiftbookSession.LOCK_INVALID_MS;
    if (!LiftbookSession.alive(info.data.pid)) return true;
    return Date.now() - info.data.at >= LiftbookSession.LOCK_MAX_AGE_MS;
  }

  /** Create the lock from a fully written temp file so a crash cannot leave an empty lock. */
  static createLock(file, token) {
    const tmp = `${file}.${process.pid}.${token}.new`;
    try {
      const fd = fs.openSync(tmp, "w", 0o600);
      try { fs.writeFileSync(fd, LiftbookSession.lockBody(token)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.linkSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      throw e;
    }
    try { fs.unlinkSync(tmp); } catch {}
  }

  /** Rename the stale lock away so only one waiter can take it over. */
  static stealLock(file, token) {
    const stolen = `${file}.stale.${token}`;
    fs.renameSync(file, stolen);
    try { fs.unlinkSync(stolen); } catch {}
  }

  static ownsLock(file, token) {
    try { return LiftbookSession.readLock(file).data?.token === token; } catch { return false; }
  }

  static refreshLock(file, token) {
    if (!LiftbookSession.ownsLock(file, token)) return;
    Files.writeAtomic(file, LiftbookSession.lockBody(token));
  }

  static releaseLock(file, token) {
    if (LiftbookSession.ownsLock(file, token)) try { fs.unlinkSync(file); } catch {}
  }

  /** One sync at a time: daily, strength-sync and liftbook-connect share this lock. */
  static async withLock(home, fn, { waitMs = LiftbookSession.LOCK_WAIT_MS } = {}) {
    const file = LiftbookSession.lockPath(home);
    const token = crypto.randomBytes(16).toString("hex");
    const started = Date.now();
    for (;;) {
      try {
        LiftbookSession.createLock(file, token);
        break;
      } catch (e) {
        if (e.code !== "EEXIST") {
          try { if (LiftbookSession.ownsLock(file, token)) fs.unlinkSync(file); } catch {}
          throw new UserError("Could not lock the strength sync.");
        }
        let info;
        try { info = LiftbookSession.readLock(file); }
        catch (err) {
          if (err.code === "ENOENT") continue;
          if (Date.now() - started > waitMs) throw new UserError("Another strength sync is still running.");
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        if (LiftbookSession.staleLock(info)) {
          try { LiftbookSession.stealLock(file, token); } catch {}
          continue;
        }
        if (Date.now() - started > waitMs) throw new UserError("Another strength sync is still running.");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const beat = setInterval(() => { try { LiftbookSession.refreshLock(file, token); } catch {} }, LiftbookSession.LOCK_REFRESH_MS);
    beat.unref?.();
    try { return await fn(); }
    finally {
      clearInterval(beat);
      LiftbookSession.releaseLock(file, token);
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
