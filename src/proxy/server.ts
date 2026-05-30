import { createServer, type Server, type IncomingMessage, type ServerResponse, request as httpRequest } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { parseMessage, isEvent, isRequest, type Message } from "./message.js";
import { ClientType, type Remapper } from "./remapper.js";
import type { Fanout } from "./fanout.js";
import type { Client } from "./client.js";

export type BreakpointMirror = {
  onSet: (req: Message, reply: Message) => void;
  onRemove: (req: Message) => void;
};

export type ProxyOptions = {
  fanout: Fanout;
  remapper: Remapper;
  client: Client;
  chromeHttpBase: string;
  chromeHost: string;
};

export class ProxyServer {
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;
  private proxyHost = "";
  private intellijClients = new Set<{ id: string; ws: WebSocket }>();
  private breakpointMirror: BreakpointMirror | null = null;

  constructor(private opts: ProxyOptions) {
    this.opts.client.setUnresolvedHandler((_id, msg) => {
      for (const c of this.intellijClients) {
        try { c.ws.send(JSON.stringify(msg)); } catch {}
      }
    });
  }

  setBreakpointMirror(mirror: BreakpointMirror | null): void {
    this.breakpointMirror = mirror;
  }

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handleHttp(req, res));
      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req, socket, head) => {
        if (!(req.url ?? "").startsWith("/devtools/")) {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => this.handleWs(ws));
      });
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") return reject(new Error("no address"));
        this.http = server;
        this.wss = wss;
        this.proxyHost = `localhost:${addr.port}`;
        resolve(addr.port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      for (const c of this.intellijClients) c.ws.close(1001, "going away");
      this.intellijClients.clear();
      this.opts.client.setUnresolvedHandler(null);
      const finish = () => { this.http?.close(() => resolve()); };
      if (this.wss) this.wss.close(finish); else finish();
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

  private handleWs(ws: WebSocket): void {
    const id = randomUUID();
    const entry = { id, ws };
    this.intellijClients.add(entry);

    this.opts.fanout.subscribe(id, (msg) => {
      try { ws.send(JSON.stringify(msg)); } catch {}
    });

    ws.on("message", (data) => this.handleIntellijMessage(id, ws, data.toString()));
    ws.on("close", () => {
      this.opts.fanout.unsubscribe(id);
      this.opts.remapper.forgetClient(ClientType.IntelliJ);
      this.intellijClients.delete(entry);
    });
    ws.on("error", () => {});
  }

  private handleIntellijMessage(_clientId: string, ws: WebSocket, raw: string): void {
    const msg = parseMessage(raw);
    if (!msg) return;
    if (isRequest(msg)) {
      const originalId = msg.id!;
      const mirrorKind = classifyBreakpointRequest(msg.method);
      const remapped = this.opts.remapper.register(ClientType.IntelliJ, originalId, (reply) => {
        try { ws.send(JSON.stringify(reply)); } catch {}
        if (this.breakpointMirror && !reply.error) {
          if (mirrorKind === "set") this.breakpointMirror.onSet(msg, reply);
          else if (mirrorKind === "remove") this.breakpointMirror.onRemove(msg);
        }
      });
      const forwarded: Message = { ...msg, id: remapped };
      this.opts.client.send(forwarded);
      return;
    }
    if (isEvent(msg)) {
      this.opts.client.send(msg);
    }
  }
}

function classifyBreakpointRequest(method: string | undefined): "set" | "remove" | null {
  if (method === "Debugger.setBreakpointByUrl" || method === "Debugger.setBreakpoint") return "set";
  if (method === "Debugger.removeBreakpoint") return "remove";
  return null;
}
