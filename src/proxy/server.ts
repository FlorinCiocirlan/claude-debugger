import { createServer, type Server, type IncomingMessage, type ServerResponse, request as httpRequest } from "node:http";
import type { Fanout } from "./fanout.js";
import type { Remapper } from "./remapper.js";
import type { Client } from "./client.js";

export type ProxyOptions = {
  fanout: Fanout;
  remapper: Remapper;
  client: Client;
  chromeHttpBase: string; // e.g. http://localhost:9222
  chromeHost: string;     // e.g. localhost:9222
};

export class ProxyServer {
  private http: Server | null = null;
  private proxyHost = "";

  constructor(private opts: ProxyOptions) {}

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handleHttp(req, res));
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") return reject(new Error("no address"));
        this.http = server;
        this.proxyHost = `localhost:${addr.port}`;
        resolve(addr.port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.http) return resolve();
      this.http.close(() => resolve());
    });
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const upstreamUrl = new URL(req.url ?? "/", this.opts.chromeHttpBase);
    const upstream = httpRequest(
      {
        host: upstreamUrl.hostname,
        port: upstreamUrl.port,
        path: upstreamUrl.pathname + upstreamUrl.search,
        method: req.method,
        headers: req.headers,
      },
      (upRes) => {
        const chunks: Buffer[] = [];
        upRes.on("data", (c) => chunks.push(c));
        upRes.on("end", () => {
          let body = Buffer.concat(chunks).toString("utf8");
          body = body.split(this.opts.chromeHost).join(this.proxyHost);
          const headers = { ...upRes.headers };
          delete headers["content-length"];
          delete headers["Content-Length"];
          res.writeHead(upRes.statusCode ?? 200, headers);
          res.end(body);
        });
      },
    );
    upstream.on("error", () => { res.statusCode = 502; res.end(); });
    req.pipe(upstream);
  }
}
