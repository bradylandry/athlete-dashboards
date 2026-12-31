// Synthetic strength fixtures only. No live Hevy or Liftbook calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { Files, Time } from "../lib/common.mjs";
import { Store } from "../lib/store.mjs";
import { Dashboard } from "../lib/dashboard.mjs";
import { ExerciseMap } from "../lib/exercises.mjs";
import { StrengthDedupe, StrengthMath } from "../lib/strength.mjs";
import { HevyClient, HevyImport } from "../lib/hevy.mjs";
import { LiftbookAuth, LiftbookClient, LiftbookImport } from "../lib/liftbook.mjs";
import { StrengthImport } from "../lib/strength-import.mjs";
import { StrengthSecrets } from "../lib/secrets.mjs";
import { LiftbookSession } from "../lib/liftbook-session.mjs";
import { Schedule } from "../lib/schedule.mjs";
import { deriveToday } from "../../lib/derive.mjs";
import { HealthAutoExport } from "../lib/apple.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url)), fixture = (f) => path.join(dir, "fixtures", f);
const TODAY = "2026-03-03";
const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "synthetic-strength-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return Files.home(d); };
const hevyPage = () => JSON.parse(fs.readFileSync(fixture("SYNTHETIC-hevy.json"), "utf8"));
const liftbookDump = () => JSON.parse(fs.readFileSync(fixture("SYNTHETIC-liftbook.json"), "utf8"));
const reply = (body, status = 200, headers = {}) => ({ ok: status < 300, status, json: async () => body, headers: new Headers(headers), text: async () => JSON.stringify(body) });
const jwt = (role, sub = "user-1") => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ role, sub })).toString("base64url")}.sig`;
const LIFTBOOK_ENV = {
  LIFTBOOK_SUPABASE_URL: "https://synthetic.supabase.co",
  LIFTBOOK_SUPABASE_ANON_KEY: "synthetic-anon",
  LIFTBOOK_SUPABASE_READONLY_KEY: jwt("authenticated"),
};
const at = (iso) => Time.parse(iso).ms;

test("exercise names map to one canonical lift", () => {
  assert.equal(ExerciseMap.canonical("Bench Press (Barbell)"), "Bench press");
  assert.equal(ExerciseMap.canonical("Squat (Barbell)"), "Squat");
  assert.equal(ExerciseMap.canonical("Barbell Back Squat"), "Squat");
  assert.equal(ExerciseMap.canonical("Low Bar Squat"), "Squat");
  assert.equal(ExerciseMap.canonical("Deadlift (Barbell)"), "Deadlift");
  assert.equal(ExerciseMap.canonical("Sumo Deadlift (Barbell)"), "Deadlift");
  assert.equal(ExerciseMap.canonical("Overhead Press (Barbell)"), "Overhead press");
  assert.equal(ExerciseMap.canonical("Standing Military Press (Barbell)"), "Overhead press");
  assert.equal(ExerciseMap.canonical("Kettlebell Swings"), "Kettlebell swing");
  assert.equal(ExerciseMap.canonical("American Kettlebell Swing"), "Kettlebell swing");
  assert.equal(ExerciseMap.canonical("Kettlebell Clean"), "Kettlebell clean");
  assert.equal(ExerciseMap.canonical("Kettlebell Snatch"), "Kettlebell snatch");
  assert.equal(ExerciseMap.canonical(""), "");
  assert.equal(ExerciseMap.canonical("Pull-Up"), ExerciseMap.canonical("Pull Up"));
  assert.equal(ExerciseMap.canonical("Lat Pulldown (Cable)"), "Lat pulldown");
  assert.equal(ExerciseMap.canonical("Bench Press (Dumbbell)"), "Dumbbell press");
  assert.notEqual(ExerciseMap.canonical("Squat (Machine)"), "Squat");
  assert.notEqual(ExerciseMap.canonical("Squat (Smith Machine)"), "Squat");
  assert.notEqual(ExerciseMap.canonical("Deadlift (Dumbbell)"), "Deadlift");
  assert.notEqual(ExerciseMap.canonical("Overhead Press (Dumbbell)"), "Overhead press");
  assert.deepEqual(ExerciseMap.muscles("Chin-up"), ["lats", "biceps"]);
  assert.deepEqual(ExerciseMap.muscles("Hammer Curl (Dumbbell)"), ["biceps", "forearms"]);
  assert.deepEqual(ExerciseMap.muscles("Romanian Deadlift (Dumbbell)"), ["hamstrings", "glutes", "lowerBack"]);
  assert.deepEqual(ExerciseMap.muscles("Lunge (Dumbbell)"), ["quads", "glutes"]);
  assert.deepEqual(ExerciseMap.muscles("Incline Bench Press (Dumbbell)"), ["chest", "shoulders", "triceps"]);
  assert.deepEqual(ExerciseMap.muscles("Pull Up (Weighted)"), ["lats", "biceps"]);
  assert.notEqual(ExerciseMap.canonical("Hammer Curl (Dumbbell)"), "Hammer curl");
  assert.notEqual(ExerciseMap.canonical("Pull Up (Weighted)"), "Pull-up");
  assert.deepEqual(ExerciseMap.unmappedCounts(["Bench Press (Barbell)", "Hammer Curl (Dumbbell)", "Zercher Hold", "Zercher Hold"]), { "zercher hold": 2 });
});

test("Epley e1RM uses weight times (1 + reps/30); a single is the weight", () => {
  assert.equal(StrengthMath.epley(100, 1), 100);
  assert.equal(StrengthMath.epley(100, 5), 116.7);
  assert.equal(StrengthMath.epley(80, 12), 112);
  assert.equal(StrengthMath.epley(80, 13), null);
  assert.equal(StrengthMath.epley(0, 5), null);
  assert.equal(StrengthMath.epley(100, 0), null);
});

test("tonnage is weight times reps; warm-ups are left out; unilateral doubles", () => {
  const sets = [
    { kg: 40, reps: 10, warmup: true },
    { kg: 80, reps: 5 },
    { kg: 80, reps: 5 },
    { kg: null, reps: 8 },
  ];
  assert.equal(StrengthMath.tonnage(sets), 800);
  assert.equal(StrengthMath.tonnage([{ kg: 20, reps: 10 }], { unilateral: true }), 400);
  assert.equal(StrengthMath.tonnage([]), 0);
});

test("Chicago date is used for an evening lift and a Sunday-evening week boundary", () => {
  assert.equal(Time.chicagoDate(Date.parse("2026-03-02T00:30:00Z")), "2026-03-01"); // 18:30 CT
  const evening = HevyImport.workout({
    id: "evening", title: "Night", start_time: "2026-03-02T00:30:00Z", end_time: "2026-03-02T01:15:00Z",
    exercises: [{ title: "Bench Press (Barbell)", sets: [{ type: "normal", weight_kg: 80, reps: 5 }] }],
  });
  assert.equal(evening.date, "2026-03-01");
  const sunday = LiftbookImport.workout({
    id: "sun", title: "Sunday", started_at: "2026-03-02T00:10:00Z", ended_at: "2026-03-02T01:00:00Z",
    workout_exercises: [{ position: 0, exercises: { name: "Back Squat" }, sets: [{ reps: 5, weight: 225, completed: true, set_type: "work" }] }],
  });
  assert.equal(sunday.date, "2026-03-01");
});

test("dashboard today filter keeps a Chicago evening session dated today", (t) => {
  const home = temp(t);
  Store.apply(home, [{ kind: "workout", key: "seed", value: { origin: "apple", recorder: "watch", start: 1, end: 2, date: "2026-03-01", time: "07:00", sport: "Run", minutes: 30 } }]);
  Store.replaceStrengthSource(home, "hevy", HevyImport.records([{
    id: "late", title: "Late", start_time: "2026-03-03T01:00:00Z", end_time: "2026-03-03T02:00:00Z",
    exercises: [{ title: "Bench Press (Barbell)", sets: [{ type: "normal", weight_kg: 80, reps: 5 }] }],
  }]));
  const { profile } = Dashboard.files(home, "2026-03-02");
  assert.equal(profile.strength.sessions[0].date, "2026-03-02");
});

test("overlapping times merge; Liftbook wins per exercise; Hevy-only lifts stay; same-day non-overlap both count", () => {
  const hevy = {
    source: "hevy", date: "2026-03-02", title: "Push day", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T18:00:00Z"),
    exercises: [
      { name: "Bench press", sets: [{ kg: 80, reps: 5 }] },
      { name: "Overhead press", sets: [{ kg: 50, reps: 5 }] },
      { name: "Kettlebell swing", sets: [{ kg: 24, reps: 20 }] },
    ],
  };
  const liftbook = {
    source: "liftbook", date: "2026-03-02", title: "Liftbook push", start: at("2026-03-02T17:05:00Z"), end: at("2026-03-02T18:10:00Z"),
    exercises: [
      { name: "Bench press", sets: [{ kg: 80, reps: 5, rir: 2 }] },
      { name: "Overhead press", sets: [{ kg: 50, reps: 5 }] },
    ],
  };
  const evening = { source: "hevy", date: "2026-03-02", title: "Evening curls", start: at("2026-03-02T23:00:00Z"), end: at("2026-03-02T23:30:00Z"), exercises: [{ name: "Barbell Curl", sets: [{ kg: 30, reps: 10 }] }] };
  const merged = StrengthDedupe.workouts([hevy, liftbook, evening]);
  assert.equal(merged.length, 2);
  const push = merged.find((w) => w.title === "Liftbook push");
  assert.equal(push.exercises.find((e) => e.name === "Bench press").sets[0].rir, 2);
  assert.ok(push.exercises.some((e) => e.name === "Kettlebell swing"));
  assert.ok(merged.some((w) => w.title === "Evening curls"));
  const split = StrengthDedupe.workouts([
    { source: "liftbook", date: "2026-03-02", title: "LB bench", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T17:40:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] },
    { source: "liftbook", date: "2026-03-02", title: "LB squat", start: at("2026-03-02T17:40:00Z"), end: at("2026-03-02T18:20:00Z"), exercises: [{ name: "Squat", sets: [{ kg: 100, reps: 5 }] }] },
    { source: "hevy", date: "2026-03-02", title: "Hevy both", start: at("2026-03-02T17:05:00Z"), end: at("2026-03-02T18:15:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }, { name: "Squat", sets: [{ kg: 100, reps: 5 }] }, { name: "Deadlift", sets: [{ kg: 140, reps: 3 }] }] },
  ]);
  assert.equal(split.length, 2);
  assert.equal(split.flatMap((w) => w.exercises.map((e) => e.name)).filter((n) => n === "Deadlift").length, 1);
  assert.equal(split.flatMap((w) => w.exercises.map((e) => e.name)).filter((n) => n === "Bench press").length, 1);
  const nested = StrengthDedupe.workouts([
    { source: "liftbook", date: "2026-03-02", title: "LB long", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T19:00:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] },
    { source: "hevy", date: "2026-03-02", title: "Hevy A", start: at("2026-03-02T17:10:00Z"), end: at("2026-03-02T17:40:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }, { name: "Barbell curl", sets: [{ kg: 30, reps: 10 }] }] },
    { source: "hevy", date: "2026-03-02", title: "Hevy B", start: at("2026-03-02T18:00:00Z"), end: at("2026-03-02T18:30:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }, { name: "Face pull", sets: [{ kg: 20, reps: 12 }] }] },
  ]);
  assert.equal(nested.length, 1);
  assert.deepEqual(nested[0].exercises.map((e) => e.name).sort(), ["Barbell curl", "Bench press", "Face pull"]);
  const shared = StrengthDedupe.workouts([
    { source: "liftbook", date: "2026-03-02", title: "LB", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T19:00:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] },
    { source: "hevy", date: "2026-03-02", title: "Hevy A", start: at("2026-03-02T17:10:00Z"), end: at("2026-03-02T17:40:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }, { name: "Barbell curl", sets: [{ kg: 30, reps: 10 }] }] },
    { source: "hevy", date: "2026-03-02", title: "Hevy B", start: at("2026-03-02T18:00:00Z"), end: at("2026-03-02T18:30:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }, { name: "Barbell curl", sets: [{ kg: 30, reps: 10 }] }] },
  ]);
  assert.equal(shared.length, 1);
  assert.equal(shared[0].exercises.filter((e) => e.name === "Barbell curl").length, 1);
  assert.equal(StrengthMath.sessionTonnage(shared[0]), 700);
  const repeated = StrengthDedupe.workouts([
    { source: "liftbook", date: "2026-03-02", title: "LB", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T19:00:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] },
    { source: "hevy", date: "2026-03-02", title: "Hevy curls", start: at("2026-03-02T17:10:00Z"), end: at("2026-03-02T17:50:00Z"), exercises: [{ name: "Barbell curl", sets: [{ kg: 30, reps: 10 }] }, { name: "Barbell curl", sets: [{ kg: 25, reps: 12 }] }] },
  ]);
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0].exercises.filter((e) => e.name === "Barbell curl").length, 2);
  assert.equal(StrengthMath.sessionTonnage(repeated[0]), 1000);
  const laterFirst = StrengthDedupe.workouts([
    { source: "liftbook", date: "2026-03-02", title: "LB later", start: at("2026-03-02T17:40:00Z"), end: at("2026-03-02T18:20:00Z"), exercises: [{ name: "Squat", sets: [{ kg: 100, reps: 5 }] }] },
    { source: "liftbook", date: "2026-03-02", title: "LB earlier", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T17:50:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] },
    { source: "hevy", date: "2026-03-02", title: "Hevy both", start: at("2026-03-02T17:05:00Z"), end: at("2026-03-02T18:15:00Z"), exercises: [{ name: "Deadlift", sets: [{ kg: 140, reps: 3 }] }] },
  ]);
  assert.equal(laterFirst.find((w) => w.title === "LB earlier").exercises.some((e) => e.name === "Deadlift"), true);
  assert.equal(laterFirst.find((w) => w.title === "LB later").exercises.some((e) => e.name === "Deadlift"), false);
});

test("a Hevy workout with a missing or zero-length end merges with a Liftbook session at the same start", () => {
  const missing = HevyImport.workout({ id: "no-end", title: "Open", start_time: "2026-03-02T17:00:00Z", exercises: [{ title: "Bench Press (Barbell)", sets: [{ type: "normal", weight_kg: 80, reps: 5 }] }] });
  const zero = HevyImport.workout({ id: "zero-end", title: "Zero", start_time: "2026-03-02T17:00:00Z", end_time: "2026-03-02T17:00:00Z", exercises: [{ title: "Overhead Press (Barbell)", sets: [{ type: "normal", weight_kg: 50, reps: 5 }] }] });
  assert.equal(missing.open, true);
  assert.equal(missing.end - missing.start, 60 * 60 * 1000);
  assert.equal(zero.open, true);
  const liftbook = { source: "liftbook", date: "2026-03-02", title: "LB", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T18:00:00Z"), exercises: [{ name: "Squat", sets: [{ kg: 100, reps: 5 }] }] };
  assert.equal(StrengthDedupe.workouts([missing, liftbook]).length, 1);
  assert.equal(StrengthDedupe.workouts([zero, liftbook]).length, 1);
  assert.equal(StrengthDedupe.workouts([{ ...missing, end: missing.start, open: false }, liftbook]).length, 1);
});

test("open sessions use a 60-minute end and match only by clock overlap", () => {
  const both = (list) => [list, [...list].reverse()];
  const openHevy = { id: "h-open", source: "hevy", date: "2026-03-02", title: "Open bench", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T17:00:00Z"), open: true, exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }, { name: "Barbell curl", sets: [{ kg: 30, reps: 10 }] }] };
  const morning = { id: "lb-am", source: "liftbook", date: "2026-03-02", title: "Morning", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T17:50:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] };
  const evening = { id: "lb-pm", source: "liftbook", date: "2026-03-02", title: "Evening curl", start: at("2026-03-02T19:00:00Z"), end: at("2026-03-02T19:30:00Z"), exercises: [{ name: "Barbell curl", sets: [{ kg: 30, reps: 10 }] }] };
  for (const order of both([openHevy, morning, evening])) {
    const merged = StrengthDedupe.workouts(order);
    assert.equal(merged.length, 2);
    const kept = merged.find((w) => w.title === "Morning");
    assert.equal(kept.exercises.some((e) => e.name === "Barbell curl"), true);
    assert.equal(StrengthMath.sessionTonnage(kept), 700);
    assert.equal(merged.some((w) => w.title === "Evening curl"), true);
  }
  const closedLb = { id: "lb-bench", source: "liftbook", date: "2026-03-02", title: "Bench", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T17:50:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] };
  const closedHevy = { id: "h-a", source: "hevy", date: "2026-03-02", title: "Hevy bench", start: at("2026-03-02T17:10:00Z"), end: at("2026-03-02T17:40:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }, { name: "Barbell curl", sets: [{ kg: 30, reps: 10 }] }] };
  const laterCurl = { id: "h-b", source: "hevy", date: "2026-03-02", title: "Later curl", start: at("2026-03-02T18:20:00Z"), end: at("2026-03-02T18:20:00Z"), open: true, exercises: [{ name: "Barbell curl", sets: [{ kg: 25, reps: 12 }] }] };
  for (const order of both([closedLb, closedHevy, laterCurl])) {
    const merged = StrengthDedupe.workouts(order);
    assert.equal(merged.length, 2);
    assert.equal(merged.some((w) => w.title === "Later curl"), true);
  }
  const longLb = { id: "lb-long", source: "liftbook", date: "2026-03-02", title: "Long", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T19:00:00Z"), exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] };
  const openSquat = { id: "h-squat", source: "hevy", date: "2026-03-02", title: "Open squat", start: at("2026-03-02T18:30:00Z"), end: at("2026-03-02T18:30:00Z"), open: true, exercises: [{ name: "Squat", sets: [{ kg: 100, reps: 5 }] }] };
  const openCurl = { id: "h-curl", source: "hevy", date: "2026-03-02", title: "Open curl", start: at("2026-03-02T17:20:00Z"), end: at("2026-03-02T17:20:00Z"), open: true, exercises: [{ name: "Barbell curl", sets: [{ kg: 30, reps: 10 }] }] };
  for (const order of both([longLb, openSquat])) assert.equal(StrengthDedupe.workouts(order).length, 1);
  for (const order of both([longLb, openCurl])) assert.equal(StrengthDedupe.workouts(order).length, 1);
  const squatAt = (start) => ({ id: "lb-squat", source: "liftbook", date: "2026-03-02", title: "Squat", start: at(start), end: at("2026-03-02T21:00:00Z"), exercises: [{ name: "Squat", sets: [{ kg: 100, reps: 5 }] }] });
  const openBench = { id: "h-bench", source: "hevy", date: "2026-03-02", title: "Open bench", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T17:00:00Z"), open: true, exercises: [{ name: "Bench press", sets: [{ kg: 80, reps: 5 }] }] };
  for (const order of both([openBench, squatAt("2026-03-02T18:00:00Z")])) assert.equal(StrengthDedupe.workouts(order).length, 2);
  for (const order of both([openBench, squatAt("2026-03-02T18:30:00Z")])) assert.equal(StrengthDedupe.workouts(order).length, 2);
  const openLb = { id: "lb-open", source: "liftbook", date: "2026-03-02", title: "Open LB", start: at("2026-03-02T17:00:00Z"), end: at("2026-03-02T17:00:00Z"), open: true, exercises: [{ name: "Squat", sets: [{ kg: 100, reps: 5 }] }] };
  for (const order of both([openBench, openLb])) assert.equal(StrengthDedupe.workouts(order).length, 1);
});

test("Hevy pages workouts, accepts an empty account, retries 429, and stores rpe separately", async () => {
  const pages = [];
  const fetch = async (url, init) => {
    pages.push(String(url));
    assert.equal(init.headers["api-key"], "synthetic-hevy-key");
    const u = new URL(url);
    const page = Number(u.searchParams.get("page"));
    if (page === 1) return reply({ page: 1, page_count: 2, workouts: hevyPage().workouts.slice(0, 1) });
    return reply({ page: 2, page_count: 2, workouts: hevyPage().workouts.slice(1) });
  };
  const workouts = await HevyClient.all({ fetch, key: "synthetic-hevy-key" });
  assert.equal(workouts.length, 2);
  assert.equal(pages.length, 2);
  assert.deepEqual(await HevyClient.all({ fetch: async () => reply({ page: 1, page_count: 0, workouts: [] }), key: "k" }), []);
  await assert.rejects(HevyClient.all({ fetch: async (url) => Number(new URL(url).searchParams.get("page")) === 1 ? reply({ page: 1, page_count: 2, workouts: hevyPage().workouts.slice(0, 1) }) : reply({ page: 2, page_count: 0, workouts: [] }), key: "k" }), /unexpected/);
  let calls = 0, waited = 0;
  const limited = async () => (calls++ ? reply(hevyPage()) : reply({}, 429, { "retry-after": "2" }));
  assert.equal((await HevyClient.all({ fetch: limited, key: "k", sleep: async (ms) => { waited = ms; } })).length, 2);
  assert.equal(waited, 2000);
  const parsed = HevyImport.workouts(hevyPage().workouts);
  const push = parsed.find((w) => w.id === "hevy-overlap");
  assert.equal(push.date, "2026-03-02");
  assert.equal(push.exercises[0].sets[1].rpe, 8);
  assert.equal(push.exercises[0].sets[1].rir, undefined);
  assert.doesNotMatch(JSON.stringify(parsed), /synthetic-hevy-key/);
});

test("Liftbook is read-only, converts pounds to kg, keeps RIR, pages by Content-Range, and refuses service_role", async () => {
  const calls = [];
  const rows = liftbookDump().workouts.filter((w) => !w.deleted_at);
  const fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers });
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(init.headers.apikey, "synthetic-anon");
    assert.equal(init.headers.Authorization, `Bearer ${LIFTBOOK_ENV.LIFTBOOK_SUPABASE_READONLY_KEY}`);
    const offset = Number(new URL(url).searchParams.get("offset") || 0);
    const slice = rows.slice(offset, offset + 2);
    return reply(slice, 200, { "content-range": `${offset}-${offset + slice.length - 1}/${rows.length}` });
  };
  const got = await LiftbookClient.all({ fetch, url: "https://synthetic.supabase.co", anonKey: "synthetic-anon", accessToken: LIFTBOOK_ENV.LIFTBOOK_SUPABASE_READONLY_KEY });
  assert.equal(got.length, 3);
  assert.ok(calls.length >= 2);
  const parsed = LiftbookImport.workouts(got);
  const bench = parsed.find((w) => w.id === "lb-overlap");
  assert.equal(bench.exercises[0].sets[0].kg, 80);
  assert.equal(bench.exercises[0].sets[0].rir, 2);
  assert.equal(LiftbookImport.workouts([{ id: "u", started_at: "2026-03-02T17:00:00Z", workout_exercises: [{ exercises: { name: "Walking Lunge", unilateral: true }, sets: [{ reps: 10, weight: 40, completed: true }] }] }])[0].exercises[0].unilateral, true);
  assert.throws(() => LiftbookAuth.refuseSecret(jwt("service_role")), /service_role/);
  assert.throws(() => LiftbookAuth.refuseSecret("sb_secret_abc"), /sb_secret_/);
  await assert.rejects(LiftbookClient.all({ fetch, url: "https://synthetic.supabase.co", anonKey: "synthetic-anon", accessToken: jwt("service_role") }), /service_role/);
  await assert.rejects(LiftbookClient.all({ fetch, url: "https://synthetic.supabase.co", anonKey: "synthetic-anon", accessToken: jwt("anon") }), /authenticated/);
  await assert.rejects(LiftbookClient.all({ fetch, url: "https://synthetic.supabase.co", anonKey: "synthetic-anon", accessToken: jwt("authenticated"), userId: "other" }), /does not match/);
  assert.doesNotMatch(JSON.stringify(parsed), /synthetic-anon/);
});

test("missing Hevy or Liftbook env vars skip that source and the importer still runs", async (t) => {
  const home = temp(t), logs = [];
  const result = await StrengthImport.sync(home, { env: {}, log: (s) => logs.push(s), fetch: async () => { throw new Error("network"); } });
  assert.deepEqual(result.skipped.sort(), ["hevy", "liftbook"]);
  assert.match(logs.join("\n"), /Hevy skipped: HEVY_API_KEY is not set/);
  assert.match(logs.join("\n"), /Liftbook skipped: LIFTBOOK_SUPABASE_URL, LIFTBOOK_SUPABASE_ANON_KEY or a Liftbook sign-in is not set/);
});

test("a failed or empty fetch keeps stored strength sessions", async (t) => {
  const home = temp(t);
  await StrengthImport.sync(home, {
    env: { HEVY_API_KEY: "synthetic-hevy-key" },
    log: () => {},
    fetch: async () => reply(hevyPage()),
  });
  assert.equal(Store.read(home).strength_workout.length, 2);
  const failed = await StrengthImport.sync(home, {
    env: { HEVY_API_KEY: "synthetic-hevy-key" },
    log: () => {},
    fetch: async () => reply({}, 500),
  });
  assert.match(failed.failed[0], /Hevy/);
  assert.equal(Store.read(home).strength_workout.length, 2);
  const empty = await StrengthImport.sync(home, {
    env: { HEVY_API_KEY: "synthetic-hevy-key" },
    log: () => {},
    fetch: async () => reply({ page: 1, page_count: 0, workouts: [] }),
  });
  assert.match(empty.failed[0], /no usable workouts/);
  assert.equal(Store.read(home).strength_workout.length, 2);
  await StrengthImport.sync(home, {
    env: { HEVY_API_KEY: "synthetic-hevy-key" },
    log: () => {},
    allowEmpty: true,
    fetch: async () => reply({ page: 1, page_count: 0, workouts: [] }),
  });
  assert.equal(Store.read(home).strength_workout, undefined);
});

test("named Liftbook workouts with no usable sets are skipped; hidden names still fail", async (t) => {
  assert.equal(LiftbookImport.workout({
    id: "planned", started_at: "2026-03-02T17:00:00Z",
    workout_exercises: [{ exercises: { name: "Bench Press" }, sets: [{ reps: 5, weight: 100, completed: false }] }],
  }), null);
  assert.equal(LiftbookImport.workout({
    id: "timed", started_at: "2026-03-02T17:00:00Z",
    workout_exercises: [{ exercises: { name: "Plank" }, sets: [{ reps: null, weight: 0, completed: true }] }],
  }), null);
  const home = temp(t);
  const skipped = await StrengthImport.sync(home, {
    env: { LIFTBOOK_SUPABASE_URL: "https://synthetic.supabase.co", LIFTBOOK_SUPABASE_ANON_KEY: "synthetic-anon", LIFTBOOK_SUPABASE_READONLY_KEY: jwt("authenticated") },
    log: () => {},
    fetch: async () => reply([{
      id: "planned", started_at: "2026-03-02T17:00:00Z",
      workout_exercises: [{ exercises: { name: "Bench Press" }, sets: [{ reps: 5, weight: 100, completed: false }] }],
    }], 200, { "content-range": "0-0/1" }),
  });
  assert.deepEqual(skipped.failed, []);
  assert.equal(skipped.counts.liftbook, 0);
  const hidden = await StrengthImport.sync(home, {
    env: { LIFTBOOK_SUPABASE_URL: "https://synthetic.supabase.co", LIFTBOOK_SUPABASE_ANON_KEY: "synthetic-anon", LIFTBOOK_SUPABASE_READONLY_KEY: jwt("authenticated") },
    log: () => {},
    fetch: async () => reply([{
      id: "hid", started_at: "2026-03-02T17:00:00Z",
      workout_exercises: [{ exercises: null, sets: [{ reps: 5, weight: 100, completed: true }] }],
    }], 200, { "content-range": "0-0/1" }),
  });
  assert.match(hidden.failed[0], /hidden or empty/);
});

test("imported sessions dedupe; built output has exact tonnage, e1RM and escaped titles; keys stay out of logs and HTML", async (t) => {
  const home = temp(t), logs = [];
  Store.apply(home, [{ kind: "workout", key: "seed", value: { origin: "apple", recorder: "watch", start: 1, end: 2, date: "2026-03-01", time: "07:00", sport: "Run", minutes: 30 } }]);
  const token = LIFTBOOK_ENV.LIFTBOOK_SUPABASE_READONLY_KEY;
  await StrengthImport.sync(home, {
    env: { HEVY_API_KEY: "synthetic-hevy-key", ...LIFTBOOK_ENV },
    log: (s) => logs.push(s),
    fetch: async (url, init) => {
      if (String(url).includes("hevyapp.com")) return reply(hevyPage());
      assert.equal(init.headers.apikey, "synthetic-anon");
      return reply(liftbookDump().workouts.filter((w) => !w.deleted_at), 200, { "content-range": "0-2/3" });
    },
  });
  const { profile } = Dashboard.files(home, TODAY);
  const march2 = profile.strength.sessions.filter((s) => s.date === "2026-03-02");
  assert.equal(march2.length, 1);
  assert.equal(march2[0].title, "Liftbook push");
  const derived = deriveToday({ profile: { ...profile, pulled_at: TODAY }, activities: [{ date: "2026-03-01", sport: "Run", name: "Run", minutes: 30 }], daily: [
    { date: "2026-03-01", readiness: 77, sleep_min: 420 },
    { date: "2026-03-02", readiness: 70, sleep_min: 400 },
  ] });
  // Liftbook wins the overlapping push: bench 80×5 twice + OHP 50×5 = 1050. Hevy accessories on 1 Mar are separate.
  assert.equal(derived.strength.volume.at(-1), 1050);
  assert.equal(derived.strength.orm.find((o) => o.name === "Bench press").vals.at(-1), 93.3);
  assert.equal(StrengthMath.epley(80, 5), 93.3);
  const page = Dashboard.build(home, "today", { today: TODAY, log: (s) => logs.push(s) });
  const html = fs.readFileSync(page, "utf8");
  Store.replaceStrengthSource(home, "liftbook", LiftbookImport.records([{
    id: "xss", title: "<script>alert(1)</script>", started_at: "2026-03-02T12:00:00Z", ended_at: "2026-03-02T12:30:00Z",
    workout_exercises: [{ exercises: { name: "Bench Press" }, sets: [{ reps: 5, weight: 176.37, completed: true }] }],
  }]));
  const xss = fs.readFileSync(Dashboard.build(home, "today", { today: TODAY, log: () => {} }), "utf8");
  assert.match(xss, /\\u003cscript>/);
  assert.doesNotMatch(xss, /<script>alert\(1\)<\/script>/);
  const blob = logs.join("\n") + html + xss;
  for (const secret of ["synthetic-hevy-key", "synthetic-anon", token]) assert.equal(blob.includes(secret), false, secret);
});

test("athletedata strength names stay as stored and still use the three most frequent lifts", () => {
  const derived = deriveToday({
    profile: { pulled_at: TODAY, strength: { source: "athletedata", sessions: [
      { date: "2026-03-01", title: "Gym", exercises: [{ name: "Bench Press", muscles: ["chest"], sets: [[5, 80], [5, 80]] }, { name: "Cable Fly", sets: [[10, 20]] }] },
      { date: "2026-02-28", title: "Gym", exercises: [{ name: "Bench Press", sets: [[5, 77.5]] }, { name: "Cable Fly", sets: [[10, 20]] }, { name: "Row", sets: [[8, 60]] }] },
    ] } },
    activities: [{ date: "2026-03-01", sport: "Strength", name: "Gym", minutes: 40 }],
    daily: [],
  });
  assert.ok(derived.strength.orm.every((o) => ["Bench Press", "Cable Fly", "Row"].includes(o.name)));
  assert.equal(derived.strength.recent[0][4].startsWith("Bench Press"), true);
});

test("PR ties keep the first date the rounded record was set", () => {
  const prs = StrengthMath.personalRecords([
    { date: "2026-01-01", exercises: [{ name: "Bench press", sets: [[5, 80]] }] },
    { date: "2026-02-01", exercises: [{ name: "Bench press", sets: [[5, 80]] }] },
  ]);
  assert.equal(prs[0].date, "2026-01-01");
  assert.equal(prs[0].e1rm, 93.3);
});

test("strength.env is loaded only when mode is 0600; schedule does not write keys or delete the file", (t) => {
  const home = temp(t);
  const file = StrengthSecrets.path(home);
  fs.writeFileSync(file, "HEVY_API_KEY=from-file\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const env = {};
  StrengthSecrets.load(home, env);
  assert.equal(env.HEVY_API_KEY, "from-file");
  fs.chmodSync(file, 0o644);
  assert.throws(() => StrengthSecrets.load(home, {}), /0600/);
  fs.chmodSync(file, 0o600);
  const files = Schedule.write(home, { host: "100.64.0.1", port: 8787 });
  Schedule.write(home, { host: "100.64.0.1", port: 8787 });
  assert.equal(fs.readFileSync(file, "utf8"), "HEVY_API_KEY=from-file\n");
  for (const f of files) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /HEVY_API_KEY|LIFTBOOK_|from-file/);
});

test("strength.env accepts the README block, export prefixes, quotes and inline comments", (t) => {
  const home = temp(t), file = StrengthSecrets.path(home), warns = [];
  fs.writeFileSync(file, `# either export these in the shell, or put them in the private file below
