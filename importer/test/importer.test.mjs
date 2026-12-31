// All data here is synthetic. No test touches the network or a real account.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { Files, REPO, Time, Units } from "../lib/common.mjs";
import { Store } from "../lib/store.mjs";
import { AppleXml, ExportFile, HealthAutoExport, Record } from "../lib/apple.mjs";
import { OuraAuth, OuraClient, OuraImport } from "../lib/oura.mjs";
import { Dashboard, Merge } from "../lib/dashboard.mjs";
import { Receiver } from "../lib/receiver.mjs";
import { Schedule } from "../lib/schedule.mjs";
import { OuraConnect } from "../lib/connect.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url)), fixture = (f) => path.join(dir, "fixtures", f);
const TODAY = "2026-03-03", since = "2025-01-01";
const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "synthetic-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return Files.home(d); };
const xml = () => ExportFile.parse(fixture("SYNTHETIC-export.xml"), { since });
const hae = () => JSON.parse(fs.readFileSync(fixture("SYNTHETIC-hae.json"), "utf8"));
const reply = (body, status = 200, headers = {}) => ({ ok: status < 300, status, json: async () => body, headers: new Headers(headers) });
const token = (n) => ({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600 });

async function connected(home, now = Date.now()) {
  await OuraAuth.configure(home, "synthetic-id", "synthetic-secret");
  const state = new URL(await OuraAuth.start(home, now)).searchParams.get("state");
  await OuraAuth.finish(home, `${OuraAuth.REDIRECT}?code=synthetic&state=${state}`, { fetch: async () => reply(token(0)), now });
}

const at = (h) => `2026-03-01T${h}:00+01:00`;
const OURA = {
  sleep: [{ id: "s1", day: "2026-03-01", type: "long_sleep", total_sleep_duration: 25200, deep_sleep_duration: 3600, rem_sleep_duration: 5400, light_sleep_duration: 16200, awake_time: 0, average_hrv: 42, lowest_heart_rate: 51 },
    { id: "s2", day: "2026-03-01", type: "deleted", total_sleep_duration: 9999 }],
  daily_sleep: [{ id: "d1", day: "2026-03-01", score: 81 }, { id: "d2", day: "2026-03-02", score: null }],
  daily_readiness: [{ id: "r1", day: "2026-03-01", score: 77 }],
  daily_activity: [{ id: "a1", day: "2026-03-01", steps: 7000 }],
  workout: [{ id: "w1", day: "2026-03-01", activity: "running", distance: 5100, start_datetime: at("07:31"), end_datetime: at("08:01"), source: "autodetected", intensity: "moderate", label: "private words" },
    { id: "w2", day: "2026-03-01", activity: "cycling", distance: null, start_datetime: at("12:00"), end_datetime: at("12:30"), source: "manual", intensity: "easy" }],
};
/** Serves each collection in pages of one record. */
const ouraFetch = ({ failAt } = {}) => async (url, init) => {
  const u = new URL(url), name = u.pathname.split("/").pop();
  assert.ok(init.headers["User-Agent"]);
  if (u.href === OuraAuth.TOKEN) return reply(token(9));
  const i = Number(u.searchParams.get("next_token") || 0);
  if (failAt?.[0] === name && failAt[1] === i) return reply({}, 500);
  return reply({ data: OURA[name].slice(i, i + 1), next_token: i + 1 < OURA[name].length ? String(i + 1) : null });
};

test("times, units and missing values", () => {
  assert.equal(Time.parse("2026-03-01 07:30:00 +0100").ms, Date.parse("2026-03-01T06:30:00Z"));
  assert.equal(Time.parse("2026-03-01 2:05:00 pm -0800").time, "14:05");
  assert.equal(Time.parse("2026-02-30 07:00:00 +0000"), null);
  assert.equal(Units.num(0), 0);
  for (const v of [null, undefined, "", "x", NaN]) assert.equal(Units.num(v), null);
  assert.equal(Units.convert(1, "parsec", "km"), null);
});

