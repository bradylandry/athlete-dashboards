# Apple Health, Oura, Hevy and Liftbook importer

Runs on your Mac (a Mac mini that stays on) and builds the Today dashboard from your own data, without athletedata. Your health data and secrets stay on that Mac. Nothing here uploads them.

```
iPhone (Health Auto Export) --Tailscale--> Mac mini: receiver --\
Apple's export.zip ------------------------> import ------------+--> private folder --> build.mjs --> today.html
Oura's servers <---------------------------- daily oura-sync --+
Hevy API (HEVY_API_KEY) ------------------- daily strength-sync +
Liftbook Supabase (read-only key) --------- daily strength-sync /
```

Needs Node 24 or newer (`brew install node`). No `npm install`.

Private folder: `~/Library/Application Support/athlete-dashboards` (only your user can read it). Your page is `dist/today.html` inside it. Run all commands below from the repository folder.

**This repository is public.** Never copy your export, the private folder or a built page into it.

## 1. First dashboard, free (10 minutes)

1. On the iPhone: Health app → your picture → **Export All Health Data**. AirDrop `export.zip` to the Mac.
2. On the Mac:
   ```
   node importer/cli.mjs setup
   node importer/cli.mjs import ~/Downloads/export.zip
   node importer/cli.mjs build
   open ~/Library/Application\ Support/athlete-dashboards/dist/today.html
   ```
3. Delete `export.zip` (and empty the Trash). It holds far more than the importer keeps.

The build needs at least one workout since 1 January of last year. Older data is not imported.

## 2. Oura

1. Sign in at <https://cloud.ouraring.com/oauth/applications> and create your own application. Set the redirect URI to exactly
   `http://localhost:8788/callback`
2. On the Mac:
   ```
   node importer/cli.mjs oura-setup      # paste the client ID and secret
   node importer/cli.mjs oura-connect
   node importer/cli.mjs oura-sync
   ```
   `oura-connect` prints an address. Open it and allow **daily** and **workout**.
   - Browser on the Mac itself: it finishes on its own.
   - Browser on another device (or you are connected by SSH): after allowing, the page fails to load. That is expected. Copy the whole address from the address bar and paste it into the terminal.

Each sync starts 14 days (workouts: 30) before the newest day Oura has sent so far, so data from a ring that was not synced for weeks still arrives. Use `oura-sync --full` for anything added further back.

If Oura ever says to reconnect, run `oura-connect` again.

## 3. Hevy and Liftbook

These stay on the Mac. Keys are read from the environment and never written to the repository or the logs.

```
# either export these in the shell, or put them in the private file below
export HEVY_API_KEY=...                              # Hevy Pro, Settings → Developer
export LIFTBOOK_SUPABASE_URL=https://<project>.supabase.co
export LIFTBOOK_SUPABASE_ANON_KEY=...                # Project Settings → API → anon / publishable key
# optional:
# export LIFTBOOK_USER_ID=...
node importer/cli.mjs liftbook-connect               # email and password, password not stored
node importer/cli.mjs strength-sync
node importer/cli.mjs build
```

launchd does not inherit your shell. Put the same lines in
`~/Library/Application Support/athlete-dashboards/strength.env` and `chmod 600` that file.
The importer refuses to read it if group or others can read it. The keys never go in the launchd plist. Running `schedule` again leaves `strength.env` as it was. `export ` prefixes, quoted values and inline comments after a quoted or unquoted value are accepted.

`liftbook-connect` asks for the Liftbook email and password, exchanges them once, and stores only the refresh token in `liftbook-session` (mode 0600). Each sync refreshes that token, writes the rotated refresh token, then reads workouts. The access token carries your normal Liftbook account permissions under row-level security. The importer only sends GET requests for workout data. It is not a read-only database role. A `service_role` or `sb_secret_` key is refused. If refresh returns 400 or 401, the sync fails with `Liftbook sign-in expired, run liftbook-connect.`

If a variable is missing, that source is skipped and the rest of the importer still runs. A bad `strength.env` or `liftbook-session` makes `daily` skip strength, still build, and exit 1. `daily`, `strength-sync` and `liftbook-connect` take an exclusive SQLite lock in `strength-lock.db` so they do not refresh the Liftbook token at the same time. The lock is released when the process ends. Liftbook workout reads are GET only. History from 2023 is kept. Session dates are America/Chicago. An open-ended Hevy or Liftbook session, with a missing or zero-length end, is treated as lasting 60 minutes from its start. After that, two sessions are the same only when their times overlap. Each Hevy workout is matched to the earliest overlapping Liftbook session, using the original sessions. Liftbook wins per exercise. Every block of a Hevy-only lift from one Hevy workout is kept; a later overlapping Hevy workout does not copy that lift again onto the same session. Non-overlapping sessions on the same day both count.

A complete successful fetch replaces that source's stored sessions. A failed fetch changes nothing. If the store already has sessions and the fetch returns none, they are kept unless you pass `--allow-empty-strength`.

## 4. Automatic updates from the iPhone