export HEVY_API_KEY=from-readme                              # Hevy Pro, Settings → Developer
export LIFTBOOK_SUPABASE_URL=https://synthetic.supabase.co
export LIFTBOOK_SUPABASE_ANON_KEY="quoted-anon"
# optional:
# export LIFTBOOK_USER_ID=...
NOT_A_KEY=should-not-load
`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const env = {};
  StrengthSecrets.load(home, env, { warn: (s) => warns.push(s) });
  assert.equal(env.HEVY_API_KEY, "from-readme");
  assert.equal(env.LIFTBOOK_SUPABASE_ANON_KEY, "quoted-anon");
  fs.writeFileSync(file, 'export HEVY_API_KEY="abc"   # key\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const quoted = {};
  StrengthSecrets.load(home, quoted);
  assert.equal(quoted.HEVY_API_KEY, "abc");
  assert.equal(env.NOT_A_KEY, undefined);
  assert.match(warns.join("\n"), /line \d+ was skipped/);
  assert.doesNotMatch(warns.join("\n"), /from-readme|quoted-anon|should-not-load/);
});

test("Liftbook refresh stores the rotated token before reads and fails loudly when expired", async (t) => {
  const home = temp(t);
  LiftbookSession.write(home, "refresh-0");
  const seen = [];
  const fetch = async (url, init) => {
    seen.push(String(url));
    if (String(url).includes("/auth/v1/token")) {
      assert.equal(JSON.parse(init.body).refresh_token, "refresh-0");
      return reply({ access_token: jwt("authenticated"), refresh_token: "refresh-1" });
    }
    assert.equal(LiftbookSession.read(home).refresh, "refresh-1");
    assert.equal(init.method ?? "GET", "GET");
    return reply([], 200, { "content-range": "*/0" });
  };
  await StrengthImport.sync(home, {
    env: { LIFTBOOK_SUPABASE_URL: "https://synthetic.supabase.co", LIFTBOOK_SUPABASE_ANON_KEY: "synthetic-anon" },
    log: () => {},
    fetch,
  });
  assert.equal(LiftbookSession.read(home).refresh, "refresh-1");
  const expired = await StrengthImport.sync(home, {
    env: { LIFTBOOK_SUPABASE_URL: "https://synthetic.supabase.co", LIFTBOOK_SUPABASE_ANON_KEY: "synthetic-anon" },
    log: () => {},
    fetch: async (url) => String(url).includes("/auth/v1/token") ? reply({}, 401) : reply([]),
  });
  assert.match(expired.failed[0], /Liftbook sign-in expired, run liftbook-connect/);
});

test("hidden Liftbook exercise names fail the source", () => {
  assert.throws(() => LiftbookImport.workout({
    id: "hid", started_at: "2026-03-02T17:00:00Z",
    workout_exercises: [{ exercises: null, sets: [{ reps: 5, weight: 100, completed: true }] }],
  }), /hidden or empty/);
  assert.throws(() => LiftbookImport.workout({
    id: "blank", started_at: "2026-03-02T17:00:00Z",
    workout_exercises: [{ exercises: { name: "" }, sets: [{ reps: 5, weight: 100, completed: true }] }],
  }), /hidden or empty/);
  assert.throws(() => LiftbookImport.workout({
    id: "null-name", started_at: "2026-03-02T17:00:00Z",
    workout_exercises: [{ exercises: { name: null }, sets: [{ reps: 5, weight: 100, completed: true }] }],
  }), /hidden or empty/);
});

test("a missing Liftbook end time stays open for 60 minutes", () => {
  const w = LiftbookImport.workout({
    id: "open", started_at: "2026-03-02T17:00:00Z", ended_at: null,
    workout_exercises: [{ exercises: { name: "Bench Press" }, sets: [{ reps: 5, weight: 176.37, completed: true }] }],
  });
  assert.equal(w.open, true);
  assert.equal(w.end - w.start, 60 * 60 * 1000);
});

test("daily skips a bad strength.env and still builds", async (t) => {
  const home = temp(t);
  const yesterday = Time.addDays(Time.today(), -1);
  Store.apply(home, HealthAutoExport.parse({ data: { workouts: [{ name: "Outdoor Run", start: `${yesterday} 07:00:00 +0000`, end: `${yesterday} 07:30:00 +0000` }] } }));
  fs.writeFileSync(path.join(home, "strength.env"), "HEVY_API_KEY=secret-value\n", { mode: 0o644 });
  fs.chmodSync(path.join(home, "strength.env"), 0o644);
  const child = spawn(process.execPath, [path.join(dir, "../cli.mjs"), "daily", "--home", home]);
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  assert.equal(await new Promise((r) => child.on("close", r)), 1);
  assert.match(err, /Strength skipped: strength.env must be readable only by you/);
  assert.match(out, /Page: /);
  assert.doesNotMatch(out + err, /secret-value/);
  assert.ok(fs.existsSync(path.join(home, "dist", "today.html")));
});

test("a damaged Liftbook session skips Liftbook and daily still builds", async (t) => {
  const home = temp(t);
  const yesterday = Time.addDays(Time.today(), -1);
  Store.apply(home, HealthAutoExport.parse({ data: { workouts: [{ name: "Outdoor Run", start: `${yesterday} 07:00:00 +0000`, end: `${yesterday} 07:30:00 +0000` }] } }));
  fs.writeFileSync(path.join(home, "strength.env"), "LIFTBOOK_SUPABASE_URL=https://synthetic.supabase.co\nLIFTBOOK_SUPABASE_ANON_KEY=synthetic-anon\n", { mode: 0o600 });
  fs.chmodSync(path.join(home, "strength.env"), 0o600);
  fs.writeFileSync(path.join(home, "liftbook-session"), "", { mode: 0o600 });
  fs.chmodSync(path.join(home, "liftbook-session"), 0o600);
  const child = spawn(process.execPath, [path.join(dir, "../cli.mjs"), "daily", "--home", home]);
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  assert.equal(await new Promise((r) => child.on("close", r)), 1);
  assert.match(out + err, /FAILED .*liftbook-session is damaged/);
  assert.match(out, /Page: /);
  assert.ok(fs.existsSync(path.join(home, "dist", "today.html")));
});

test("token requests require https, refuse a secret key, and distinguish a bad password", async () => {
  let called = 0;
  const fetch = async () => { called++; return reply({}); };
  await assert.rejects(LiftbookSession.tokenRequest("http://synthetic.supabase.co", "synthetic-anon", { grant_type: "refresh_token", refresh_token: "r" }, fetch), /https/);
  await assert.rejects(LiftbookSession.tokenRequest("https://synthetic.supabase.co", "sb_secret_abc", { grant_type: "refresh_token", refresh_token: "r" }, fetch), /sb_secret_/);
  assert.equal(called, 0);
  await assert.rejects(LiftbookSession.tokenRequest("https://synthetic.supabase.co", "synthetic-anon", { grant_type: "password", email: "a@b.c", password: "nope" }, async () => reply({}, 400)), /Check the email and password/);
});

test("a rotated refresh token is saved before the access token role is checked", async (t) => {
  const home = temp(t);
  LiftbookSession.write(home, "refresh-0");
  await assert.rejects(LiftbookSession.accessToken(home, {
    url: "https://synthetic.supabase.co",
    anonKey: "synthetic-anon",
    fetch: async () => reply({ access_token: jwt("anon"), refresh_token: "refresh-1" }),
  }), /authenticated/);
  assert.equal(LiftbookSession.read(home).refresh, "refresh-1");
});

test("status reports Liftbook from the session file", async (t) => {
  const home = temp(t);
  fs.writeFileSync(path.join(home, "strength.env"), "LIFTBOOK_SUPABASE_URL=https://synthetic.supabase.co\nLIFTBOOK_SUPABASE_ANON_KEY=synthetic-anon\n", { mode: 0o600 });
  fs.chmodSync(path.join(home, "strength.env"), 0o600);
  LiftbookSession.write(home, "refresh-0");
  const child = spawn(process.execPath, [path.join(dir, "../cli.mjs"), "status", "--home", home]);
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  assert.equal(await new Promise((r) => child.on("close", r)), 0);
  assert.match(out, /Liftbook: 0 workouts/);
});

test("unmapped exercise counts are rewritten, including when nothing is unmapped", async (t) => {
  const home = temp(t);
  await StrengthImport.sync(home, {
    env: { HEVY_API_KEY: "synthetic-hevy-key" },
    log: () => {},
    fetch: async () => reply({ page: 1, page_count: 1, workouts: [{ id: "z", title: "z", start_time: "2026-03-02T17:00:00Z", end_time: "2026-03-02T18:00:00Z", exercises: [{ title: "Zercher Hold", sets: [{ type: "normal", weight_kg: 40, reps: 5 }] }] }] }),
  });
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "unmapped-exercises.json"), "utf8"))["zercher hold"], 1);
  await StrengthImport.sync(home, {
    env: { HEVY_API_KEY: "synthetic-hevy-key" },
    log: () => {},
    fetch: async () => reply(hevyPage()),
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "unmapped-exercises.json"), "utf8")), {});
});

test("athletedata keeps stored names when profile source is Hevy", () => {
  const derived = deriveToday({
    profile: { pulled_at: TODAY, strength: { source: "Hevy", sessions: [
      { date: "2026-03-01", title: "Gym", exercises: [{ name: "Bench Press", muscles: ["chest"], sets: [[5, 80]] }, { name: "Cable Fly", sets: [[10, 20]] }] },
      { date: "2026-02-28", title: "Gym", exercises: [{ name: "Bench Press", sets: [[5, 77.5]] }, { name: "Row", sets: [[8, 60]] }] },
    ] } },
    activities: [{ date: "2026-03-01", sport: "Strength", name: "Gym", minutes: 40 }],
    daily: [],
  });
  assert.ok(derived.strength.orm.every((o) => ["Bench Press", "Cable Fly", "Row"].includes(o.name)));
});

test("recovery label names sleep and readiness sources", () => {
  const derived = deriveToday({
    profile: { pulled_at: TODAY, strength: { sessions: [{ date: "2026-03-02", title: "Gym", source: "hevy", exercises: [{ name: "Bench press", sets: [[5, 80]] }] }] } },
    activities: [],
    daily: [{ date: "2026-03-02", readiness: 77, readiness_source: "Oura", sleep_min: 420, sleep_source: "Apple Health" }],
  });
  assert.equal(derived.strength.recovery.source, "Apple Health and Oura");
  const via = deriveToday({
    profile: { pulled_at: TODAY, strength: { sessions: [{ date: "2026-03-02", title: "Gym", source: "hevy", exercises: [{ name: "Bench press", sets: [[5, 80]] }] }] } },
    activities: [],
    daily: [{ date: "2026-03-02", readiness: 77, readiness_source: "Oura", sleep_min: 420, sleep_source: "Oura via Apple Health" }],
  });
  assert.equal(via.strength.recovery.source, "Oura");
  const old = deriveToday({
    profile: { pulled_at: TODAY, strength: { sessions: [{ date: "2026-03-02", title: "Gym", source: "hevy", exercises: [{ name: "Bench press", sets: [[5, 80]] }] }] } },
    activities: [],
    daily: [
      { date: "2025-12-01", readiness: 70, readiness_source: "Garmin", sleep_min: 400, sleep_source: "Garmin" },
      { date: "2026-03-02", readiness: 77, readiness_source: "Oura", sleep_min: 420, sleep_source: "Apple Health" },
    ],
  });
  assert.equal(old.strength.recovery.source, "Apple Health and Oura");
  assert.doesNotMatch(old.strength.recovery.source, /Garmin/);
});

test("athletedata recovery label does not credit readiness to Oura", () => {
  const derived = deriveToday({
    profile: { pulled_at: TODAY, strength: { source: "athletedata", sessions: [{ date: "2026-03-02", title: "Gym", source: "hevy", exercises: [{ name: "Bench Press", sets: [[5, 80]] }] }] } },
    activities: [],
    daily: [{ date: "2026-03-02", readiness: 77, sleep_min: 420 }],
  });
  assert.equal(derived.strength.recovery.source, "daily readiness and sleep");
  assert.doesNotMatch(derived.strength.recovery.source, /Oura/);
});

test("importer daily rows name Oura as the readiness source", (t) => {
  const home = temp(t);
  Store.apply(home, [{ kind: "oura_score_readiness", key: "r1", value: { day: "2026-03-02", v: 77 } }]);
  const day = Dashboard.files(home, TODAY).daily.find((d) => d.date === "2026-03-02");
  assert.equal(day.readiness, 77);
  assert.equal(day.readiness_source, "Oura");
  assert.ok(Dashboard.DAILY.includes("readiness_source"));
});

test("email and password stay hidden on a TTY-like input", async () => {
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = true;
  let echoed = "";
  output.on("data", (d) => { echoed += d; });
  const pending = LiftbookSession.askLines([
    { text: "Liftbook email (not shown): " },
    { text: "Liftbook password (not shown): ", hidden: true },
  ], input, output);
  input.write("brady@example.com\n");
  input.write("secret-password\n");
  input.end();
  assert.deepEqual(await pending, ["brady@example.com", "secret-password"]);
  assert.match(echoed, /Liftbook email \(not shown\)/);
  assert.doesNotMatch(echoed, /secret-password|brady@example.com/);
});

test("a dead lock holder releases the SQLite lock", async (t) => {
  const home = temp(t), marker = path.join(home, "held");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { LiftbookSession } from ${JSON.stringify(pathToFileURL(path.join(dir, "../lib/liftbook-session.mjs")).href)};
    await LiftbookSession.withLock(${JSON.stringify(home)}, async () => {
      fs.writeFileSync(${JSON.stringify(marker)}, "held");
      await new Promise(() => setInterval(() => {}, 1000));
    });
  `], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  for (let i = 0; i < 50 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readFileSync(marker, "utf8"), "held");
  await assert.rejects(LiftbookSession.withLock(home, async () => "nope", { waitMs: 250 }), /still running/);
  child.kill("SIGKILL");
  if (child.exitCode == null && child.signalCode == null) await new Promise((r) => child.on("close", r));
  assert.equal(await LiftbookSession.withLock(home, async () => "ok", { waitMs: 1000 }), "ok");
});