test("export.xml: steps without double counting, sleep, workouts, no device names", async () => {
  const records = await xml();
  const of = (k) => records.filter((r) => r.kind === k).map((r) => r.value);
  assert.equal(of("steps_xml")[0].v, 1300); // Watch 1000 + the iPhone's separate 300; overlap and Oura left out
  assert.equal(of("workout").length, 2);
  assert.deepEqual([of("workout")[0].km, of("workout")[0].avg_hr, of("workout")[0].elevation_m], [5.2, 150, 42]);
  assert.equal(of("workout")[1].km, null);
  assert.equal(of("sample").find((s) => s.metric === "weight").v.toFixed(1), "70.0");
  assert.doesNotMatch(JSON.stringify(records), /synthetic apple|gpx|route/i);
});

test("tags split across stream chunks are still read", async () => {
  const text = fs.readFileSync(fixture("SYNTHETIC-export.xml"), "utf8");
  const pieces = async function* () { for (let i = 0; i < text.length; i += 7) yield text.slice(i, i + 7); };
  assert.deepEqual(await AppleXml.parse(pieces(), { since }), await xml());
});

test("export.zip is read, and a cut-off export imports nothing", async (t) => {
  const home = temp(t), folder = path.join(home, "apple_health_export");
  fs.mkdirSync(folder);
  fs.copyFileSync(fixture("SYNTHETIC-export.xml"), path.join(folder, "export.xml"));
  const zip = path.join(home, "export.zip");
  execFileSync("python3", ["-I", "-c", "import zipfile,sys; zipfile.ZipFile(sys.argv[1],'w',8).write(sys.argv[2],'apple_health_export/export.xml')", zip, path.join(folder, "export.xml")]);
  assert.deepEqual(await ExportFile.parse(zip, { since }), await xml());
  const cut = path.join(home, "cut.xml");
  fs.writeFileSync(cut, fs.readFileSync(fixture("SYNTHETIC-export.xml"), "utf8").slice(0, -200));
  await assert.rejects(ExportFile.parse(cut, { since }), /incomplete/);
});

test("repeated and overlapping imports from both Apple routes count once", async (t) => {
  const home = temp(t);
  for (let i = 0; i < 2; i++) { Store.apply(home, await xml()); Store.apply(home, HealthAutoExport.parse(hae(), { since })); }
  const { activities, daily } = Dashboard.files(home, TODAY);
  assert.deepEqual(activities.map((a) => a.sport), ["Run", "Strength"]);
  const day = daily.find((d) => d.date === "2026-03-01");
  assert.deepEqual([day.steps, day.sleep_min, day.deep_min, day.light_min, day.rem_min, day.sleep_source], [1300, 180, 60, 120, null, "Apple Health"]);
  assert.equal(day.rhr, 55);
  assert.equal(daily.find((d) => d.date === "2026-03-02").steps, 0, "a real zero stays");
});

test("a smaller, older export does not lower a day's steps", async (t) => {
  const home = temp(t);
  for (const v of [1300, 10]) Store.apply(home, [{ kind: "steps_hae", key: "2026-03-01", value: { day: "2026-03-01", v }, mode: "max" }]);
  assert.equal(Store.read(home).steps_hae[0].v, 1300);
});

test("invalid uploads are refused as a whole", () => {
  const bad = [
    {}, { data: { workouts: {} } },
    { data: { metrics: [{ name: "step_count", data: [{ qty: 5, date: "2026-03-01 10:13:00 +0100" }] }] } },
    { data: { metrics: [{ name: "sleep_analysis", data: [{ totalSleep: 7, date: "2026-03-01 00:00:00 +0100" }] }] } },
    { data: { metrics: [{ name: "resting_heart_rate", data: [{ qty: "high", date: "2026-03-01 00:00:00 +0100" }] }] } },
    { data: { workouts: [{ name: "Run", start: "yesterday", end: "today" }] } },
  ];
  for (const payload of bad) assert.throws(() => HealthAutoExport.parse(payload, { since }));
});

