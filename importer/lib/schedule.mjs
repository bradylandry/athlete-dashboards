// Writes launchd definitions. It never installs or loads them.
import fs from "node:fs";
import path from "node:path";
import { Files, REPO } from "./common.mjs";

export class Schedule {
  static xml(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

  static plist(label, args, home, extra) {
    const str = (s) => `<string>${Schedule.xml(s)}</string>`;
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label)}
  <key>ProgramArguments</key>
  <array>${args.map(str).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict><key>ATHLETE_HOME</key>${str(home)}</dict>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key>${str(path.join(home, "logs", `${label}.log`))}
  <key>StandardErrorPath</key>${str(path.join(home, "logs", `${label}.log`))}
  ${extra}
</dict>
</plist>
`;
  }

  /** Homebrew's stable link survives Node upgrades; the versioned path does not. */
  static node() {
    return process.execPath.includes("/Cellar/") && fs.existsSync("/opt/homebrew/bin/node") ? "/opt/homebrew/bin/node" : process.execPath;
  }

  static write(home, { host, port, hour = 6 }) {
    const dir = Files.privateDir(path.join(home, "launchd"));
    Files.privateDir(path.join(home, "logs"));
    for (const name of ["com.athlete-dashboards.daily", "com.athlete-dashboards.receiver"]) Files.privateFile(path.join(home, "logs", `${name}.log`));
    const cli = path.join(REPO, "importer", "cli.mjs"), node = Schedule.node();
    const jobs = {
      "com.athlete-dashboards.daily": [[node, cli, "daily"], `<key>StartCalendarInterval</key>\n  <dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>0</integer></dict>`],
      "com.athlete-dashboards.receiver": [[node, cli, "receive", "--host", host, "--port", String(port)], "<key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>30</integer>"],
    };
    return Object.entries(jobs).map(([label, [args, extra]]) => {
      const file = path.join(dir, `${label}.plist`);
      Files.writeAtomic(file, Schedule.plist(label, args, home, extra));
      return file;
    });
  }
}
