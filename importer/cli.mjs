#!/usr/bin/env node
// Apple Health and Oura importer. Run `node importer/cli.mjs help`. Setup: importer/README.md
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";

process.umask(0o077); // everything created from here on, including by the build, is private

const HELP = `node importer/cli.mjs <command>

  setup                     create the private data folder and show the receiver token
  oura-setup                save your Oura application's client ID and secret
  oura-connect              sign in to Oura
  oura-sync [--full]        pull new Oura data
  import <file>             export.zip, export.xml or a Health Auto Export .json
  receive [--host IP]       accept Health Auto Export uploads (default 127.0.0.1:8787)
  build [today|year|wrapped]
  daily                     oura-sync (if connected), then build
  schedule [--host IP] [--hour 6]   write launchd files (installs nothing)
  status                    what has been imported

Option for all: --home <folder>  (default ~/Library/Application Support/athlete-dashboards)`;

class Cli {
  /** The client ID, then the secret without showing it. One reader, so pasted lines are not lost. */
  static async askClient() {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    const lines = rl[Symbol.asyncIterator](), next = async () => String((await lines.next()).value ?? "").trim();
    try {
      process.stdout.write("Client ID: ");
      const id = await next();
      process.stdout.write("Client secret (not shown): ");
      rl._writeToOutput = () => {};
      const secret = await next();
      process.stdout.write("\n");
      return [id, secret];
    } finally { rl.close(); }
  }

  /** Waits for the browser on this Mac, or for the address pasted from a browser elsewhere. */
  static async connect(home, OuraAuth) {
    const url = await OuraAuth.start(home);
    console.log(`\nOpen this address in a browser and allow access:\n\n${url}\n\nIf the browser is on another device, it will end on a page that does not load.\nCopy that whole address from the address bar, paste it here and press Return.\n`);
    const servers = [], rl = readline.createInterface({ input: process.stdin });
    let timer;
    try {
      await new Promise((resolve, reject) => {
        let working = false;
        const use = async (address) => {
          if (working) return;
          working = true;
          try { await OuraAuth.finish(home, address); resolve(); } catch (e) { reject(e); }
        };
        rl.on("line", (line) => { if (line.trim()) use(line); });
        for (const host of ["127.0.0.1", "::1"]) {
          const server = http.createServer((req, res) => {
            if (!req.url.startsWith("/callback?")) return res.writeHead(404).end();
            res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store", Connection: "close" }).end("Received. Go back to the terminal.");
            use(new URL(req.url, OuraAuth.REDIRECT).href);
          });
          server.on("error", () => {}); // pasting still works
          server.listen(8788, host);
          servers.push(server);
        }
        timer = setTimeout(() => reject(new Error("timeout")), OuraAuth.PENDING_MS);
      });
      console.log("Oura is connected.");
    } finally {
      clearTimeout(timer);
      rl.close();
      for (const s of servers) { s.close(); s.closeAllConnections(); }
    }
  }

  static async run(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { home: { type: "string" }, host: { type: "string" }, port: { type: "string" }, hour: { type: "string" }, full: { type: "boolean" } } });
    const [command, arg] = positionals;
    if (!command || command === "help") return console.log(HELP);
    const { Files, UserError } = await import("./lib/common.mjs");
    const { Store } = await import("./lib/store.mjs");
    const { OuraAuth, OuraImport } = await import("./lib/oura.mjs");
    const { Receiver } = await import("./lib/receiver.mjs");
    const { Dashboard } = await import("./lib/dashboard.mjs");
    const home = Files.home(values.home);
    const port = Number(values.port ?? Receiver.PORT), host = values.host ?? "127.0.0.1";
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError("--port must be a number from 1 to 65535.");

    const sync = async () => {
      const { counts, failed } = await OuraImport.sync(home, { full: values.full });
      for (const [k, n] of Object.entries(counts)) console.log(`Oura ${k}: ${n}`);
      for (const f of failed) console.error(`FAILED ${f}`);
      if (failed.length) { console.error("What failed keeps the data imported earlier."); process.exitCode = 1; }
    };

    switch (command) {
      case "setup":
        console.log(`Data folder: ${home}\nReceiver token (put this in Health Auto Export, keep it secret):\n\n  Authorization: Bearer ${Receiver.token(home)}\n`);
        break;
      case "oura-setup": {
        console.log(`In your Oura application, add exactly this redirect URI:\n  ${OuraAuth.REDIRECT}\n`);
        await OuraAuth.configure(home, ...(await Cli.askClient()));
        console.log("Saved. Now run: node importer/cli.mjs oura-connect");
        break;
      }
      case "oura-connect": await Cli.connect(home, OuraAuth); break;
      case "oura-sync": await sync(); break;
      case "import": {
        if (!arg) throw new UserError("Give the file: import <export.zip>");
        const { ExportFile } = await import("./lib/apple.mjs");
        const n = Store.apply(home, await ExportFile.parse(path.resolve(arg)));
        console.log(`Imported ${n} records. You can delete the export file now.`);
        break;
      }
      case "receive":
        await Receiver.listen(home, { host, port });
        console.log(`Listening on http://${host.includes(":") ? `[${host}]` : host}:${port}/health-data`);
        break;
      case "build": {
        if (arg && !["today", "year", "wrapped"].includes(arg)) throw new UserError("Build today, year or wrapped.");
        console.log(`Page: ${Dashboard.build(home, arg || "today")}`);
        break;
      }
      case "daily": {
        if ((await OuraAuth.status(home)).configured) await sync();
        console.log(`Page: ${Dashboard.build(home, "today")}`);
        break;
      }
      case "schedule": {
        const { Schedule } = await import("./lib/schedule.mjs");
        if (!Receiver.allowedHost(host)) throw new UserError("--host must be 127.0.0.1 or this Mac's Tailscale IP.");
        const hour = Number(values.hour ?? 6);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new UserError("--hour must be 0 to 23.");
        console.log(`Written, not installed:\n${Schedule.write(home, { host, port, hour }).join("\n")}\nSee importer/README.md to turn them on.`);
        break;
      }
      case "status": {
        const data = Store.read(home);
        for (const [k, v] of Object.entries(data)) if (!["received", "oura_synced"].includes(k)) console.log(`${k}: ${v.length}`);
        console.log(`Last upload from the iPhone: ${data.received?.[0].at ?? "none"}`);
        for (const s of data.oura_synced || []) console.log(`Oura ${s.endpoint}: last full pull ${s.day}`);
        const o = await OuraAuth.status(home);
        console.log(`Oura: ${o.connected ? "connected" : o.configured ? "set up, not connected" : "not set up"}`);
        break;
      }
      default: throw new UserError(`Unknown command "${command}".\n\n${HELP}`);
    }
  }
}

Cli.run(process.argv.slice(2)).catch(async (e) => {
  const { UserError } = await import("./lib/common.mjs");
  console.error(e instanceof UserError ? e.message : e.message === "timeout" ? "No sign-in within 10 minutes. Start again." : `Unexpected error: ${e.code || ""} ${e.message}`);
  process.exit(1);
});