test("Oura: all pages, one count per workout, Oura sleep and HRV preferred", async (t) => {
  const home = temp(t);
  await connected(home);
  Store.apply(home, await xml());
  const result = await OuraImport.sync(home, { fetch: ouraFetch(), today: TODAY });
  assert.deepEqual(result.failed, []);
  assert.equal(result.counts.workout, 2);
  const { activities, daily, profile } = Dashboard.files(home, TODAY);
  assert.deepEqual(activities.map((a) => a.sport), ["Run", "Ride", "Strength"]);
  assert.equal(activities[0].km, 5.2);
  assert.equal(activities[1].km, null);
  const day = daily.find((d) => d.date === "2026-03-01");
  assert.deepEqual([day.sleep_min, day.awake_min, day.sleep_score, day.readiness, day.hrv, day.rhr, day.hrv_source, day.steps], [420, 0, 81, 77, 42, 51, "Oura", 1300]);
  assert.equal(daily.find((d) => d.date === "2026-03-02"), undefined, "an empty score makes no row");
  assert.equal(profile.activity_source, "Apple Health and Oura");
  assert.doesNotMatch(JSON.stringify(Store.read(home)), /private words/);
});

test("Oura: a failure in the middle of the pages keeps the earlier data", async (t) => {
  const home = temp(t);
  await connected(home);
  await OuraImport.sync(home, { fetch: ouraFetch(), today: TODAY });
  const before = Store.read(home);
  const result = await OuraImport.sync(home, { fetch: ouraFetch({ failAt: ["workout", 1] }), today: "2026-03-09" });
  assert.match(result.failed[0], /^workout: .*500/);
  assert.deepEqual(Store.read(home).workout, before.workout);
  assert.equal(Store.read(home).oura_synced.find((s) => s.endpoint === "workout").day, TODAY);
});

test("Oura: rate limits and repeated page tokens", async (t) => {
  const home = temp(t);
  await connected(home);
  let calls = 0, waited = 0;
  const limited = async () => (calls++ ? reply({ data: [1], next_token: null }) : reply({}, 429, { "retry-after": "2" }));
  assert.deepEqual(await OuraClient.all(home, "sleep", {}, { fetch: limited, sleep: async (ms) => { waited = ms; } }), [1]);
  assert.equal(waited, 2000);
  await assert.rejects(OuraClient.all(home, "sleep", {}, { fetch: async () => reply({ data: [], next_token: "same" }) }), /repeated/);
});

test("OAuth: PKCE, random state, single use, expiry, exact redirect", async (t) => {
  const home = temp(t);
  await OuraAuth.configure(home, "synthetic-id", "synthetic-secret");
  const first = new URL(await OuraAuth.start(home)), url = new URL(await OuraAuth.start(home));
  assert.notEqual(first.searchParams.get("state"), url.searchParams.get("state"));
  assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:8788/callback");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  let sent;
  const fetch = async (_, init) => { sent = new URLSearchParams(init.body); return reply(token(1)); };
  const good = `${OuraAuth.REDIRECT}?code=c&state=${url.searchParams.get("state")}`;
  await assert.rejects(OuraAuth.finish(home, `${OuraAuth.REDIRECT}?code=c&state=${first.searchParams.get("state")}`, { fetch }), /does not belong/);
  await assert.rejects(OuraAuth.finish(home, good.replace("localhost", "evil.example"), { fetch }), /must start/);
  await OuraAuth.finish(home, good, { fetch });
  assert.equal(crypto.createHash("sha256").update(sent.get("code_verifier")).digest("base64url"), url.searchParams.get("code_challenge"));
  await assert.rejects(OuraAuth.finish(home, good, { fetch }), /does not belong/);
  const late = new URL(await OuraAuth.start(home, 0)).searchParams.get("state");
  await assert.rejects(OuraAuth.finish(home, `${OuraAuth.REDIRECT}?code=c&state=${late}`, { fetch }), /longer than/);
});

