// The waiting part of oura-connect: the browser on this Mac, or an address pasted from elsewhere.
import http from "node:http";
import readline from "node:readline";
import { OuraAuth, StrayAddress } from "./oura.mjs";

export class OuraConnect {
  static PORT = 8788;

  /** Waits until the current attempt is answered. Anything else is ignored. */
  static async run(home, { input = process.stdin, log = console.log, fetch, port = OuraConnect.PORT, listening } = {}) {
    const url = await OuraAuth.start(home);
    log(`\nOpen this address in a browser and allow access:\n\n${url}\n\nIf the browser is on another device, it will end on a page that does not load.\nCopy that whole address from the address bar, paste it here and press Return.\n`);
    const servers = [], rl = readline.createInterface({ input });
    let timer;
    try {
      await new Promise((resolve, reject) => {
        let queue = Promise.resolve(), done = false;
        // One at a time, and none dropped: the real answer may arrive while a stray one is being checked.
        const use = (address, pasted) => {
          queue = queue.then(async () => {
            if (done) return;
            try {
              await OuraAuth.finish(home, address, { fetch });
              done = true;
              resolve();
            } catch (e) {
              if (!(e instanceof StrayAddress)) { done = true; reject(e); }
              else if (pasted) log(`${e.message}\nStill waiting.`);
            }
          });
        };
        rl.on("line", (line) => { if (line.trim()) use(line, true); });
        for (const host of ["127.0.0.1", "::1"]) {
          const server = http.createServer((req, res) => {
            if (!req.url.startsWith("/callback?")) return res.writeHead(404).end();
            res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store", Connection: "close" }).end("Received. Go back to the terminal.");
            use(new URL(req.url, OuraAuth.REDIRECT).href, false);
          });
          server.on("error", () => {}); // pasting still works
          server.listen(port, host, () => listening?.(server.address()));
          servers.push(server);
        }
        timer = setTimeout(() => reject(new Error("timeout")), OuraAuth.PENDING_MS);
      });
      log("Oura is connected.");
    } finally {
      clearTimeout(timer);
      rl.close();
      for (const s of servers) { s.close(); s.closeAllConnections(); }
    }
  }
}
