// The address Health Auto Export posts to. Private network only, with a secret token.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Files, UserError } from "./common.mjs";
import { HealthAutoExport } from "./apple.mjs";
import { Store } from "./store.mjs";

export class Receiver {
  static PORT = 8787;
  static MAX_BYTES = 25 * 1024 * 1024;

  static token(home) {
    const file = path.join(home, "receiver-token");
    if (!fs.existsSync(file)) {
      // "wx" so two processes cannot each create a different token
      try { fs.writeFileSync(file, crypto.randomBytes(32).toString("base64url"), { flag: "wx", mode: 0o600 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    }
    Files.privateFile(file);
    const token = fs.readFileSync(file, "utf8").trim();
    if (token.length < 32) throw new UserError("The receiver token file is damaged. Delete receiver-token and run setup again.");
    return token;
  }

  /** Loopback or a Tailscale address. Never every interface, a LAN address or a public one. */
  static allowedHost(host) {
    if (net.isIPv4(host)) { const [a, b] = host.split(".").map(Number); return a === 127 || (a === 100 && b >= 64 && b <= 127); }
    if (net.isIPv6(host)) return host === "::1" || /^fd7a:115c:a1e0:/i.test(host);
    return false;
  }

  static authorized(header, token) {
    const hash = (s) => crypto.createHash("sha256").update(s).digest();
    return crypto.timingSafeEqual(hash(String(header || "")), hash(`Bearer ${token}`));
  }

  static server(home, { maxBytes = Receiver.MAX_BYTES, log = console.log } = {}) {
    const token = Receiver.token(home);
    let busy = 0;
    const server = http.createServer((req, res) => {
      const reply = (status, body) => {
        if (res.headersSent) return;
        res.writeHead(status, { "Content-Type": "application/json", ...(status === 200 ? {} : { Connection: "close" }) });
        res.end(JSON.stringify(body));
        if (status !== 200) req.resume(); // discard what was not read
      };
      if (!Receiver.authorized(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
      if (req.method !== "POST" || req.url.split("?")[0] !== "/health-data") return reply(404, { error: "not found" });
      if (+req.headers["content-length"] > maxBytes) return reply(413, { error: "too large: turn on Batch Requests" });
      if (busy >= 4) return reply(503, { error: "busy, try again" });
      busy++;
      res.on("close", () => busy--);
      const chunks = [];
      let size = 0;
      req.on("error", () => {});
      req.on("data", (c) => {
        if (res.headersSent) return;
        size += c.length;
        if (size > maxBytes) { chunks.length = 0; reply(413, { error: "too large: turn on Batch Requests" }); }
        else chunks.push(c);
      });
      req.on("end", () => {
        if (res.headersSent) return;
        try {
          let payload;
          try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return reply(400, { error: "not JSON: choose JSON as export format" }); }
          const records = HealthAutoExport.parse(payload);
          Store.apply(home, [...records, { kind: "received", key: "last", mode: "replace", value: { at: new Date().toISOString() } }]);
          log(`${new Date().toISOString()} received ${records.length} records`);
          reply(200, { ok: true, records: records.length });
        } catch (e) {
          const known = e instanceof UserError;
          log(`${new Date().toISOString()} rejected: ${known ? e.message : e.code || e.name}`);
          reply(known ? 422 : 500, { error: known ? e.message : "could not save" });
        }
      });
    });
    server.requestTimeout = 120_000;
    server.headersTimeout = 15_000;
    server.maxConnections = 20;
    return server;
  }

  static listen(home, { host = "127.0.0.1", port = Receiver.PORT, ...options } = {}) {
    if (!Receiver.allowedHost(host)) throw new UserError("Only 127.0.0.1, ::1 or this Mac's Tailscale IP (100.x.y.z) are allowed.");
    const server = Receiver.server(home, options);
    return new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => resolve(server)); });
  }
}