test("refresh tokens rotate and are never used twice, even by separate processes", async (t) => {
  const home = temp(t);
  await connected(home, 0); // already expired
  const used = [];
  const fetch = async (_, init) => {
    used.push(new URLSearchParams(init.body).get("refresh_token"));
    await new Promise((r) => setTimeout(r, 50));
    return reply(token(used.length));
  };
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => OuraAuth.accessToken(home, { fetch }))), ["access-1", "access-1", "access-1"]);
  assert.deepEqual(used, ["refresh-0"]);
  // separate processes, each forcing a refresh of the same rejected token
  const log = path.join(home, "used.txt");
  const script = `import fs from "node:fs"; import { OuraAuth } from ${JSON.stringify(path.join(dir, "../lib/oura.mjs"))};
    await OuraAuth.accessToken(${JSON.stringify(home)}, { rejected: "access-1", fetch: async (_, i) => { fs.appendFileSync(${JSON.stringify(log)}, new URLSearchParams(i.body).get("refresh_token") + "\\n"); await new Promise((r) => setTimeout(r, 200)); return { ok: true, status: 200, json: async () => ({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }) }; } });`;
  await Promise.all([1, 2, 3].map(() => new Promise((resolve, reject) => spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" }).on("close", (c) => (c ? reject(new Error(`exit ${c}`)) : resolve())))));
  assert.equal(fs.readFileSync(log, "utf8"), "refresh-1\n");
  assert.equal(fs.statSync(path.join(home, "oura.db")).mode & 0o777, 0o600);
});

test("deduplication keeps distinct workouts", () => {
  const w = (recorder, from, to, sport = "Run", origin = "apple") => ({ recorder, origin, sport, start: from * 6e4, end: to * 6e4 });
  assert.equal(Merge.workouts([w("watch", 0, 30), w("watch", 31, 60)]).length, 2);
  assert.equal(Merge.workouts([w("watch", 0, 30), w("watch", 5, 35)]).length, 2, "one app's two sessions");
  assert.equal(Merge.workouts([w("watch", 0, 30), w("strava", 1, 30), w("oura", 2, 31), w("oura", 2, 31, "Run", "oura")]).length, 1);
  assert.equal(Merge.workouts([w("watch", 0, 30), w("watch", 40, 70), w("oura", 0, 70, "Run", "oura")]).length, 2);
  assert.equal(Merge.workouts([w("watch", 0, 30), w("oura", 0, 30, "Ride", "oura")]).length, 2);
});

test("receiver: private addresses, token, size limit, all-or-nothing", async (t) => {
  for (const ok of ["127.0.0.1", "::1", "100.64.0.1", "100.127.255.254", "fd7a:115c:a1e0::1"]) assert.ok(Receiver.allowedHost(ok), ok);
  for (const no of ["0.0.0.0", "::", "192.168.1.10", "10.0.0.1", "100.128.0.1", "8.8.8.8", "localhost", ""]) assert.ok(!Receiver.allowedHost(no), no);
  const home = temp(t);
  assert.throws(() => Receiver.listen(home, { host: "0.0.0.0" }), /Only/);
  const server = await Receiver.listen(home, { port: 0, maxBytes: 5000, log: () => {} });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/health-data`, auth = `Bearer ${Receiver.token(home)}`;
  const post = async (body, authorization = auth) => (await fetch(url, { method: "POST", headers: { authorization }, body })).status;
  assert.equal(await post("{}", "Bearer wrong"), 401);
  assert.equal(await post("nope"), 400);
  assert.equal(await post("x".repeat(6000)), 413);
  const invalid = hae();
  invalid.data.workouts.push({ name: "Run" });
  assert.equal(await post(JSON.stringify(invalid)), 422);
  assert.equal(Store.read(home).workout, undefined);
  assert.equal(await post(JSON.stringify(hae())), 200);
  assert.equal(Store.read(home).workout.length, 1);
  assert.equal(fs.statSync(path.join(home, "receiver-token")).mode & 0o777, 0o600);
});

test("end to end: the unchanged build.mjs makes a private today page", async (t) => {
  const home = temp(t);
  await connected(home);
  Store.apply(home, await xml());
  await OuraImport.sync(home, { fetch: ouraFetch(), today: TODAY });
  fs.writeFileSync(path.join(home, "preferences.json"), JSON.stringify({ initials: "SYN", goals: [{ name: "no" }] }));
  const logs = [], page = Dashboard.build(home, "today", { today: TODAY, log: (s) => logs.push(s) });
  const html = fs.readFileSync(page, "utf8");
  assert.equal(page, path.join(home, "dist", "today.html"));
  assert.ok(html.includes('"initials":"SYN"') && html.includes('"goals":[]') && !html.includes("__DATA__"));
  assert.match(logs.join("\n"), /3 activities/);
  assert.doesNotMatch(logs.join("\n"), /CHECK|ERROR/);
  for (const f of [page, path.join(home, "data", "daily.csv"), path.join(home, "health.db")]) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  fs.writeFileSync(path.join(home, "preferences.json"), JSON.stringify({ accent: "bad" }));
  assert.throws(() => Dashboard.build(home, "today", { today: TODAY, log: () => {} }), /previous page is unchanged/);
  assert.equal(fs.readFileSync(page, "utf8"), html);
});

test("the data folder cannot be inside the repository; launchd files are only written", (t) => {
  const inside = path.join(REPO, "importer", "test", "tmp-home");
  t.after(() => fs.rmSync(inside, { recursive: true, force: true }));
  assert.throws(() => Files.home(inside), /outside the repository/);
  assert.ok(!fs.existsSync(inside), "nothing is created before refusing");
  const home = temp(t), files = Schedule.write(home, { host: "100.64.0.1", port: 8787 });
  assert.equal(files.length, 2);
  assert.ok(files.every((f) => f.startsWith(home)));
  assert.match(fs.readFileSync(files[0], "utf8"), /StartCalendarInterval/);
});

test("walks and stairs from Health Auto Export, export.xml and Oura count once", async (t) => {
  const home = temp(t);
  const from = "2026-03-01 09:00:00 +0100", to = "2026-03-01 09:40:00 +0100";
  const workout = (type) => `<Workout workoutActivityType="HKWorkoutActivityType${type}" duration="40" durationUnit="min" sourceName="Synthetic Apple Watch" startDate="${from}" endDate="${to}"/>`;
  const oura = (id, activity) => OuraImport.ENDPOINTS.workout({ id, activity, start_datetime: "2026-03-01T09:01:00+01:00", end_datetime: "2026-03-01T09:39:00+01:00" });
  for (const [names, type, activity, sport] of [[["Outdoor Walk", "Indoor Walk"], "Walking", "walking", "Walking"], [["Stair Stepper"], "StairClimbing", "stair_climbing", "Stair climbing"]]) {
    for (const name of names) {
      const dir = temp(t);
      Store.apply(dir, HealthAutoExport.parse({ data: { workouts: [{ name, start: from, end: to, source: { name: "Synthetic Apple Watch" } }] } }, { since }));
      Store.apply(dir, await AppleXml.parse([`<HealthData>${workout(type)}</HealthData>`], { since }));
      Store.apply(dir, [oura("synthetic", activity)]);
      assert.deepEqual(Dashboard.files(dir, TODAY).activities.map((a) => a.sport), [sport], name);
    }
  }
  assert.equal(Store.read(home).workout, undefined);
});

const period = (type, hours, key = type) => ({ kind: "oura_sleep", key, value: { day: "2026-03-01", type, total: hours * 60 } });

test("a ring nap alone does not replace Apple's night; with a long sleep it is added", async (t) => {
  const home = temp(t);
  const night = async () => { const d = Dashboard.files(home, TODAY).daily.find((r) => r.date === "2026-03-01"); return [d.sleep_min, d.sleep_source]; };
  Store.apply(home, await xml());
  for (const type of ["sleep", "late_nap"]) Store.apply(home, [period(type, 0.25)]);
  assert.deepEqual(await night(), [180, "Apple Health"]);
  Store.apply(home, [period("long_sleep", 7)]);
  assert.deepEqual(await night(), [450, "Oura"]);
});

test("a night over 20 hours is left empty, so the build still works", (t) => {
  const home = temp(t), s = Date.parse("2026-02-28T12:00:00Z");
  Store.apply(home, [{ kind: "sleep", key: "x", value: { day: "2026-03-01", recorder: "watch", stage: "asleep", s, e: s + 1201 * 6e4 } }, period("long_sleep", 21)]);
  assert.deepEqual(Dashboard.files(home, TODAY).daily, []);
});

test("a later daily value replaces a partial day from an export, not the other way round", async (t) => {
  const home = temp(t);
  const exported = async (date) => AppleXml.parse([`<HealthData><ExportDate value="${date}"/><Record type="HKQuantityTypeIdentifierRestingHeartRate" sourceName="Synthetic Apple Watch" startDate="2026-03-01 06:00:00 +0100" endDate="2026-03-01 06:00:00 +0100" value="70"/></HealthData>`], { since });
  const daily = (received) => HealthAutoExport.parse({ data: { metrics: [{ name: "resting_heart_rate", data: [{ qty: 55, date: "2026-03-01 00:00:00 +0100" }] }] } }, { since, now: Date.parse(received) });
  const rhr = () => Dashboard.files(home, TODAY).daily[0].rhr;
  Store.apply(home, await exported("2026-03-01 12:00:00 +0100"));
  Store.apply(home, daily("2026-03-01T09:00:00Z"));
  assert.equal(rhr(), 70, "the export is newer than this value");
  Store.apply(home, daily("2026-03-02T06:00:00Z"));
  assert.equal(rhr(), 55);
  Store.apply(home, await exported("2026-03-03 12:00:00 +0100"));
  assert.equal(rhr(), 70);
  Store.apply(home, await exported("2026-03-01 12:00:00 +0100"));
  assert.equal(rhr(), 70, "importing the older export again changes nothing");
});

test("Oura: data uploaded weeks late is still asked for", async (t) => {
  const home = temp(t);
  await connected(home);
  const starts = {};
  let docs = true;
  const fetch = async (url) => {
    const u = new URL(url), name = u.pathname.split("/").pop();
    if (u.href === OuraAuth.TOKEN) return reply(token(1));
    starts[name] = u.searchParams.get("start_date");
    return reply({ data: docs ? OURA[name] : [], next_token: null });
  };
  await OuraImport.sync(home, { fetch, today: TODAY });
  docs = false; // the ring stops syncing
  for (const today of ["2026-03-20", "2026-05-01"]) await OuraImport.sync(home, { fetch, today });
  assert.deepEqual([starts.sleep, starts.daily_sleep, starts.workout], ["2026-02-15", "2026-02-16", "2026-01-30"]);
});

test("oura-connect ignores stray callbacks and lines, then accepts the pasted or browser answer", async (t) => {
  for (const route of ["paste", "browser"]) {
    const home = temp(t), input = new PassThrough(), logs = [];
    await OuraAuth.configure(home, "synthetic-id", "synthetic-secret");
    let opened, ready, calls = 0;
    const state = new Promise((r) => { opened = r; }), port = new Promise((r) => { ready = r; });
    const done = OuraConnect.run(home, { input, port: 0, fetch: async () => { calls++; return reply(token(1)); },
      listening: (a) => { if (a.address === "127.0.0.1") ready(a.port); },
      log: (s) => { logs.push(s); const m = s.match(/[?&]state=([^&\s]+)/); if (m) opened(m[1]); } });
    const callback = `http://127.0.0.1:${await port}/callback`, good = `code=c&state=${await state}`;
    for (const q of ["x", "code=c&state=wrong", "error=access_denied"]) assert.equal((await fetch(`${callback}?${q}`)).status, 200);
    input.write(`hello\n${OuraAuth.REDIRECT}?code=c&state=wrong\nhttp://evil.example/callback?${good}\n`);
    if (route === "paste") input.write(`${OuraAuth.REDIRECT}?${good}\n`);
    else await fetch(`${callback}?${good}`);
    await done;
    assert.equal(calls, 1, route);
    assert.ok((await OuraAuth.status(home)).connected);
    assert.equal(logs.at(-1), "Oura is connected.");
  }
});

