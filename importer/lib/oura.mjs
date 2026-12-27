// Oura through your own OAuth2 application: connect once, then pull readiness, sleep and workouts.
import crypto from "node:crypto";
import path from "node:path";
import { Sources, Time, Units, UserError } from "./common.mjs";
import { Database, Store } from "./store.mjs";
import { Record } from "./apple.mjs";

/** Something that is not the answer to the current sign-in. The attempt stays open. */
export class StrayAddress extends UserError {}

export class OuraAuth {
  static AUTHORIZE = "https://cloud.ouraring.com/oauth/authorize";
  static TOKEN = "https://api.ouraring.com/oauth/token";
  static REDIRECT = "http://localhost:8788/callback";
  static SCOPES = "daily workout";
  static PENDING_MS = 10 * 60 * 1000;

  static #open(home) { return Database.open(path.join(home, "oura.db"), "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);"); }
  static #get(db, k) { const row = db.prepare("SELECT v FROM kv WHERE k = ?").get(k); return row ? JSON.parse(row.v) : null; }
  static #set(db, k, v) { db.prepare("INSERT INTO kv VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, JSON.stringify(v)); }

  /**
   * Runs fn while holding the database's write lock, so two processes can never use the same
   * single-use refresh token. The lock is released by the system if a process dies.
   */
  static async locked(home, fn) {
    const db = OuraAuth.#open(home);
    try {
      db.exec("PRAGMA busy_timeout = 0");
      for (const until = Date.now() + 90_000; ;) {
        try { db.exec("BEGIN IMMEDIATE"); break; }
        catch (e) { if (e.errcode !== 5 || Date.now() > until) throw e; await new Promise((r) => setTimeout(r, 100)); }
      }
      db.exec("PRAGMA busy_timeout = 10000");
      const kv = { get: (k) => OuraAuth.#get(db, k), set: (k, v) => OuraAuth.#set(db, k, v), delete: (k) => db.prepare("DELETE FROM kv WHERE k = ?").run(k) };
      try {
        const result = await fn(kv);
        db.exec("COMMIT");
        return result;
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    } finally { db.close(); }
  }

  static configure(home, clientId, clientSecret) {
    if (!clientId || !clientSecret) throw new UserError("Both the client ID and the client secret are needed.");
    return OuraAuth.locked(home, (kv) => { kv.set("client", { id: clientId, secret: clientSecret }); kv.delete("tokens"); kv.delete("pending"); });
  }

  static status(home) {
    return OuraAuth.locked(home, (kv) => ({ configured: !!kv.get("client"), connected: !!kv.get("tokens") }));
  }

  /** Makes a new random state and PKCE verifier and returns the address to open. */
  static start(home, now = Date.now()) {
    return OuraAuth.locked(home, (kv) => {
      const client = kv.get("client");
      if (!client) throw new UserError("Run oura-setup first.");
      const state = crypto.randomBytes(32).toString("base64url"), verifier = crypto.randomBytes(48).toString("base64url");
      kv.set("pending", { state, verifier, expires: now + OuraAuth.PENDING_MS });
      const q = new URLSearchParams({ response_type: "code", client_id: client.id, redirect_uri: OuraAuth.REDIRECT, scope: OuraAuth.SCOPES, state,
        code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
      return `${OuraAuth.AUTHORIZE}?${q}`;
    });
  }

  static sameState(a, b) {
    const hash = (s) => crypto.createHash("sha256").update(String(s)).digest();
    return crypto.timingSafeEqual(hash(a), hash(b));
  }

  /** Takes the address the browser was sent to, checks it and exchanges the code for tokens. */
  static async finish(home, redirected, { fetch = globalThis.fetch, now = Date.now() } = {}) {
    let url;
    try { url = new URL(String(redirected).trim()); } catch { throw new StrayAddress("That is not a complete address. Copy the whole address bar."); }
    if (url.origin + url.pathname !== OuraAuth.REDIRECT) throw new StrayAddress(`The address must start with ${OuraAuth.REDIRECT}`);
    // The state is used up in its own committed step, so it works once even if the exchange fails.
    const { pending, client } = await OuraAuth.locked(home, (kv) => {
      const pending = kv.get("pending");
      if (!pending || !OuraAuth.sameState(pending.state, url.searchParams.get("state") ?? "")) throw new StrayAddress("This sign-in link does not belong to the current attempt. Start oura-connect again.");
      kv.delete("pending");
      return { pending, client: kv.get("client") };
    });
    if (now > pending.expires) throw new UserError("The sign-in took longer than 10 minutes. Start oura-connect again.");
    if (url.searchParams.get("error")) throw new UserError("Oura did not grant access.");
    const code = url.searchParams.get("code");
    if (!code) throw new UserError("The address has no code. Start oura-connect again.");
    await OuraAuth.locked(home, async (kv) => {
      kv.set("tokens", await OuraAuth.#request(fetch, client, { grant_type: "authorization_code", code, redirect_uri: OuraAuth.REDIRECT, code_verifier: pending.verifier }, now));
    });
  }

  /** A valid access token. `rejected` is a token the API just refused, which forces a refresh. */
  static accessToken(home, { fetch = globalThis.fetch, now = Date.now(), rejected } = {}) {
    return OuraAuth.locked(home, async (kv) => {
      const tokens = kv.get("tokens"), client = kv.get("client");
      if (!tokens || !client) throw new UserError("Oura is not connected. Run oura-connect.");
      if (tokens.access !== rejected && tokens.expires - 5 * 60_000 > now) return tokens.access;
      const next = await OuraAuth.#request(fetch, client, { grant_type: "refresh_token", refresh_token: tokens.refresh }, now);
      kv.set("tokens", next); // committed atomically before anyone else can read the old one
      return next.access;
    });
  }

  static async #request(fetch, client, params, now) {
    let res, body;
    try {
      res = await fetch(OuraAuth.TOKEN, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": OuraClient.AGENT },
        body: new URLSearchParams({ ...params, client_id: client.id, client_secret: client.secret }).toString() });
      body = await res.json().catch(() => null);
    } catch { throw new UserError("Could not reach Oura to sign in. Try again; if it keeps failing, run oura-connect."); }
    if (!res.ok) throw new UserError(`Oura refused the sign-in (HTTP ${res.status}). Run oura-connect again, and check the client ID and secret.`);
    if (!body?.access_token || !body.refresh_token || !(body.expires_in > 0)) throw new UserError("Oura sent an unexpected sign-in answer. Run oura-connect again.");
    return { access: body.access_token, refresh: body.refresh_token, expires: now + body.expires_in * 1000 };
  }
}

export class OuraClient {
  static API = "https://api.ouraring.com/v2/usercollection/";
  static AGENT = "athlete-dashboards-importer/1.0";

  /** Every page of one collection. Any failure throws, so a partial list is never used. */
  static async all(home, endpoint, range, { fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const out = [], seen = new Set();
    let next = null, rejected, retries = 0;
    for (;;) {
      const token = await OuraAuth.accessToken(home, { fetch, rejected });
      const url = `${OuraClient.API}${endpoint}?${new URLSearchParams({ ...range, ...(next ? { next_token: next } : {}) })}`;
      let res, body;
      try {
        res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000), headers: { Authorization: `Bearer ${token}`, "User-Agent": OuraClient.AGENT } });
        body = res.ok ? await res.json() : null;
      } catch { throw new UserError(`${endpoint}: the connection to Oura failed.`); }
      if (res.status === 401 && !rejected) { rejected = token; continue; }
      if (res.status === 429 && retries++ < 3) { await sleep(Math.min(300, Number(res.headers?.get("retry-after")) || 60) * 1000); continue; }
      if (!res.ok) throw new UserError(`${endpoint}: Oura answered HTTP ${res.status}.`);
      if (!Array.isArray(body?.data)) throw new UserError(`${endpoint}: unexpected answer from Oura.`);
      out.push(...body.data);
      next = body.next_token;
      if (!next) return out;
      if (seen.has(next) || seen.size > 10_000) throw new UserError(`${endpoint}: Oura repeated a page.`);
      seen.add(next);
      rejected = undefined;
    }
  }
}

export class OuraImport {
  static ENDPOINTS = {
    sleep(d) {
      const min = (v) => (Units.num(v) == null ? null : v / 60);
      return { kind: "oura_sleep", key: d.id, mode: "replace", value: { day: d.day, type: d.type ?? null, total: min(d.total_sleep_duration), deep: min(d.deep_sleep_duration), rem: min(d.rem_sleep_duration), light: min(d.light_sleep_duration), awake: min(d.awake_time), hrv: Record.inRange("hrv", Units.num(d.average_hrv)), rhr: Record.inRange("rhr", Units.num(d.lowest_heart_rate)) } };
    },
    daily_sleep: (d) => OuraImport.score("sleep", d),
    daily_readiness: (d) => OuraImport.score("readiness", d),
    daily_activity(d) { return { kind: "oura_steps", key: d.day, mode: "replace", value: { day: d.day, v: Units.num(d.steps) } }; },
    workout(d) {
      return Record.workout({ origin: "oura", key: `oura|${d.id}`, recorder: Sources.recorder("oura"), start: Time.parse(d.start_datetime), end: Time.parse(d.end_datetime), type: d.activity, km: Units.convert(d.distance, "m", "km") });
    },
  };
  static score(name, d) {
    const v = Units.num(d.score);
    return { kind: `oura_score_${name}`, key: d.day, mode: "replace", value: { day: d.day, v: v != null && v >= 0 && v <= 100 ? v : null } };
  }