test("two competing waiters take the SQLite lock one after the other", async (t) => {
  const home = temp(t), marker = path.join(home, "held");
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { LiftbookSession } from ${JSON.stringify(pathToFileURL(path.join(dir, "../lib/liftbook-session.mjs")).href)};
    await LiftbookSession.withLock(${JSON.stringify(home)}, async () => {
      fs.writeFileSync(${JSON.stringify(marker)}, "held");
      await new Promise((r) => setTimeout(r, 400));
    });
  `], { stdio: "ignore" });
  t.after(() => { try { holder.kill("SIGKILL"); } catch {} });
  for (let i = 0; i < 50 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 20));
  const waiter = (name) => spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { LiftbookSession } from ${JSON.stringify(pathToFileURL(path.join(dir, "../lib/liftbook-session.mjs")).href)};
    await LiftbookSession.withLock(${JSON.stringify(home)}, async () => {
      const start = Date.now();
      await new Promise((r) => setTimeout(r, 80));
      fs.writeFileSync(${JSON.stringify(path.join(home, name))}, start + " " + Date.now());
    }, { waitMs: 3000 });
  `], { stdio: "ignore" });
  const a = waiter("a"), b = waiter("b");
  const closed = (child) => child.exitCode != null ? Promise.resolve(child.exitCode) : new Promise((r) => child.on("close", r));
  assert.equal(await closed(a), 0);
  assert.equal(await closed(b), 0);
  assert.equal(await closed(holder), 0);
  const [as, ae] = fs.readFileSync(path.join(home, "a"), "utf8").split(" ").map(Number);
  const [bs, be] = fs.readFileSync(path.join(home, "b"), "utf8").split(" ").map(Number);
  assert.ok(ae <= bs || be <= as);
});

test("SQLite busy is detected by error code, not message text", () => {
  assert.equal(LiftbookSession.busy({ errcode: 5, message: "database is locked" }), true);
  assert.equal(LiftbookSession.busy({ errcode: 6, message: "database table is locked" }), true);
  assert.equal(LiftbookSession.busy({ errcode: 1, message: "database is locked" }), false);
});

test("an unreadable lock file is named in the error", async (t) => {
  const home = temp(t);
  fs.mkdirSync(LiftbookSession.lockPath(home));
  await assert.rejects(LiftbookSession.withLock(home, async () => "nope"), /strength-lock\.db/);
});