test("daily builds the page from earlier data when the sync fails", async (t) => {
  const home = temp(t);
  await connected(home);
  const yesterday = Time.addDays(Time.today(), -1);
  Store.apply(home, HealthAutoExport.parse({ data: { workouts: [{ name: "Outdoor Run", start: `${yesterday} 07:00:00 +0000`, end: `${yesterday} 07:30:00 +0000` }] } }));
  const offline = path.join(home, "offline.mjs");
  fs.writeFileSync(offline, `globalThis.fetch = async () => ({ ok: false, status: 500, headers: new Headers() });`);
  const child = spawn(process.execPath, ["--import", pathToFileURL(offline).href, path.join(dir, "../cli.mjs"), "daily", "--home", home]);
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  assert.equal(await new Promise((r) => child.on("close", r)), 1);
  assert.match(err, /FAILED sleep: .*500/);
  assert.match(out, /Page: /);
  assert.ok(fs.existsSync(path.join(home, "dist", "today.html")));
  assert.equal(Store.read(home).workout.length, 1);
});

test("the repository is recognised by the folder itself, not by how its path is written", (t) => {
  const home = temp(t), link = path.join(home, "alias");
  fs.symlinkSync(REPO, link);
  t.mock.method(fs, "realpathSync", (p) => p); // like a Mac keeping the capitals as typed
  assert.throws(() => Files.home(path.join(link, "importer", "never-created")), /outside the repository/);
});

