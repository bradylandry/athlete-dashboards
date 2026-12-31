// Synthetic strength fixtures only. No live Hevy or Liftbook calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Files } from "../lib/common.mjs";
import { Store } from "../lib/store.mjs";
import { Dashboard } from "../lib/dashboard.mjs";
import { ExerciseMap } from "../lib/exercises.mjs";
import { StrengthDedupe, StrengthMath } from "../lib/strength.mjs";
import { HevyClient, HevyImport } from "../lib/hevy.mjs";
import { LiftbookClient, LiftbookImport } from "../lib/liftbook.mjs";
import { StrengthImport } from "../lib/strength-import.mjs";
import { deriveToday } from "../../lib/derive.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url)), fixture = (f) => path.join(dir, "fixtures", f);
const TODAY = "2026-03-03";
const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "synthetic-strength-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return Files.home(d); };
const hevyPage = () => JSON.parse(fs.readFileSync(fixture("SYNTHETIC-hevy.json"), "utf8"));
const liftbookDump = () => JSON.parse(fs.readFileSync(fixture("SYNTHETIC-liftbook.json"), "utf8"));
const reply = (body, status = 200, headers = {}) => ({ ok: status < 300, status, json: async () => body, headers: new Headers(headers), text: async () => JSON.stringify(body) });

test("exercise names map to one canonical lift", () => {
  assert.equal(ExerciseMap.canonical("Bench Press (Barbell)"), "Bench press");
  assert.equal(ExerciseMap.canonical("barbell bench press"), "Bench press");
  assert.equal(ExerciseMap.canonical("Back Squat"), "Squat");
  assert.equal(ExerciseMap.canonical("Barbell Squat"), "Squat");
  assert.equal(ExerciseMap.canonical("Conventional Deadlift"), "Deadlift");
  assert.equal(ExerciseMap.canonical("Deadlift"), "Deadlift");
  assert.equal(ExerciseMap.canonical("Overhead Press (Barbell)"), "Overhead press");
  assert.equal(ExerciseMap.canonical("Military Press"), "Overhead press");
  assert.equal(ExerciseMap.canonical("OHP"), "Overhead press");
  assert.equal(ExerciseMap.canonical("Kettlebell Swing"), "Kettlebell swing");
  assert.equal(ExerciseMap.canonical("KB Swing"), "Kettlebell swing");
  assert.equal(ExerciseMap.canonical("Kettlebell Clean"), "Kettlebell clean");
  assert.equal(ExerciseMap.canonical("KB Snatch"), "Kettlebell snatch");
  assert.equal(ExerciseMap.canonical("Romanian Deadlift"), "Romanian deadlift");
  assert.equal(ExerciseMap.canonical("Incline Bench Press"), "Incline bench press");
  assert.deepEqual(ExerciseMap.muscles("Bench press"), ["chest", "shoulders", "triceps"]);
});

test("Epley e1RM uses weight times (1 + reps/30); a single is the weight", () => {
  assert.equal(StrengthMath.epley(100, 1), 100);
  assert.equal(StrengthMath.epley(100, 5), 116.7);
  assert.equal(StrengthMath.epley(80, 12), 112);
  assert.equal(StrengthMath.epley(80, 13), null);
  assert.equal(StrengthMath.epley(0, 5), null);
  assert.equal(StrengthMath.epley(100, 0), null);
});

test("tonnage is weight times reps; warm-ups are left out", () => {
  const sets = [
    { kg: 40, reps: 10, warmup: true },
    { kg: 80, reps: 5 },
    { kg: 80, reps: 5 },
    { kg: null, reps: 8 },
  ];
  assert.equal(StrengthMath.tonnage(sets), 800);
  assert.equal(StrengthMath.tonnage([]), 0);
});

test("same day and overlapping exercises count once; Liftbook wins", () => {
  const hevy = {
    source: "hevy", date: "2026-03-02", title: "Push day",
    exercises: [
      { name: "Bench press", sets: [{ kg: 80, reps: 5 }] },
      { name: "Overhead press", sets: [{ kg: 50, reps: 5 }] },
    ],
  };
  const liftbook = {
    source: "liftbook", date: "2026-03-02", title: "Liftbook push",
    exercises: [
      { name: "Bench press", sets: [{ kg: 80, reps: 5, rir: 2 }] },
      { name: "Overhead press", sets: [{ kg: 50, reps: 5 }] },
    ],
  };
  const otherDay = { source: "hevy", date: "2026-03-01", title: "Swings", exercises: [{ name: "Kettlebell swing", sets: [{ kg: 24, reps: 20 }] }] };
  const sameDayNoOverlap = { source: "hevy", date: "2026-03-02", title: "Curls", exercises: [{ name: "Barbell Curl", sets: [{ kg: 30, reps: 10 }] }] };
  const merged = StrengthDedupe.workouts([hevy, liftbook, otherDay, sameDayNoOverlap]);
  assert.equal(merged.length, 3);
  const push = merged.find((w) => w.date === "2026-03-02" && w.exercises.some((e) => e.name === "Bench press"));
  assert.equal(push.source, "liftbook");
  assert.equal(push.title, "Liftbook push");
  assert.equal(push.exercises[0].sets[0].rir, 2);
  assert.ok(merged.some((w) => w.title === "Swings"));
  assert.ok(merged.some((w) => w.title === "Curls"));
});