  /** How far before the newest day received a sync starts. Workouts are sparse and can be added late. */
  static OVERLAP_DAYS = 14;
  static WORKOUT_OVERLAP_DAYS = 30;

  /**
   * Each collection is stored only after all its pages arrived. One that fails keeps what was
   * imported before. Recent days are pulled again because Oura revises them. The start follows the
   * newest day Oura has actually sent, not the last sync, so a ring that uploads late loses nothing.
   */
  static async sync(home, { fetch, sleep, full = false, today = Time.today() } = {}) {
    const last = Object.fromEntries((Store.read(home).oura_synced || []).map((x) => [x.endpoint, x.latest]));
    const counts = {}, failed = [];
    for (const [endpoint, map] of Object.entries(OuraImport.ENDPOINTS)) {
      const overlap = endpoint === "workout" ? OuraImport.WORKOUT_OVERLAP_DAYS : OuraImport.OVERLAP_DAYS;
      const start = full || !last[endpoint] ? Time.defaultSince(today) : Time.addDays(last[endpoint], -overlap);
      try {
        const docs = await OuraClient.all(home, endpoint, { start_date: start, end_date: Time.addDays(today, 1) }, { fetch, sleep });
        const records = docs.map((d) => {
          if (!d?.id || (endpoint !== "workout" && !/^\d{4}-\d{2}-\d{2}$/.test(d.day))) throw new UserError(`${endpoint}: a record from Oura is incomplete.`);
          return map(d);
        }).filter(Boolean);
        const latest = docs.map((d) => String(d.day ?? d.start_datetime).slice(0, 10)).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= today)
          .reduce((a, b) => (a > b ? a : b), last[endpoint] ?? "");
        Store.apply(home, [...records, { kind: "oura_synced", key: endpoint, mode: "replace", value: { endpoint, day: today, ...(latest ? { latest } : {}) } }]);
        counts[endpoint] = records.length;
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        failed.push(e.message.startsWith(endpoint) ? e.message : `${endpoint}: ${e.message}`);
      }
    }
    return { counts, failed };
  }
}