test("steps: the newer of Health Auto Export and the full export wins, never a sum", async (t) => {
  const home = temp(t);
  const exported = async (date, v) => AppleXml.parse([`<HealthData><ExportDate value="${date}"/><Record type="HKQuantityTypeIdentifierStepCount" sourceName="Synthetic Apple Watch" startDate="2026-03-01 10:00:00 +0100" endDate="2026-03-01 10:10:00 +0100" value="${v}"/></HealthData>`], { since });
  const upload = (received, qty) => HealthAutoExport.parse({ data: { metrics: [{ name: "step_count", data: [{ qty, date: "2026-03-01 00:00:00 +0100" }] }] } }, { since, now: Date.parse(received) });
  const steps = () => Dashboard.files(home, TODAY).daily[0].steps;
  Store.apply(home, upload("2026-03-01T09:00:00Z", 400)); // a part day
  assert.equal(steps(), 400);
  Store.apply(home, await exported("2026-03-02 12:00:00 +0100", 9000));
  assert.equal(steps(), 9000, "the later export replaces the part day");
  Store.apply(home, upload("2026-03-01T09:00:00Z", 400));
  assert.equal(steps(), 9000, "a repeat of the old upload changes nothing");
  Store.apply(home, upload("2026-03-03T06:00:00Z", 9100));
  assert.equal(steps(), 9100, "a later upload is used");
  Store.apply(home, await exported("2026-03-01 08:00:00 +0100", 100));
  assert.equal(steps(), 9100, "an older export changes nothing");
});