You need [Tailscale](https://tailscale.com) on both devices, and the Health Auto Export app (automations are a paid feature of that app). Find the Mac's Tailscale address with `tailscale ip -4` (it starts with `100.`).

On the Mac, try it once:
```
node importer/cli.mjs setup                          # shows the token
node importer/cli.mjs receive --host 100.x.y.z
```

On the iPhone, in Health Auto Export:

- Under Browse → Sources → Source Information, keep source names **on**. Without them Oura's copies in Apple Health cannot be told apart.
- Create **three** automations. All use: type **REST API**, URL `http://100.x.y.z:8787/health-data`, header `Authorization` = `Bearer <token>`, format **JSON**, export version **2**, **Batch Requests** on.

| Automation | Data type | Select | Settings |
|---|---|---|---|
| 1. Daily numbers | Health Metrics | Step Count, Heart Rate Variability, Resting Heart Rate, Weight | **Summarize Data on**, Time Grouping **Day**, Date Range **Previous 7 Days** (or Default). Under Excluded Sources turn on **Oura** |
| 2. Sleep | Health Metrics | Sleep Analysis only | **Summarize Data off**, Date Range **Default** |
| 3. Workouts | Workouts | | **Include Route Data off**, **Include Workout Metrics off**, Date Range **Default** |

Tap **Run Now** on each. The Mac prints `received N records`. A wrong setting is refused with a message saying what to change (see the app's Activity Logs). Do not use "Since Last Sync" for automation 1: it sends part-days.

iOS only lets the app read Health while the phone is unlocked, so uploads can be late. **Default** sends the previous day and today, so one missed day catches up on its own, and repeats are counted once.

To catch up a longer gap, or something that reached the iPhone late (for example from the Watch), no extra automation is needed:

- Within the last 7 days: set the automation that missed it to **Previous 7 Days**, tap **Run Now**, then set it back.
- Further back: import a new `export.zip` as in step 1.

The connection is plain HTTP inside Tailscale's encrypted network. If the app refuses `http`, keep the receiver on its default `127.0.0.1` and run `tailscale serve --bg 8787`, then use the `https://…ts.net/health-data` address it prints. Do not use `tailscale funnel`: that is public.

## 5. Run it every day

This writes two launchd files into the private folder. It installs nothing.

```
node importer/cli.mjs schedule --host 100.x.y.z     # --hour 6 is the default
```

When you want them on:

```
cp ~/Library/Application\ Support/athlete-dashboards/launchd/*.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.athlete-dashboards.receiver.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.athlete-dashboards.daily.plist
```

To turn one off: `launchctl bootout gui/$(id -u)/com.athlete-dashboards.daily`, then delete its file. These run while you are logged in, so turn on automatic login if the Mac restarts unattended. The daily job syncs Oura, then Hevy and Liftbook when their variables are set, and rebuilds. Logs are in the private folder under `logs/`. If you move the repository, run `schedule` again.

## Options

- `preferences.json` in the private folder: `{"initials": "AB", "name": "Alex", "accent": "#6B93FF", "tabs": ["today", "workouts", "health"]}`. All optional. `background.jpg` there (under 500 KB) is used as your photo.
- `node importer/cli.mjs build year` or `build wrapped` build the other pages.
- `node importer/cli.mjs status` shows what arrived.
- `--home <folder>` or `ATHLETE_HOME` moves the private folder. Give a new or empty folder, not inside the repository.

## How values are chosen

- **Workouts:** recordings of the same sport from different apps, overlapping for at least half of the shorter one, count once. Apple Health's recording is kept and others only fill gaps. Two sessions from one app stay two.
- **Sleep:** Oura when it has the night (its long sleep, plus that day's naps). A nap alone does not replace the night. Otherwise one Apple Health source, never a sum of two. A night over 20 hours is left empty.
- **Steps:** Apple Health's day total from Health Auto Export or from the full export (overlapping Watch and iPhone samples counted once), whichever is newer for that day, never a sum of the two. Oura only when Apple has none.
- **HRV and resting heart rate:** if Oura has any, only Oura is used, because Apple measures them differently. Resting heart rate from Oura is the night's lowest heart rate.
- **A day with both samples and a daily value** (HRV, resting heart rate, weight): the samples from the full export are used, unless Health Auto Export sent the daily value after that export was made.
- **Missing values** stay empty. No goals, races or checklist are added.
- **Strength:** Hevy and Liftbook sessions whose times overlap count as one. Liftbook wins per exercise; lifts only Hevy has are kept. Session dates are America/Chicago. Liftbook unilateral work counts the logged side twice, matching Liftbook volume.
- **Estimated 1RM:** Epley, `weight × (1 + reps/30)`. A 1-rep set is the weight. Sets over 12 reps are left out.

## Limits

- The template's captions and footer still say "athletedata", although the numbers come from this importer. The design was deliberately not changed.
- A workout or sample you delete in Apple Health or Oura stays in the importer. To start over, delete `health.db` (only that file; it keeps your Oura sign-in), import again and run `oura-sync`.
- A Hevy or Liftbook workout you delete is removed on the next complete successful `strength-sync` for that source. An empty fetch does not wipe stored sessions unless you pass `--allow-empty-strength`.
- Strength sets come from Hevy and Liftbook. There is still no training load, fitness/fatigue, nutrition, splits, route map or Apple Health workout titles.
- Liftbook stores pounds; the importer converts them to kilograms. Hevy already sends kilograms.
- Estimated 1RM uses Epley: weight × (1 + reps/30). A 1-rep set is the weight. Sets over 12 reps are left out.

## Tests

```
node --test importer/test/*.test.mjs
```

Everything in `test/fixtures/` is synthetic.