test("Hevy pages workouts and keeps weight, reps and omits a missing key from logs", async () => {
  const pages = [];
  const fetch = async (url, init) => {
    pages.push(String(url));
    assert.equal(init.headers["api-key"], "synthetic-hevy-key");
    assert.equal(init.method ?? "GET", "GET");
    const u = new URL(url);
    assert.equal(u.searchParams.get("pageSize"), "10");
    return reply(hevyPage());
  };
  const workouts = await HevyClient.all({ fetch, key: "synthetic-hevy-key" });
  assert.equal(workouts.length, 2);
  const parsed = HevyImport.workouts(workouts);
  const push = parsed.find((w) => w.id === "hevy-overlap");
  assert.equal(push.date, "2026-03-02");
  assert.equal(push.exercises[0].name, "Bench press");
  assert.equal(push.exercises[0].sets.filter((s) => !s.warmup).length, 2);
  assert.equal(push.exercises[0].sets[1].kg, 80);
  assert.equal(push.exercises[0].sets[1].reps, 5);
  assert.equal(push.exercises[0].sets[1].rir, undefined);
  assert.doesNotMatch(JSON.stringify(parsed), /synthetic-hevy-key/);
});

test("Liftbook is read-only, converts pounds to kg, and keeps RIR", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers });
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(init.headers.apikey, "synthetic-readonly");
    assert.match(String(url), /\/rest\/v1\/workouts/);
    return reply(liftbookDump().workouts.filter((w) => !w.deleted_at));
  };
  const rows = await LiftbookClient.all({ fetch, url: "https://synthetic.supabase.co", key: "synthetic-readonly" });
  const parsed = LiftbookImport.workouts(rows);
  assert.equal(parsed.length, 3);
  const bench = parsed.find((w) => w.id === "lb-overlap");
  assert.equal(bench.date, "2026-03-02");
  assert.equal(bench.exercises[0].name, "Bench press");
  assert.equal(bench.exercises[0].sets[0].kg, 80);
  assert.equal(bench.exercises[0].sets[0].rir, 2);
  const old = parsed.find((w) => w.id === "lb-old");
  assert.equal(old.date, "2023-06-12");
  assert.ok(calls.every((c) => c.method === "GET"));
  assert.doesNotMatch(JSON.stringify(parsed), /synthetic-readonly/);
});

test("missing Hevy or Liftbook env vars skip that source and the importer still runs", async (t) => {
  const home = temp(t), logs = [];
  const result = await StrengthImport.sync(home, { env: {}, log: (s) => logs.push(s), fetch: async () => { throw new Error("network"); } });
  assert.deepEqual(result.skipped.sort(), ["hevy", "liftbook"]);
  assert.match(logs.join("\n"), /Hevy skipped: HEVY_API_KEY is not set/);
  assert.match(logs.join("\n"), /Liftbook skipped: LIFTBOOK_SUPABASE_URL or LIFTBOOK_SUPABASE_READONLY_KEY is not set/);
  const hevyOnly = await StrengthImport.sync(home, {
    env: { HEVY_API_KEY: "synthetic-hevy-key" },
    log: (s) => logs.push(s),
    fetch: async (url, init) => {
      assert.equal(init.headers["api-key"], "synthetic-hevy-key");
      return reply(hevyPage());
    },
  });
  assert.deepEqual(hevyOnly.skipped, ["liftbook"]);
  assert.equal(Store.read(home).strength_workout.filter((w) => w.source === "hevy").length, 2);
});

test("imported Hevy and Liftbook sessions dedupe into dashboard strength data", async (t) => {
  const home = temp(t);
  Store.apply(home, [{ kind: "workout", key: "seed", value: { origin: "apple", recorder: "watch", start: 1, end: 2, date: "2026-03-01", time: "07:00", sport: "Run", minutes: 30 } }]);
  await StrengthImport.sync(home, {
    env: {
      HEVY_API_KEY: "synthetic-hevy-key",
      LIFTBOOK_SUPABASE_URL: "https://synthetic.supabase.co",
      LIFTBOOK_SUPABASE_READONLY_KEY: "synthetic-readonly",
    },
    log: () => {},
    fetch: async (url, init) => {
      if (String(url).includes("hevyapp.com")) {
        assert.equal(init.headers["api-key"], "synthetic-hevy-key");
        return reply(hevyPage());
      }
      assert.equal(init.headers.apikey, "synthetic-readonly");
      return reply(liftbookDump().workouts.filter((w) => !w.deleted_at));
    },
  });
  const { profile } = Dashboard.files(home, TODAY);
  const sessions = profile.strength.sessions;
  const march2 = sessions.filter((s) => s.date === "2026-03-02");
  assert.equal(march2.length, 1);
  assert.equal(march2[0].title, "Liftbook push");
  assert.equal(march2[0].exercises[0].sets[0][2], 2);
  assert.ok(sessions.some((s) => s.date === "2023-06-12"));
  const derived = deriveToday({ profile: { ...profile, pulled_at: TODAY }, activities: [{ date: "2026-03-01", sport: "Run", name: "Run", minutes: 30 }], daily: [
    { date: "2026-03-01", readiness: 77, sleep_min: 420 },
    { date: "2026-03-02", readiness: 70, sleep_min: 400 },
  ] });
  assert.ok(derived.strength.orm.some((o) => o.name === "Bench press"));
  assert.ok(derived.strength.orm.some((o) => o.name === "Squat"));
  assert.ok(derived.strength.orm.some((o) => o.name === "Deadlift"));
  assert.ok(derived.strength.orm.some((o) => o.name === "Overhead press"));
  assert.ok(derived.strength.volume.some((v) => v > 0));
  assert.ok(derived.strength.kbSwing.some((v) => v > 0));
  assert.ok(derived.strength.prs.length >= 1);
  assert.ok(derived.strength.recovery.weeks.length >= 1);
});