test("sport names with & and And are the same", () => {
  assert.equal(Record.sport("Mind & Body"), Record.sport("HKWorkoutActivityTypeMindAndBody"));
});

test("a folder with other files is refused and left as it was", (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "synthetic-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const shared = path.join(parent, "shared");
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o755);
  fs.writeFileSync(path.join(shared, "other.txt"), "synthetic");
  assert.throws(() => Files.home(shared), /other files/);
  assert.equal(fs.statSync(shared).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(shared), ["other.txt"]);
  const own = Files.home(path.join(parent, "new"));
  fs.writeFileSync(path.join(own, "preferences.json"), "{}");
  assert.equal(Files.home(own), own, "its own folder is accepted again");
  assert.equal(fs.statSync(own).mode & 0o777, 0o700);
});

test("importing an older saved .json keeps newer daily HRV, resting heart rate and weight", async (t) => {
  const home = temp(t), file = path.join(home, "SYNTHETIC-old.json");
  const payload = (hrv, rhr, weight) => ({ data: { metrics: [["heart_rate_variability", hrv], ["resting_heart_rate", rhr], ["weight_body_mass", weight]]
    .map(([name, qty]) => ({ name, units: name === "weight_body_mass" ? "kg" : undefined, data: [{ qty, date: "2026-03-01 00:00:00 +0100" }] })) } });
  const values = () => { const d = Dashboard.files(home, TODAY).daily[0]; return [d.hrv, d.rhr, d.weight_kg]; };
  Store.apply(home, HealthAutoExport.parse(payload(48, 55, 70), { since, now: Date.parse("2026-03-02T06:00:00Z") }));
  fs.writeFileSync(file, JSON.stringify(payload(30, 70, 80)));
  const saved = new Date("2026-03-01T09:00:00Z");
  fs.utimesSync(file, saved, saved);
  Store.apply(home, await ExportFile.parse(file, { since }));
  assert.deepEqual(values(), [48, 55, 70]);
  Store.apply(home, HealthAutoExport.parse(payload(50, 54, 71), { since, now: Date.parse("2026-03-03T06:00:00Z") }));
  assert.deepEqual(values(), [50, 54, 71], "a later upload is still used");
});
